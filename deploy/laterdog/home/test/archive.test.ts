import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { archivable, createArchiver, MAX_HISTORY, NO_ROOM_TO_RESTORE, parseIndex, serveArchive } from "../runtime/archive.mjs";

const made: string[] = [];
const folder = () => { const root = mkdtempSync(join(tmpdir(), "laterdog-archive-")); made.push(root); return root; };
afterEach(() => { for (const root of made.splice(0)) rmSync(root, { recursive: true, force: true }); });
const PATH = ".laterdog/events/thread-123456.ndjson";
const put = (root: string, path = PATH, text = "original transcript") => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

function memory() {
  const blobs = new Map<string, Uint8Array>();
  let index: unknown = null;
  return {
    blobs,
    async archiveIndex() { return structuredClone(index); },
    async putArchiveIndex(next: unknown) { index = structuredClone(next); },
    async hasArchived(hash: string) { return blobs.has(hash); },
    async putArchived(hash: string, bytes: Uint8Array) { blobs.set(hash, new Uint8Array(bytes)); },
    async getArchived(hash: string) { const bytes = blobs.get(hash); if (!bytes) throw new Error("missing"); return bytes; },
    async listArchived() { return { hashes: [...blobs.keys()] }; },
    async deleteArchived(hash: string) { blobs.delete(hash); },
  };
}

describe("archive room and size", () => {
  it("keeps files in storage instead of filling the disk, and says why", async () => {
    const root = folder();
    const store = memory();
    put(root);
    expect(await createArchiver({ root, store }).archive([PATH])).toMatchObject({ archived: 1 });
    const lines: string[] = [];
    const full = createArchiver({ root, store, log: (line: string) => lines.push(line), freeBytes: async () => 100 * 1024 * 1024 });
    expect(await full.restore(["thread-123456"])).toMatchObject({ restored: 0, failed: 1, refused: 1, reason: NO_ROOM_TO_RESTORE });
    expect(existsSync(join(root, PATH))).toBe(false);
    expect(lines.join("\n")).toMatch(/too full to bring them back/);
    const roomy = createArchiver({ root, store, freeBytes: async () => 4 * 1024 ** 3 });
    expect(await roomy.restore(["thread-123456"])).toMatchObject({ restored: 1, failed: 0 });
    expect(readFileSync(join(root, PATH), "utf8")).toBe("original transcript");
  });

  it("keeps only the last few earlier versions of a file archived again and again", async () => {
    const root = folder();
    const store = memory();
    const archive = createArchiver({ root, store });
    for (let round = 0; round < MAX_HISTORY + 4; round += 1) {
      put(root, PATH, `version ${round}`);
      expect(await archive.archive([PATH])).toMatchObject({ archived: 1 });
    }
    const index = parseIndex(await store.archiveIndex());
    expect(index.entries[PATH].history).toHaveLength(MAX_HISTORY);
  });
});

describe("restore timing", () => {
  it("loads the index once, early, and says where a slow restore spent its time", async () => {
    const root = folder();
    const store = memory();
    put(root);
    expect(await createArchiver({ root, store }).archive([PATH])).toMatchObject({ archived: 1 });
    let reads = 0;
    const counted = { ...store, async archiveIndex() { reads += 1; await new Promise((resolve) => setTimeout(resolve, 20)); return store.archiveIndex(); } };
    const lines: string[] = [];
    let clock = 0;
    const archiver = createArchiver({ root, store: counted, log: (line: string) => lines.push(line), now: () => clock, freeBytes: async () => 4 * 1024 ** 3 });
    await archiver.loadIndex();
    expect(reads).toBe(1);
    expect(lines).toEqual([expect.stringMatching(/^archive index loaded in \d+ ms \(1 entries\)$/)]);
    clock = 5_000;
    const slowStore = { ...counted, async getArchived(hash: string) { clock += 1_500; return store.getArchived(hash); } };
    const timed = createArchiver({ root, store: slowStore, log: (line: string) => lines.push(line), now: () => clock, freeBytes: async () => 4 * 1024 ** 3 });
    expect(await timed.restore([], [PATH])).toMatchObject({ restored: 1, failed: 0 });
    expect(lines.at(-1)).toMatch(/^restore of chat logs took 1500 ms: waited 0 ms in the archive queue, loaded the index in 0 ms, brought back 1 file\(s\), 19 bytes$/);
    expect(await archiver.restore([], [PATH])).toMatchObject({ restored: 0 });
    expect(reads).toBe(2);
    expect(lines.filter((line) => line.startsWith("restore of"))).toHaveLength(1);
  });
});

describe("a turn whose saved logs are already back", () => {
  it("restores without rewriting the archive index, and still brings back a file that went missing", async () => {
    const root = folder();
    const base = memory();
    let writes = 0;
    const store = { ...base,
      async putArchiveIndex(next: unknown) { writes += 1; await base.putArchiveIndex(next); } };
    put(root);
    const archiver = createArchiver({ root, store });
    expect(await archiver.archive([PATH])).toMatchObject({ archived: 1 });
    expect(await archiver.restore(["thread-123456"])).toMatchObject({ restored: 1, failed: 0 });
    await archiver.indexSaved();
    const afterFirstRestore = writes;

    expect(await archiver.restore(["thread-123456"])).toMatchObject({ restored: 0, failed: 0 });
    expect(writes).toBe(afterFirstRestore);

    rmSync(join(root, PATH));
    expect(await archiver.restore(["thread-123456"])).toMatchObject({ restored: 1, failed: 0 });
    expect(readFileSync(join(root, PATH), "utf8")).toBe("original transcript");
  });
});

