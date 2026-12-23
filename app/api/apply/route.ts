import { NextResponse } from "next/server";
import { applySchema, APPLY_DOCS } from "@/lib/schemas";
import { sendMail } from "@/lib/email";
import { createDownloadLink, deleteDocuments, LINK_DAYS, readDocument } from "@/lib/doc-storage";

function esc(s: string) {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// Resend caps an email at 40 MB AFTER base64 encoding (+33 %), so the raw
// files must stay below roughly 29 MB. Anything beyond goes out as a link.
const MAX_TOTAL_ATTACHMENT_BYTES = 28 * 1024 * 1024;

const DOC_BY_KEY = new Map<string, (typeof APPLY_DOCS)[number]>(
  APPLY_DOCS.map((d) => [d.key, d]),
);
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// "Max Müller-Groß" -> "mueller_gross"-ish safe slug for filenames.
function slugify(s: string) {
  return (
    s
      .toLowerCase()
      .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "bewerber"
  );
}

// A cleanup failure must never change the outcome of a submission; the files
// expire on their own anyway.
async function cleanUp(paths: string[]) {
  if (!paths.length) return;
  try {
    await deleteDocuments(paths);
  } catch (err) {
    console.error("[apply] cleanup failed:", err);
  }
}

type Body = {
  submissionId?: string;
  uploads?: { docKey?: string; path?: string }[];
  /** Documents the applicant picked but the browser could not upload. */
  failedDocs?: string[];
} & Record<string, unknown>;

export async function POST(req: Request) {
  let body: Body;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, errors: ["Ungültige Anfrage."] }, { status: 400 });
  }

  const parsed = applySchema.safeParse({
    anrede: body.anrede,
    vorname: body.vorname,
    nachname: body.nachname,
    email: body.email,
    phone: body.phone,
    geburtsdatum: body.geburtsdatum,
    versicherungsnummer: body.versicherungsnummer ?? "",
    strasse: body.strasse,
    plz: body.plz,
    ort: body.ort,
    land: body.land,
    berufserfahrung: body.berufserfahrung ?? "",
    consent: body.consent === true,
  });

  const errors: string[] = parsed.success
    ? []
    : parsed.error.issues.map((i) => i.message);

  const submissionId = body.submissionId;
  const uploads = Array.isArray(body.uploads) ? body.uploads : [];

  if (!submissionId || !UUID_RE.test(submissionId)) {
    errors.push("Ungültige Anfrage.");
  }

  // Every path must be exactly what upload-url issues for this submission —
  // guards against a client pointing us at another applicant's files. All
  // documents are optional, so an empty list is a valid application.
  const docs: { key: string; path: string; ext: string }[] = [];
  for (const u of uploads) {
    const key = u?.docKey;
    const name =
      key && DOC_BY_KEY.has(key) && typeof u.path === "string" &&
      u.path.startsWith(`${submissionId}/${key}-`)
        ? u.path.slice(`${submissionId}/${key}-`.length)
        : "";
    const match = /^[a-z0-9-]+\.(pdf|jpe?g|png)$/.exec(name);
    if (!match || docs.some((d) => d.key === key)) {
      errors.push("Ungültiges Dokument.");
      continue;
    }
    docs.push({ key: key!, path: u.path!, ext: match[1] });
  }

  // Document keys that did not make it — named in the email and to the applicant.
  const missing = new Set<string>(
    (Array.isArray(body.failedDocs) ? body.failedDocs : []).filter((k) =>
      DOC_BY_KEY.has(k),
    ),
  );

  if (errors.length || !parsed.success) {
    return NextResponse.json({ ok: false, errors }, { status: 400 });
  }

  const d = parsed.data!;
  const nachname = slugify(d.nachname);

  // ── Read each file for the email. A storage problem must never cost us the
  // application itself, so an unreadable file is reported, not fatal. ───────
  const attachments: { filename: string; content: Buffer }[] = [];
  const links: { label: string; url: string }[] = [];
  const attachedPaths: string[] = [];
  let remaining = MAX_TOTAL_ATTACHMENT_BYTES;
  for (const { key, path, ext } of docs) {
    const doc = DOC_BY_KEY.get(key)!;
    try {
      const content = await readDocument(path, remaining);
      if (content) {
        remaining -= content.length;
        attachments.push({ filename: `${doc.slug}_${nachname}.${ext}`, content });
        attachedPaths.push(path);
      } else {
        links.push({ label: doc.label, url: await createDownloadLink(path) });
      }
    } catch (err) {
      console.error(`[apply] ${key} could not be delivered:`, err);
      missing.add(key);
    }
  }
  const missingDocs = [...missing].map((k) => DOC_BY_KEY.get(k)!.label);

  const row = (label: string, value: string) =>
    `<p><b>${label}:</b> ${esc(value || "–")}</p>`;

  try {
    await sendMail({
      replyTo: d.email,
      subject: `Bewerbung von ${d.vorname} ${d.nachname} (${d.land})`,
      html: `
        <h2>Neue Bewerbung</h2>
        ${row("Anrede", d.anrede)}
        ${row("Name", `${d.vorname} ${d.nachname}`)}
        ${row("E-Mail", d.email)}
        ${row("Telefon", d.phone)}
        ${row("Geburtsdatum", d.geburtsdatum)}
        ${row("Versicherungsnummer", d.versicherungsnummer ?? "")}
        ${row("Adresse", `${d.strasse}, ${d.plz} ${d.ort}, ${d.land}`)}
        <p><b>Berufserfahrung:</b></p>
        <p>${esc(d.berufserfahrung || "–")}</p>
        <p><b>Angehängte Dokumente:</b> ${attachments.length}</p>
        ${
          links.length
            ? `<p><b>Große Dokumente zum Herunterladen</b> (Links ${LINK_DAYS} Tage gültig, bitte rechtzeitig speichern):</p><ul>${links
                .map((l) => `<li><a href="${esc(l.url)}">${esc(l.label)}</a></li>`)
                .join("")}</ul>`
            : ""
        }
        ${
          missingDocs.length
            ? `<p><b>⚠ Nicht übermittelt (technischer Fehler):</b> ${esc(missingDocs.join(", "))}. Bitte beim Bewerber per E-Mail anfordern.</p>`
            : ""
        }`,
      attachments,
    });
  } catch {
    // The form shows an error and uploads everything afresh on retry.
    await cleanUp(docs.map((doc) => doc.path));
    return NextResponse.json(
      { ok: false, errors: ["Senden fehlgeschlagen. Bitte versuchen Sie es später erneut."] },
      { status: 502 },
    );
  }

  // ── Email sent: delete the attached files (DSGVO — not kept). Linked files
  // stay until their link expires, then delete themselves. ─────────────────
  await cleanUp(attachedPaths);

  return NextResponse.json({ ok: true, missingDocs });
}
