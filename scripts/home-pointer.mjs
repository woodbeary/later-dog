import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const POINTER_FILE = "current.json";
export const HISTORY_FOLDER = "releases/";
export const ABSENT = { etagDoesNotMatch: "*" };

export class PointerMoved extends Error {
  constructor(key, now) {
    super(`${key} changed underneath this write; it now ${now ? `names ${describePointer(now)}` : "is gone"}, so nothing was switched`);
    this.name = "PointerMoved";
    this.now = now;
  }
}

export function describePointer(pointer) {
  if (!pointer) return "no pushed code";
  const name = pointer.id ?? pointer.label ?? "unnamed code";
  return `${name} (${String(pointer.hash).slice(0, 12)}${pointer.when === "away" ? ", once its person is away" : ""})`;
}

export function historyPrefix(pointerKey) {
  return `${pointerKey.slice(0, pointerKey.lastIndexOf("/") + 1)}${HISTORY_FOLDER}`;
}

export function historyKey(pointerKey, pointer) {
  return `${historyPrefix(pointerKey)}${pointer.at}-${pointer.hash.slice(0, 16)}.json`;
}

export function withoutReplaced(pointer) {
  if (!pointer) return null;
  const { replaces: _replaced, ...rest } = pointer;
  return rest;
}

async function parsed(object) {
  return object ? JSON.parse(await object.text()) : null;
}

export function pointerStore(bucket, key) {
  const keep = async (pointer) => {
    if (typeof pointer?.hash !== "string" || typeof pointer.at !== "string") return;
    await bucket.put(historyKey(key, pointer), JSON.stringify(pointer), { onlyIf: ABSENT, httpMetadata: { contentType: "application/json" } });
  };
  const current = async () => parsed(await bucket.get(key));
  return {
    key,
    async read() {
      const object = await bucket.get(key);
      return object ? { pointer: await parsed(object), etag: object.etag } : { pointer: null, etag: null };
    },
    async write(next, seen, { replaces = withoutReplaced(seen.pointer) } = {}) {
      const pointer = replaces === undefined ? withoutReplaced(next) : { ...withoutReplaced(next), replaces };
      const written = await bucket.put(key, JSON.stringify(pointer), { onlyIf: seen.etag ? { etagMatches: seen.etag } : ABSENT, httpMetadata: { contentType: "application/json" } });
      if (!written) throw new PointerMoved(key, await current());
      if (seen.pointer) await keep(seen.pointer);
      await keep(pointer);
      return { pointer, etag: written.etag };
    },
    async remove(seen) {
      const now = await bucket.head(key);
      if ((now?.etag ?? null) !== seen.etag) throw new PointerMoved(key, await current());
      if (seen.pointer) await keep(seen.pointer);
      await bucket.delete(key);
      return { pointer: null, etag: null };
    },
    async kept(pointer) {
      return parsed(await bucket.get(historyKey(key, pointer)));
    },
    async history() {
      const keys = [];
      let cursor;
      do {
        const page = await bucket.list({ prefix: historyPrefix(key), cursor });
        keys.push(...page.objects.map((object) => object.key));
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
      return keys.sort();
    },
  };
}

export async function withRemoteBucket(bucketName, use) {
  const { getPlatformProxy } = await import("wrangler");
  const dir = await mkdtemp(join(tmpdir(), "laterdog-bucket-"));
  const configPath = join(dir, "wrangler.json");
  await writeFile(configPath, JSON.stringify({ name: "laterdog-release", compatibility_date: "2025-11-01", r2_buckets: [{ binding: "BUCKET", bucket_name: bucketName, remote: true }] }));
  const proxy = await getPlatformProxy({ configPath, remoteBindings: true, persist: false });
  try {
    return await use(proxy.env.BUCKET);
  } finally {
    await proxy.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}
