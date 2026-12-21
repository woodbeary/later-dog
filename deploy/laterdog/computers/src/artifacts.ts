import type { Refusal } from "./auth";
import { TooLarge, concat } from "./http";

export const ARTIFACT_MAX_BYTES = 512 * 1024 * 1024;
export const ARTIFACT_PATH_MAX_CHARS = 512;
export const ARTIFACT_LIST_LIMIT_DEFAULT = 100;
export const ARTIFACT_LIST_LIMIT_MAX = 1000;
export const ARTIFACT_PART_BYTES = 8 * 1024 * 1024;
export const ARTIFACT_CONTENT_TYPE_MAX_CHARS = 128;
export const ARTIFACT_DEFAULT_CONTENT_TYPE = "application/octet-stream";

const DOG_ID = /^[\w-]{1,64}$/;
const PERSON_ID = /^[A-Za-z0-9:_-]{1,128}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/i;
const ENCODED_FORBIDDEN = /%(?:2f|5c|00)/i;
const MEDIA_TYPE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:\s*;[\x20-\x7e]*)?$/i;
const DIGITS = /^\d{1,15}$/;

function hasControlChars(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export type ArtifactCheck<T> = { ok: true; value: T } | { ok: false; refusal: Refusal };

export interface ArtifactEntry {
  path: string;
  bytes: number;
  uploadedAt: string;
  etag: string;
  contentType: string;
  sha256?: string;
}

export interface ArtifactListing {
  dog: string;
  objects: ArtifactEntry[];
  totalBytes: number;
  truncated: boolean;
  cursor?: string;
}

export interface ArtifactPutResult {
  dog: string;
  path: string;
  bytes: number;
  etag: string;
  contentType: string;
  sha256?: string;
}

export class ArtifactLengthMismatch extends Error {
  constructor(
    readonly expected: number,
    readonly actual: number,
  ) {
    super(`Expected ${expected} bytes from Content-Length, but received ${actual} bytes.`);
    this.name = "ArtifactLengthMismatch";
  }
}

export class ArtifactSha256Mismatch extends Error {
  constructor(
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`Uploaded artifact SHA-256 ${actual} did not match expected ${expected}.`);
    this.name = "ArtifactSha256Mismatch";
  }
}

export const validArtifactDog = (dog: string): boolean => DOG_ID.test(dog);

export const validArtifactPerson = (person: string): boolean => PERSON_ID.test(person);

const invalidPath = (message: string): ArtifactCheck<never> => ({
  ok: false,
  refusal: { status: 400, code: "invalid_artifact_path", message },
});

export function normalizeArtifactPath(raw: string): ArtifactCheck<string> {
  if (typeof raw !== "string" || raw.length === 0) return invalidPath("Artifact path must be a non-empty relative path.");
  if (raw.length > ARTIFACT_PATH_MAX_CHARS) return invalidPath(`Artifact path must be at most ${ARTIFACT_PATH_MAX_CHARS} characters.`);
  if (raw.startsWith("/") || raw.endsWith("/")) return invalidPath("Artifact path must be relative without a leading or trailing slash.");
  if (raw.includes("\\")) return invalidPath("Artifact path must use forward slashes only.");
  if (hasControlChars(raw)) return invalidPath("Artifact path must not contain NUL or control characters.");
  const segments = raw.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      return invalidPath("Artifact path must not contain empty segments or dot traversal.");
    }
  }
  return { ok: true, value: segments.join("/") };
}