describe("verified cold archive", () => {
  it("round-trips the exact bytes after an archiver restart and preserves the remote copy", async () => {
    const root = folder();
    const store = memory();
    put(root);
    const archive = createArchiver({ root, store });
    expect(await archive.archive([PATH])).toMatchObject({ archived: 1, bytes: 19 });
    expect(existsSync(join(root, PATH))).toBe(false);
    const resumed = createArchiver({ root, store });
    expect(await resumed.restore(["thread-123456"])).toMatchObject({ restored: 1, failed: 0 });
    expect(readFileSync(join(root, PATH), "utf8")).toBe("original transcript");
    rmSync(join(root, PATH));
    expect(await createArchiver({ root, store }).restore(["thread-123456"])).toMatchObject({ restored: 1 });
    expect(store.blobs.size).toBe(1);
  });

  it("keeps the local file when uploading or reading back the remote bytes fails", async () => {
    for (const failure of ["upload", "readback"]) {
      const root = folder();
      const store = memory();
      put(root);
      if (failure === "upload") store.putArchived = async () => { throw new Error("offline"); };
      else store.getArchived = async () => new Uint8Array([1, 2, 3]);
      expect(await createArchiver({ root, store }).archive([PATH])).toMatchObject({ archived: 0 });
      expect(readFileSync(join(root, PATH), "utf8")).toBe("original transcript");
    }
  });

  it("keeps the local file until the saved index is read back and verified", async () => {
    const root = folder();
    const store = memory();
    put(root);
    store.putArchiveIndex = async () => undefined;
    expect(await createArchiver({ root, store }).archive([PATH])).toMatchObject({ archived: 0 });
    expect(existsSync(join(root, PATH))).toBe(true);
  });

  it("refuses changed files while the upload is in flight", async () => {
    const root = folder();
    const store = memory();
    put(root);
    const upload = store.putArchived;
    store.putArchived = async (hash, bytes) => { await upload(hash, bytes); writeFileSync(join(root, PATH), "new transcript with more words"); };
    expect(await createArchiver({ root, store }).archive([PATH])).toMatchObject({ archived: 0 });
    expect(readFileSync(join(root, PATH), "utf8")).toContain("new transcript");
  });

  it("keeps an existing local file rather than replacing it with an older archived one", async () => {
    const root = folder();
    const store = memory();
    put(root);
    const archive = createArchiver({ root, store });
    await archive.archive([PATH]);
    put(root, PATH, "newer transcript");
    await archive.restore(["thread-123456"]);
    expect(readFileSync(join(root, PATH), "utf8")).toBe("newer transcript");
    expect(store.blobs.size).toBe(1);
  });

  it("does not publish corrupt restored bytes at the final path", async () => {
    const root = folder();
    const store = memory();
    put(root);
    const archive = createArchiver({ root, store });
    await archive.archive([PATH]);
    store.getArchived = async () => new Uint8Array([7]);
    expect(await archive.restore(["thread-123456"])).toMatchObject({ restored: 0, failed: 1 });
    expect(existsSync(join(root, PATH))).toBe(false);
  });

  it("refuses symlink ancestors for both archive and restoration", async () => {
    const root = folder();
    const outside = folder();
    mkdirSync(join(root, ".laterdog"), { recursive: true });
    writeFileSync(join(outside, "thread-123456.ndjson"), "outside");
    symlinkSync(outside, join(root, ".laterdog/events"));
    expect(await createArchiver({ root, store: memory() }).archive([PATH])).toMatchObject({ archived: 0 });
    expect(readFileSync(join(outside, "thread-123456.ndjson"), "utf8")).toBe("outside");
    const safe = folder();
    const store = memory();
    put(safe);
    await createArchiver({ root: safe, store }).archive([PATH]);
    rmSync(join(outside, "thread-123456.ndjson"));
    expect(await createArchiver({ root, store }).restore(["thread-123456"])).toMatchObject({ restored: 0, failed: 1 });
    expect(existsSync(join(outside, "thread-123456.ndjson"))).toBe(false);
  });

  it("rejects unsafe paths, credential directories and malformed saved entries", () => {
    for (const path of ["../escape", "/absolute", ".laterdog/events/../auth.json", ".laterdog/providers/codex/auth.json", ".claude/projects/auth.json"]) expect(archivable(path)).toBe(false);
    expect(archivable(PATH)).toBe(true);
    expect(() => parseIndex({ version: 1, entries: { [PATH]: { chunks: [], size: -1, mtimeMs: 0 } } })).toThrow();
  });
});

