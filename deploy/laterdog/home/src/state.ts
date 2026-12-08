import { LEGACY_RETENTION } from "./work-folder-retention.ts";
import { sha256 } from "./encoding.ts";

export const STATE_HOST = "state.r2";
export const EMAIL_HOST = "email.internal";
const STATE_KEY = /^(?:manifest\.json|blobs\/[a-f0-9]{64}|restore-points\/\d{1,16}\.json|archive\/index\.json|archive\/blobs\/[a-f0-9]{64})$/;
const BLOB_KEY = /\/blobs\/[a-f0-9]{64}$/;
const RESTORE_POINT_KEY = /\/restore-points\/\d{1,16}\.json$/;
const BLOB_HASH = /^[a-f0-9]{64}$/;
const RESTORE_POINT_NAME = /^\d{1,16}\.json$/;
const BLOB_LIST_PATH = "/blobs/";
const ARCHIVE_BLOB_LIST_PATH = "/archive/blobs/";
export const ARCHIVE_UPLOAD_MAX_BYTES = 12 * 1024 * 1024;
const RESTORE_POINT_LIST_PATH = "/restore-points/";
const CONTAINER_ID = /^[a-f0-9]{16,128}$/;
const R2_OBJECT_LOCKED = "(10069)";
export const HELD_BY_LOCK_TEXT = "A storage lock holds this object, so it stays.";

function heldByLock(error: unknown): boolean {
  return (error instanceof Error ? error.message : String(error)).includes(R2_OBJECT_LOCKED);
}

export interface StateBucket {
  head(key: string): Promise<unknown | null>;
  get(key: string): Promise<{ body: ReadableStream; httpEtag: string; size: number } | null>;
  put(key: string, value: ArrayBuffer, options?: { httpMetadata?: { contentType?: string }; onlyIf?: { etagDoesNotMatch: string }; sha256?: string }): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
  list(options: { prefix: string; cursor?: string; limit?: number }): Promise<{ objects: Array<{ key: string; uploaded?: Date }>; truncated: boolean; cursor?: string }>;
}

export function homePrefix(containerId: string): string {
  if (!CONTAINER_ID.test(containerId)) throw new Error("invalid container id");
  return `homes/${containerId}/`;
}

export function stateOwner(context: { containerId: string; params?: { home?: string } }): string {
  return context.params?.home ?? context.containerId;
}

export function stateKey(containerId: string, url: string): string | null {
  const name = new URL(url).pathname.replace(/^\/+/, "");
  if (!STATE_KEY.test(name)) return null;
  return `${homePrefix(containerId)}${name}`;
}

async function archiveBody(request: Request): Promise<ArrayBuffer | null> {
  const reader = request.body?.getReader();
  if (!reader) return new ArrayBuffer(0);
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > ARCHIVE_UPLOAD_MAX_BYTES) { await reader.cancel(); return null; }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.byteLength; }
  return bytes.buffer;
}

function uploaded(value: unknown): number | undefined {
  if (!value || typeof value !== "object" || !("uploaded" in value) || !(value.uploaded instanceof Date)) return undefined;
  return value.uploaded.getTime();
}

function collectible(object: unknown, watermark: unknown): boolean {
  return !watermark || (uploaded(object) ?? 0) > (uploaded(watermark) ?? Infinity);
}

export async function handleState(request: Request, bucket: StateBucket, containerId: string): Promise<Response> {
  const url = new URL(request.url);
  if ((url.pathname === BLOB_LIST_PATH || url.pathname === ARCHIVE_BLOB_LIST_PATH) && request.method === "GET") {
    const prefix = `${homePrefix(containerId)}${url.pathname.slice(1)}`;
    const page = await bucket.list({ prefix, cursor: url.searchParams.get("cursor") || undefined, limit: 1000 });
    const watermark = url.pathname === BLOB_LIST_PATH ? await bucket.head(homePrefix(containerId) + LEGACY_RETENTION) : null;
    const hashes = page.objects.filter(object => collectible(object, watermark)).map((object) => object.key.slice(prefix.length)).filter((hash) => BLOB_HASH.test(hash));
    return Response.json({ hashes, ...(page.truncated && page.cursor ? { cursor: page.cursor } : {}) });
  }
  if (url.pathname === RESTORE_POINT_LIST_PATH && request.method === "GET") {
    return Response.json({ names: await restorePointNames(bucket, containerId) });
  }
  const key = stateKey(containerId, request.url);
  if (!key) return new Response("Invalid state key", { status: 400 });
  const retained = BLOB_KEY.test(key) && !key.includes("/archive/") ? homePrefix(containerId) + "work-folders/legacy-blobs/" + key.slice(-64) : null;
  if (request.method === "HEAD") return new Response(null, { status: await bucket.head(key) || retained && await bucket.head(retained) ? 200 : 404 });
  if (request.method === "GET") {
    const object = await bucket.get(key) ?? (retained ? await bucket.get(retained) : null);
    if (!object) return new Response("Not found", { status: 404 });
    return new Response(object.body, { headers: { "content-type": "application/octet-stream", "content-length": String(object.size), etag: object.httpEtag } });
  }
  if (request.method === "PUT") {
    const bytes = key.includes("/archive/") ? await archiveBody(request) : await request.arrayBuffer();
    if (bytes === null) return new Response("Archive upload too large", { status: 413 });
    if (BLOB_KEY.test(key) && !key.includes("/archive/")) {
      await bucket.put(key, bytes, { sha256: key.slice(-64), onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: "application/octet-stream" } });
    } else await bucket.put(key, bytes, { httpMetadata: { contentType: "application/octet-stream" } });
    return new Response("Stored", { status: 201 });
  }
  if (request.method === "DELETE" && !key.includes("/archive/") && (BLOB_KEY.test(key) || RESTORE_POINT_KEY.test(key))) {
    if (BLOB_KEY.test(key)) {
      const watermark = await bucket.head(homePrefix(containerId) + LEGACY_RETENTION);
      if (watermark && !collectible(await bucket.head(key), watermark)) return new Response(null, { status: 204 });
    }
    try {
      await bucket.delete(key);
    } catch (error) {
      if (heldByLock(error)) return new Response(HELD_BY_LOCK_TEXT, { status: 423 });
      throw error;
    }
    return new Response(null, { status: 204 });
  }
  return new Response("Method not allowed", { status: 405 });
}

async function restorePointNames(bucket: StateBucket, containerId: string): Promise<string[]> {
  const prefix = `${homePrefix(containerId)}restore-points/`;
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    names.push(...page.objects.map((object) => object.key.slice(prefix.length)).filter((name) => RESTORE_POINT_NAME.test(name)));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return names;
}

export async function forgetHomeState(bucket: StateBucket, containerId: string): Promise<number> {
  const prefix = homePrefix(containerId);
  let removed = 0;
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    const keys = page.objects.map((object) => object.key);
    if (keys.length) await bucket.delete(keys);
    removed += keys.length;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return removed;
}

export async function authorizedState(request: Request, token: string | undefined): Promise<boolean> {
  if (!token) return false;
  const presented = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
  const [given, expected] = await Promise.all([sha256(presented), sha256(token)]);
  let difference = given.length ^ expected.length;
  for (let index = 0; index < expected.length; index += 1) difference |= (given[index] ?? 0) ^ expected[index];
  return difference === 0 && presented.length > 0;
}