export function decodeArtifactRoutePath(rawTail: string): ArtifactCheck<string> {
  if (typeof rawTail !== "string" || rawTail.length === 0) return invalidPath("Artifact path must be a non-empty relative path.");
  if (rawTail.startsWith("/") || rawTail.endsWith("/")) return invalidPath("Artifact path must not have a leading or trailing slash.");
  const rawSegments = rawTail.split("/");
  const decoded: string[] = [];
  for (const rawSegment of rawSegments) {
    if (rawSegment === "") return invalidPath("Artifact path must not contain empty segments.");
    if (ENCODED_FORBIDDEN.test(rawSegment)) return invalidPath("Artifact path must not contain encoded slashes, backslashes, or NUL bytes.");
    let segment: string;
    try {
      segment = decodeURIComponent(rawSegment);
    } catch {
      return invalidPath("Artifact path contains malformed percent-encoding.");
    }
    if (segment.includes("/") || segment.includes("\\")) return invalidPath("Artifact path segments must not contain path separators.");
    decoded.push(segment);
  }
  return normalizeArtifactPath(decoded.join("/"));
}

export function decodeArtifactDog(rawDog: string): ArtifactCheck<string> {
  if (typeof rawDog !== "string" || rawDog.length === 0 || ENCODED_FORBIDDEN.test(rawDog)) {
    return { ok: false, refusal: { status: 400, code: "invalid_dog", message: "A dog id has 1 to 64 letters, digits, dashes or underscores." } };
  }
  let dog: string;
  try {
    dog = decodeURIComponent(rawDog);
  } catch {
    return { ok: false, refusal: { status: 400, code: "invalid_dog", message: "A dog id has 1 to 64 letters, digits, dashes or underscores." } };
  }
  if (!validArtifactDog(dog)) {
    return { ok: false, refusal: { status: 400, code: "invalid_dog", message: "A dog id has 1 to 64 letters, digits, dashes or underscores." } };
  }
  return { ok: true, value: dog };
}

export function artifactPrefix(person: string, dog: string): string {
  if (!validArtifactPerson(person)) throw new Error("Invalid artifact person namespace.");
  if (!validArtifactDog(dog)) throw new Error("Invalid artifact dog id.");
  return `artifacts/${person}/${dog}/`;
}

export function artifactKey(person: string, dog: string, relativePath: string): string {
  const prefix = artifactPrefix(person, dog);
  const normalized = normalizeArtifactPath(relativePath);
  if (!normalized.ok) throw new Error(normalized.refusal.message);
  const key = `${prefix}${normalized.value}`;
  if (!key.startsWith(prefix)) throw new Error("Artifact key escaped its namespace.");
  return key;
}

export function parseArtifactSha256(header: string | null): ArtifactCheck<string | undefined> {
  if (header === null || header.trim() === "") return { ok: true, value: undefined };
  const trimmed = header.trim();
  if (!SHA256_HEX.test(trimmed)) {
    return { ok: false, refusal: { status: 400, code: "invalid_sha256", message: "x-laterdog-sha256 must be a 64-character hex SHA-256 digest." } };
  }
  return { ok: true, value: trimmed.toLowerCase() };
}

export function sanitizeArtifactContentType(header: string | null): string {
  if (header === null) return ARTIFACT_DEFAULT_CONTENT_TYPE;
  const trimmed = header.trim();
  if (trimmed.length === 0 || trimmed.length > ARTIFACT_CONTENT_TYPE_MAX_CHARS || hasControlChars(trimmed)) {
    return ARTIFACT_DEFAULT_CONTENT_TYPE;
  }
  return MEDIA_TYPE.test(trimmed) ? trimmed : ARTIFACT_DEFAULT_CONTENT_TYPE;
}

export function parseArtifactContentLength(header: string | null, maxBytes = ARTIFACT_MAX_BYTES): ArtifactCheck<number | undefined> {
  if (header === null || header.trim() === "") return { ok: true, value: undefined };
  const trimmed = header.trim();
  if (!DIGITS.test(trimmed)) {
    return { ok: false, refusal: { status: 400, code: "invalid_content_length", message: "Content-Length must be a non-negative integer." } };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) {
    return { ok: false, refusal: { status: 400, code: "invalid_content_length", message: "Content-Length must be a non-negative integer." } };
  }
  if (value > maxBytes) {
    return { ok: false, refusal: { status: 413, code: "artifact_too_large", message: `Artifacts are limited to ${maxBytes} bytes.` } };
  }
  return { ok: true, value };
}