it("keeps earlier archived versions reachable when a path is reused", async () => {
  const root = folder();
  const store = memory();
  put(root);
  const archive = createArchiver({ root, store });
  await archive.archive([PATH]);
  put(root, PATH, "new version");
  await archive.archive([PATH]);
  const index = await store.archiveIndex() as { entries: Record<string, { history: { size: number }[] }> };
  expect(index.entries[PATH].history).toHaveLength(1);
  expect(index.entries[PATH].history[0].size).toBe(19);
  expect(store.blobs.size).toBe(2);
});

it("archives and restores a file larger than a chunk without buffering the full file", async () => {
  const root = folder();
  const store = memory();
  const bytes = Buffer.alloc(8 * 1024 * 1024 + 13, 17);
  mkdirSync(dirname(join(root, PATH)), { recursive: true });
  writeFileSync(join(root, PATH), bytes);
  const archive = createArchiver({ root, store });
  expect(await archive.archive([PATH])).toMatchObject({ archived: 1, bytes: bytes.length });
  expect(store.blobs.size).toBe(2);
  await archive.restore(["thread-123456"]);
  expect(readFileSync(join(root, PATH)).equals(bytes)).toBe(true);
});

it("requires authorization and bounded requests on its loopback bridge", async () => {
  const root = folder();
  const store = memory();
  put(root);
  const bridge = await serveArchive(createArchiver({ root, store }), { token: "archive-fixture" });
  try {
    expect((await fetch(bridge.url + "/status")).status).toBe(401);
    const headers = { authorization: "Bearer archive-fixture", "content-type": "application/json" };
    expect((await fetch(bridge.url + "/archive", { method: "POST", headers, body: JSON.stringify({ paths: Array(2001).fill(PATH) }) })).status).toBe(400);
    expect(await (await fetch(bridge.url + "/archive", { method: "POST", headers, body: JSON.stringify({ paths: [PATH] }) })).json()).toMatchObject({ archived: 1 });
    expect(await (await fetch(bridge.url + "/restore", { method: "POST", headers, body: JSON.stringify({ contains: ["thread-123456"] }) })).json()).toMatchObject({ restored: 1 });
    expect(readFileSync(join(root, PATH), "utf8")).toBe("original transcript");
  } finally { await bridge.close(); }
});

it("prioritizes restores and status ahead of queued archive calls without breaking serial execution or error isolation", async () => {
  const root = folder();
  const store = memory();
  const firstPath = ".laterdog/events/thread-first111.ndjson";
  const secondPath = ".laterdog/events/thread-second22.ndjson";
  const thirdPath = ".laterdog/events/thread-third333.ndjson";
  const restorePath = ".laterdog/events/thread-restore4.ndjson";
  for (const path of [firstPath, secondPath, thirdPath, restorePath]) put(root, path, `body:${path}`);

  const archive = createArchiver({ root, store });
  expect(await archive.archive([restorePath])).toMatchObject({ archived: 1 });

  const order: string[] = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  let releaseFirst!: () => void;
  let firstEntered!: () => void;
  const holdFirst = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const enteredFirst = new Promise<void>((resolve) => { firstEntered = resolve; });

  const putArchived = store.putArchived;
  const getArchived = store.getArchived;
  let blockedFirst = false;
  store.putArchived = async (hash, bytes) => {
    inFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    try {
      const text = Buffer.from(bytes).toString("utf8");
      if (text.includes("thread-first111") && !blockedFirst) {
        blockedFirst = true;
        order.push("archive-1:start");
        firstEntered();
        await holdFirst;
        order.push("archive-1:end");
      } else if (text.includes("thread-second22")) {
        order.push("archive-2");
        throw new Error("simulated archive-2 failure");
      } else if (text.includes("thread-third333")) {
        order.push("archive-3");
      }
      return await putArchived(hash, bytes);
    } finally {
      inFlight -= 1;
    }
  };
  store.getArchived = async (hash) => {
    inFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    try {
      const bytes = await getArchived(hash);
      if (Buffer.from(bytes).toString("utf8").includes("thread-restore4")) order.push("restore");
      return bytes;
    } finally {
      inFlight -= 1;
    }
  };

  const a1 = archive.archive([firstPath]);
  await enteredFirst;
  const a2 = archive.archive([secondPath]);
  const a3 = archive.archive([thirdPath]);
  const restored = archive.restore([], [restorePath]);
  const stat = archive.status().then((value) => { order.push("status"); return value; });

  releaseFirst();
  const [r1, r2, r3, rr, rs] = await Promise.all([a1, a2, a3, restored, stat]);
  expect(r1).toMatchObject({ archived: 1 });
  expect(r2).toMatchObject({ archived: 0, skipped: [{ path: secondPath, why: "failed" }] });
  expect(r3).toMatchObject({ archived: 1 });
  expect(rr).toMatchObject({ restored: 1, failed: 0 });
  expect(rs.files).toBe(1);
  expect(maxConcurrent).toBe(1);
  expect(order).toEqual(["archive-1:start", "archive-1:end", "restore", "status", "archive-2", "archive-3"]);
  expect(readFileSync(join(root, restorePath), "utf8")).toBe(`body:${restorePath}`);
});
