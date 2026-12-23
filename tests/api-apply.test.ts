// @vitest-environment node
import { describe, it, expect, beforeEach, vi } from "vitest";
import { APPLY_DOCS } from "@/lib/schemas";

const SUBMISSION_ID = "11111111-1111-4111-8111-111111111111";

// Mock document storage so the route reads/deletes without the network.
const readDocument = vi.fn(async (_path: string, _max: number): Promise<Buffer | null> => Buffer.from("%PDF-1.4"));
const createDownloadLink = vi.fn(async (path: string) => `https://blob.test/get?p=${path}&sig=1`);
const deleteDocuments = vi.fn(async (_paths: string[]) => {});
const createUploadUrl = vi.fn(async (path: string, _type: string) => `https://blob.test/${path}`);
vi.mock("@/lib/doc-storage", () => ({ readDocument, deleteDocuments, createUploadUrl, createDownloadLink, LINK_DAYS: 7 }));

const sendMail = vi.fn(async (_opts: { html: string; attachments?: unknown[] }) => ({ mocked: true }));
vi.mock("@/lib/email", () => ({ sendMail }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

function jsonReq(overrides: Record<string, unknown> = {}) {
  const uploads = APPLY_DOCS.map((d) => ({
    docKey: d.key,
    path: `${SUBMISSION_ID}/${d.key}-${d.slug}.pdf`,
  }));
  const body = {
    anrede: "Herr",
    vorname: "Max",
    nachname: "Mustermann",
    email: "max@example.com",
    phone: "+43 660 1234567",
    geburtsdatum: "1990-05-01",
    versicherungsnummer: "",
    strasse: "Musterstraße 1",
    plz: "1010",
    ort: "Wien",
    land: "Österreich",
    berufserfahrung: "",
    consent: true,
    submissionId: SUBMISSION_ID,
    uploads,
    ...overrides,
  };
  return new Request("http://localhost/api/apply", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/apply", () => {
  it("accepts a complete application and deletes the files afterwards", async () => {
    const { POST } = await import("@/app/api/apply/route");
    const res = await POST(jsonReq());
    expect(res.status).toBe(200);
    // Files are temporary: removed once the email is sent.
    expect(deleteDocuments).toHaveBeenCalledOnce();
  });

  // All documents are optional — a bewerbung without any file must go through.
  it("accepts an application with no documents at all", async () => {
    const { POST } = await import("@/app/api/apply/route");
    const res = await POST(jsonReq({ uploads: [] }));
    expect(res.status).toBe(200);
    expect(readDocument).not.toHaveBeenCalled();
    // Nothing was stored, so there is nothing to clean up.
    expect(deleteDocuments).not.toHaveBeenCalled();
  });

  it("rejects an upload path outside the submission folder", async () => {
    const { POST } = await import("@/app/api/apply/route");
    const res = await POST(
      jsonReq({
        uploads: APPLY_DOCS.map((d) => ({
          docKey: d.key,
          path: `someone-else/${d.key}.pdf`,
        })),
      }),
    );
    expect(res.status).toBe(400);
  });

  it("rejects a full URL or traversal in place of an issued path", async () => {
    const { POST } = await import("@/app/api/apply/route");
    for (const path of [
      "https://x.private.blob.vercel-storage.com/a.pdf",
      `${SUBMISSION_ID}/ausweis-../../other.pdf`,
    ]) {
      const res = await POST(jsonReq({ uploads: [{ docKey: "ausweis", path }] }));
      expect(res.status).toBe(400);
    }
    expect(readDocument).not.toHaveBeenCalled();
  });

  it("still sends the application when storage is down, naming the document", async () => {
    readDocument.mockRejectedValueOnce(new Error("fetch failed"));
    const { POST } = await import("@/app/api/apply/route");
    const res = await POST(jsonReq());
    expect(res.status).toBe(200);
    expect((await res.json()).missingDocs).toEqual(["Ausweis / Reisepass"]);
    const mail = sendMail.mock.calls[0][0];
    expect(mail.html).toContain("Ausweis / Reisepass");
    expect(mail.attachments).toHaveLength(APPLY_DOCS.length - 1);
  });

  it("reports documents the browser could not upload, ignoring unknown keys", async () => {
    const { POST } = await import("@/app/api/apply/route");
    const res = await POST(jsonReq({ uploads: [], failedDocs: ["ecard", "<b>x</b>"] }));
    expect((await res.json()).missingDocs).toEqual(["E-Card"]);
    expect(sendMail.mock.calls[0][0].html).toContain("E-Card");
  });

  it("links documents that don't fit into the email and keeps those files", async () => {
    readDocument.mockResolvedValueOnce(null);
    const { POST } = await import("@/app/api/apply/route");
    const res = await POST(jsonReq());
    expect((await res.json()).missingDocs).toEqual([]);
    const mail = sendMail.mock.calls[0][0];
    expect(mail.html).toContain("https://blob.test/get?p=");
    expect(mail.attachments).toHaveLength(APPLY_DOCS.length - 1);
    const linked = createDownloadLink.mock.calls[0][0];
    expect(deleteDocuments.mock.calls[0][0]).not.toContain(linked);
  });

  it("shrinks the attachment budget with every attached file", async () => {
    readDocument.mockResolvedValueOnce(Buffer.alloc(1000));
    const { POST } = await import("@/app/api/apply/route");
    await POST(jsonReq());
    const [first, second] = readDocument.mock.calls;
    expect(first[1] - second[1]).toBe(1000);
  });

  it("deletes every file and reports an error when the email fails", async () => {
    sendMail.mockRejectedValueOnce(new Error("resend down"));
    const { POST } = await import("@/app/api/apply/route");
    expect((await POST(jsonReq())).status).toBe(502);
    expect(deleteDocuments.mock.calls[0][0]).toHaveLength(APPLY_DOCS.length);
  });

  it("succeeds even if the cleanup fails", async () => {
    deleteDocuments.mockRejectedValueOnce(new Error("down"));
    const { POST } = await import("@/app/api/apply/route");
    expect((await POST(jsonReq())).status).toBe(200);
  });
});

describe("POST /api/apply/upload-url", () => {
  const urlReq = (file: Record<string, unknown> = {}) =>
    new Request("http://localhost/api/apply/upload-url", {
      method: "POST",
      body: JSON.stringify({
        submissionId: SUBMISSION_ID,
        files: [
          { docKey: "ausweis", filename: "Reisepass Müller (1).PDF", contentType: "application/pdf", size: 1000, ...file },
        ],
      }),
    });

  it("issues a URL for a sanitized path that /api/apply accepts", async () => {
    const { POST } = await import("@/app/api/apply/upload-url/route");
    const res = await POST(urlReq());
    expect(res.status).toBe(200);
    const { uploads } = await res.json();
    expect(uploads[0].path).toBe(`${SUBMISSION_ID}/ausweis-reisepass-mueller-1.pdf`);
    const apply = await import("@/app/api/apply/route");
    expect((await apply.POST(jsonReq({ uploads }))).status).toBe(200);
  });

  it("rejects wrong types, extensions and sizes", async () => {
    const { POST } = await import("@/app/api/apply/upload-url/route");
    for (const bad of [{ contentType: "text/html" }, { filename: "a.exe" }, { size: 26 * 1024 * 1024 }]) {
      expect((await POST(urlReq(bad))).status).toBe(400);
    }
    expect(createUploadUrl).not.toHaveBeenCalled();
  });

  it("returns 502 without leaking internals when storage is down", async () => {
    createUploadUrl.mockRejectedValueOnce(new Error("secret host"));
    const { POST } = await import("@/app/api/apply/upload-url/route");
    const res = await POST(urlReq());
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("secret host");
  });
});