export function parseArtifactListLimit(raw: string | null): number {
  if (!raw || !/^\d{1,6}$/.test(raw.trim())) return ARTIFACT_LIST_LIMIT_DEFAULT;
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 1) return ARTIFACT_LIST_LIMIT_DEFAULT;
  return Math.min(ARTIFACT_LIST_LIMIT_MAX, value);
}

const hexDigest = (buffer: ArrayBuffer): string =>
  [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

async function sha256OfBytes(bytes: Uint8Array): Promise<string> {
  return hexDigest(await crypto.subtle.digest("SHA-256", bytes));
}

function createStreamingHasher(): { write(chunk: Uint8Array): Promise<void>; finish(): Promise<string> } | null {
  const Digest = (crypto as unknown as { DigestStream?: new (algorithm: string) => WritableStream<Uint8Array> & { digest: Promise<ArrayBuffer> } }).DigestStream;
  if (typeof Digest !== "function") return null;
  const stream = new Digest("SHA-256");
  const writer = stream.getWriter();
  return {
    write: (chunk) => writer.write(chunk),
    finish: async () => {
      await writer.close();
      return hexDigest(await stream.digest);
    },
  };
}

export interface PutArtifactOptions {
  bucket: R2Bucket;
  person: string;
  dog: string;
  path: string;
  body: ReadableStream<Uint8Array> | null;
  contentLength?: number;
  contentType: string;
  sha256?: string;
  maxBytes?: number;
  partBytes?: number;
  now?: () => Date;
}

function buildMetadata(dog: string, path: string, contentType: string, uploadedAt: string, sha256?: string): { httpMetadata: R2HTTPMetadata; customMetadata: Record<string, string> } {
  return {
    httpMetadata: { contentType },
    customMetadata: {
      dog,
      path,
      contentType,
      uploadedAt,
      ...(sha256 ? { sha256 } : {}),
    },
  };
}

async function putKnownLength(
  bucket: R2Bucket,
  key: string,
  body: ReadableStream<Uint8Array> | null,
  declaredLength: number,
  maxBytes: number,
  options: R2PutOptions,
  expectedSha256?: string,
): Promise<{ bytes: number; etag: string }> {
  if (declaredLength > maxBytes) throw new TooLarge(maxBytes);
  if (declaredLength === 0) {
    if (body) {
      const reader = body.getReader();
      try {
        const first = await reader.read();
        if (!first.done && first.value.byteLength > 0) {
          await reader.cancel().catch(() => {});
          throw new ArtifactLengthMismatch(0, first.value.byteLength);
        }
      } finally {
        reader.releaseLock();
      }
    }
    const empty = new Uint8Array(0);
    if (expectedSha256) {
      const actual = await sha256OfBytes(empty);
      if (actual !== expectedSha256) throw new ArtifactSha256Mismatch(expectedSha256, actual);
    }
    const stored = await bucket.put(key, empty, options);
    return { bytes: stored?.size ?? 0, etag: stored?.etag ?? "" };
  }
  if (!body) throw new ArtifactLengthMismatch(declaredLength, 0);

  const Fixed = (globalThis as unknown as { FixedLengthStream?: new (expectedLength: number) => TransformStream<Uint8Array, Uint8Array> }).FixedLengthStream;
  const pipe = typeof Fixed === "function" ? new Fixed(declaredLength) : new TransformStream<Uint8Array, Uint8Array>();
  const hasher = expectedSha256 ? createStreamingHasher() : null;
  const hashChunks: Uint8Array[] | null = expectedSha256 && !hasher ? [] : null;
  let seen = 0;

  const pump = (async () => {
    const reader = body.getReader();
    const writer = pipe.writable.getWriter();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.byteLength === 0) continue;
        seen += value.byteLength;
        if (seen > maxBytes) throw new TooLarge(maxBytes);
        if (seen > declaredLength) throw new ArtifactLengthMismatch(declaredLength, seen);
        if (hasher) await hasher.write(value);
        else if (hashChunks) hashChunks.push(new Uint8Array(value));
        await writer.write(value);
      }
      if (seen !== declaredLength) throw new ArtifactLengthMismatch(declaredLength, seen);
      if (expectedSha256) {
        const actual = hasher ? await hasher.finish() : await sha256OfBytes(concat(hashChunks ?? [], seen));
        if (actual !== expectedSha256) throw new ArtifactSha256Mismatch(expectedSha256, actual);
      }
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => {});
      await reader.cancel().catch(() => {});
      throw error;
    }
  })();

  const putPromise = bucket.put(key, pipe.readable, options);
  const [putOutcome, pumpOutcome] = await Promise.allSettled([putPromise, pump]);
  if (pumpOutcome.status === "rejected") {
    if (putOutcome.status === "fulfilled") await bucket.delete(key).catch(() => {});
    throw pumpOutcome.reason;
  }
  if (putOutcome.status === "rejected") throw putOutcome.reason;
  const stored = putOutcome.value;
  return { bytes: stored?.size ?? seen, etag: stored?.etag ?? "" };
}

