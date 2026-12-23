import "server-only";
import { del, get, issueSignedToken, presignUrl, setTtl } from "@vercel/blob";
import { DOC_MAX_BYTES } from "@/lib/schemas";

// Temporary storage for application documents: a PRIVATE Vercel Blob store.
// Credentials (BLOB_STORE_ID + OIDC, or BLOB_READ_WRITE_TOKEN) are injected by
// Vercel once the store is connected to the project.

const UPLOAD_URL_TTL_MS = 15 * 60 * 1000;
// Safety net: files that are never collected delete themselves.
const FILE_TTL_DAYS = 1;
// Download links in the email: 7 days is the maximum Vercel allows. The file
// must outlive its link (its TTL counts from the upload).
export const LINK_DAYS = 7;
const LINKED_FILE_TTL_DAYS = LINK_DAYS + 1;
// The SDK retries internally; cap the wait so an outage degrades quickly.
const API_TIMEOUT_MS = 8_000;
const READ_TIMEOUT_MS = 20_000;

/** Presigned URL the browser can PUT exactly this one file to. */
export async function createUploadUrl(
  pathname: string,
  contentType: string,
): Promise<string> {
  const limits = {
    pathname,
    validUntil: Date.now() + UPLOAD_URL_TTL_MS,
    allowedContentTypes: [contentType],
    maximumSizeInBytes: DOC_MAX_BYTES,
  };
  const token = await issueSignedToken({
    ...limits,
    operations: ["put"],
    abortSignal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  const { presignedUrl } = await presignUrl(token, {
    ...limits,
    operation: "put",
    access: "private",
    allowOverwrite: false,
    addRandomSuffix: false,
    ttlDays: FILE_TTL_DAYS,
  });
  return presignedUrl;
}

/**
 * Reads an uploaded document, or returns null without downloading it when it
 * is larger than maxBytes. Throws if it is missing or unreadable.
 */
export async function readDocument(
  pathname: string,
  maxBytes: number,
): Promise<Buffer | null> {
  const result = await get(pathname, {
    access: "private",
    useCache: false,
    abortSignal: AbortSignal.timeout(READ_TIMEOUT_MS),
  });
  if (result?.statusCode !== 200) throw new Error("document not found");
  if (result.blob.size > maxBytes) {
    await result.stream.cancel();
    return null;
  }
  return Buffer.from(await new Response(result.stream).arrayBuffer());
}

/** Keeps the file for LINK_DAYS and returns a download link valid that long. */
export async function createDownloadLink(pathname: string): Promise<string> {
  const abortSignal = AbortSignal.timeout(API_TIMEOUT_MS);
  await setTtl(pathname, { ttlDays: LINKED_FILE_TTL_DAYS, abortSignal });
  // One minute short of the maximum, so clock skew can't push us over it.
  const validUntil = Date.now() + LINK_DAYS * 24 * 60 * 60 * 1000 - 60_000;
  const token = await issueSignedToken({
    pathname,
    operations: ["get"],
    validUntil,
    abortSignal,
  });
  const { presignedUrl } = await presignUrl(token, {
    operation: "get",
    access: "private",
    pathname,
    validUntil,
  });
  return presignedUrl;
}

export async function deleteDocuments(pathnames: string[]): Promise<void> {
  await del(pathnames, { abortSignal: AbortSignal.timeout(API_TIMEOUT_MS) });
}