async function putChunkedStream(
  bucket: R2Bucket,
  key: string,
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  partBytes: number,
  metadata: { httpMetadata: R2HTTPMetadata; customMetadata: Record<string, string> },
  expectedSha256?: string,
): Promise<{ bytes: number; etag: string }> {
  if (!body) {
    const empty = new Uint8Array(0);
    if (expectedSha256) {
      const actual = await sha256OfBytes(empty);
      if (actual !== expectedSha256) throw new ArtifactSha256Mismatch(expectedSha256, actual);
    }
    const stored = await bucket.put(key, empty, { ...metadata, ...(expectedSha256 ? { sha256: expectedSha256 } : {}) });
    return { bytes: stored?.size ?? 0, etag: stored?.etag ?? "" };
  }

  const reader = body.getReader();
  const hasher = expectedSha256 ? createStreamingHasher() : null;
  let buffered: Uint8Array[] = [];
  let bufferedBytes = 0;
  let totalBytes = 0;
  let upload: R2MultipartUpload | null = null;
  const uploadedParts: R2UploadedPart[] = [];
  const fullChunksForHash: Uint8Array[] | null = expectedSha256 && !hasher ? [] : null;

  const flushPart = async (bytes: Uint8Array): Promise<R2MultipartUpload> => {
    const active = upload ?? await bucket.createMultipartUpload(key, metadata);
    upload = active;
    const partNumber = uploadedParts.length + 1;
    const part = await active.uploadPart(partNumber, bytes);
    uploadedParts.push(part);
    return active;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) throw new TooLarge(maxBytes);
      if (hasher) await hasher.write(value);
      else if (fullChunksForHash) fullChunksForHash.push(new Uint8Array(value));

      let offset = 0;
      while (offset < value.byteLength) {
        const space = partBytes - bufferedBytes;
        const take = Math.min(space, value.byteLength - offset);
        buffered.push(value.subarray(offset, offset + take));
        bufferedBytes += take;
        offset += take;
        if (bufferedBytes === partBytes) {
          const partData = concat(buffered, bufferedBytes);
          buffered = [];
          bufferedBytes = 0;
          upload = await flushPart(partData);
        }
      }
    }

    if (expectedSha256) {
      const actual = hasher ? await hasher.finish() : await sha256OfBytes(concat(fullChunksForHash ?? [], totalBytes));
      if (actual !== expectedSha256) throw new ArtifactSha256Mismatch(expectedSha256, actual);
    }

    if (!upload) {
      const single = concat(buffered, bufferedBytes);
      const stored = await bucket.put(key, single, { ...metadata, ...(expectedSha256 ? { sha256: expectedSha256 } : {}) });
      return { bytes: stored?.size ?? single.byteLength, etag: stored?.etag ?? "" };
    }

    if (bufferedBytes > 0) upload = await flushPart(concat(buffered, bufferedBytes));
    const completed = await upload.complete(uploadedParts);
    return { bytes: completed?.size ?? totalBytes, etag: completed?.etag ?? "" };
  } catch (error) {
    await reader.cancel().catch(() => {});
    const active = upload as R2MultipartUpload | null;
    if (active) await active.abort().catch(() => {});
    throw error;
  }
}

export async function putArtifactObject(options: PutArtifactOptions): Promise<ArtifactPutResult> {
  const maxBytes = options.maxBytes ?? ARTIFACT_MAX_BYTES;
  const partBytes = options.partBytes ?? ARTIFACT_PART_BYTES;
  const key = artifactKey(options.person, options.dog, options.path);
  const uploadedAt = (options.now ?? (() => new Date()))().toISOString();
  const metadata = buildMetadata(options.dog, options.path, options.contentType, uploadedAt, options.sha256);

  const stored = options.contentLength !== undefined
    ? await putKnownLength(
      options.bucket,
      key,
      options.body,
      options.contentLength,
      maxBytes,
      { ...metadata, ...(options.sha256 ? { sha256: options.sha256 } : {}) },
      options.sha256,
    )
    : await putChunkedStream(options.bucket, key, options.body, maxBytes, partBytes, metadata, options.sha256);

  return {
    dog: options.dog,
    path: options.path,
    bytes: stored.bytes,
    etag: stored.etag,
    contentType: options.contentType,
    ...(options.sha256 ? { sha256: options.sha256 } : {}),
  };
}

export async function listArtifactObjects(
  bucket: R2Bucket,
  person: string,
  dog: string,
  options: { cursor?: string; limit?: number; prefix?: string } = {},
): Promise<ArtifactListing> {
  const basePrefix = artifactPrefix(person, dog);
  let queryPrefix = basePrefix;
  if (options.prefix) {
    const normalized = normalizeArtifactPath(options.prefix);
    if (!normalized.ok) throw new Error(normalized.refusal.message);
    queryPrefix = `${basePrefix}${normalized.value}`;
  }
  const listed = await bucket.list({
    prefix: queryPrefix,
    limit: options.limit ?? ARTIFACT_LIST_LIMIT_DEFAULT,
    ...(options.cursor ? { cursor: options.cursor } : {}),
    include: ["httpMetadata", "customMetadata"],
  });
  const objects: ArtifactEntry[] = [];
  let totalBytes = 0;
  for (const object of listed.objects) {
    if (!object.key.startsWith(basePrefix)) continue;
    const relativePath = object.key.slice(basePrefix.length);
    if (!relativePath) continue;
    const contentType = object.httpMetadata?.contentType ?? object.customMetadata?.contentType ?? ARTIFACT_DEFAULT_CONTENT_TYPE;
    const sha256 = object.customMetadata?.sha256;
    totalBytes += object.size;
    objects.push({
      path: relativePath,
      bytes: object.size,
      uploadedAt: object.customMetadata?.uploadedAt ?? object.uploaded.toISOString(),
      etag: object.etag ?? "",
      contentType,
      ...(sha256 ? { sha256 } : {}),
    });
  }
  return {
    dog,
    objects,
    totalBytes,
    truncated: listed.truncated,
    ...(listed.truncated && listed.cursor ? { cursor: listed.cursor } : {}),
  };
}

export function artifactResponseHeaders(object: Pick<R2Object, "size" | "etag" | "httpEtag" | "httpMetadata" | "customMetadata">): Headers {
  const headers = new Headers();
  headers.set("content-type", object.httpMetadata?.contentType ?? object.customMetadata?.contentType ?? ARTIFACT_DEFAULT_CONTENT_TYPE);
  headers.set("content-length", String(object.size));
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  const etag = object.httpEtag || (object.etag ? `"${object.etag}"` : "");
  if (etag) headers.set("etag", etag);
  const sha256 = object.customMetadata?.sha256;
  if (sha256) headers.set("x-laterdog-sha256", sha256);
  return headers;
}
