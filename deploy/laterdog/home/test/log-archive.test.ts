import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createArchiver, serveArchive } from "../runtime/archive.mjs";
import { fileIsUnopened } from "../runtime/archive-ownership.mjs";
import { LogArchiveCoordinator, logArchiveBridge, threadLogPaths } from "../../../../server/laterdog/log-archive.ts";

const roots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const ID = "thread-123456";
const PATH = threadLogPaths(ID)[0];
const TEXT = "saved log before the next engine starts\n";
const rootDir = () => {
  const root = mkdtempSync(join(tmpdir(), "log-archive-"));
  roots.push(root);
  return root;
};
function put(root: string, path = PATH, text = TEXT) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
  utimesSync(join(root, path), new Date(0), new Date(0));
}
function memory() {
  const blobs = new Map<string, Uint8Array>();
  let index: unknown = null;
  return {
    async archiveIndex() { return structuredClone(index); },
    async putArchiveIndex(next: unknown) { index = structuredClone(next); },
    async hasArchived(hash: string) { return blobs.has(hash); },
    async putArchived(hash: string, bytes: Uint8Array) { blobs.set(hash, new Uint8Array(bytes)); },
    async getArchived(hash: string) { const found = blobs.get(hash); if (!found) throw new Error("missing"); return found; },
  };
}
async function fixture() {
  const root = rootDir();
  const store = memory();
  const archiver = createArchiver({ root, store });
  const service = await serveArchive(archiver, { token: "isolated-archive-fixture" });
  cleanups.push(service.close);
  const bridge = logArchiveBridge(service.url, "isolated-archive-fixture");
  let busy = false;
  const reports: string[] = [];
  const coordinator = () => new LogArchiveCoordinator({
    root, bridge, threads: () => [ID], idle: () => !busy, retryMs: 5,
    report: message => reports.push(message),
  });
  return { root, store, bridge, archiver, coordinator, reports, claim: () => { busy = true; } };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

it("starts the turn while an archive upload is in flight and brings the log back once the upload settles", async () => {
  const f = await fixture();
  put(f.root);
  const entered = deferred();
  const release = deferred();
  const upload = f.store.putArchived;
  f.store.putArchived = async (...args) => { entered.resolve(); await release.promise; return upload(...args); };
  const coordinator = f.coordinator();
  const scan = coordinator.scan();
  await entered.promise;
  f.claim();
  expect(await coordinator.beforeTurn(ID, () => true)).toBe(true);
  release.resolve();
  await Promise.all([scan, coordinator.logsSettled(ID)]);
  expect(readFileSync(join(f.root, PATH), "utf8")).toBe(TEXT);
  expect(coordinator.status()).toMatchObject({ enabled: true, archivedFiles: 1, archivedBytes: Buffer.byteLength(TEXT), lastScanAt: expect.any(Number), freeBefore: expect.any(Number), freeAfter: expect.any(Number) });
  expect(f.reports.join(" ")).toMatch(/archived 1 logs.*free disk/);
});

it("a restarted server waits for the runtime's in-flight archive and restores exact bytes", async () => {
  const f = await fixture();
  put(f.root);
  const entered = deferred();
  const release = deferred();
  const upload = f.store.putArchived;
  f.store.putArchived = async (...args) => { entered.resolve(); await release.promise; return upload(...args); };
  const oldScan = f.coordinator().scan();
  await entered.promise;
  f.claim();
  const restarted = f.coordinator();
  const startup = restarted.beforeTurn(ID, () => true);
  release.resolve();
  await oldScan;
  expect(await startup).toBe(true);
  await restarted.logsSettled(ID);
  expect(readFileSync(join(f.root, PATH), "utf8")).toBe(TEXT);
});

it("starts the turn during a log restore outage and keeps bringing the log back beside it", async () => {
  const f = await fixture();
  put(f.root);
  await f.archiver.archive([PATH]);
  f.claim();
  const fetch = f.store.getArchived;
  let attempts = 0;
  f.store.getArchived = async hash => {
    attempts++;
    if (attempts <= 3) throw new Error("isolated storage outage");
    return fetch(hash);
  };
  const coordinator = f.coordinator();
  expect(await coordinator.beforeTurn(ID, () => true)).toBe(true);
  await coordinator.logsSettled(ID);
  expect(attempts).toBe(4);
  expect(readFileSync(join(f.root, PATH), "utf8")).toBe(TEXT);
  expect(f.reports).toEqual([expect.stringMatching(/^thread-1 saved logs unavailable .*the turn runs and its new log lines wait$/)]);
});

it("a stopped pending turn never dispatches during an engine session restore outage", async () => {
  const f = await fixture();
  const session = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  const provider = `.claude/projects/project/${session}.jsonl`;
  put(f.root, provider);
  await f.archiver.archive([provider]);
  let current = true;
  f.store.getArchived = async () => { current = false; throw new Error("unavailable"); };
  const coordinator = new LogArchiveCoordinator({ root: f.root, bridge: f.bridge, threads: () => [ID], idle: () => false, sessions: () => [session], retryMs: 5 });
  expect(await coordinator.beforeTurn(ID, () => current)).toBe(false);
  expect(existsSync(join(f.root, provider))).toBe(false);
});

it("restores history after runtime and coordinator restart and refuses a blank read on outage", async () => {
  const f = await fixture();
  put(f.root);
  await f.archiver.archive([PATH]);
  const restored = await serveArchive(createArchiver({ root: f.root, store: f.store }), { token: "restart-fixture" });
  cleanups.push(restored.close);
  const coordinator = new LogArchiveCoordinator({
    root: f.root, bridge: logArchiveBridge(restored.url, "restart-fixture"), threads: () => [ID], idle: () => true,
  });
  expect(await coordinator.read(ID, () => readFileSync(join(f.root, PATH), "utf8"))).toBe(TEXT);
  rmSync(join(f.root, PATH));
  f.store.getArchived = async () => { throw new Error("offline"); };
  let read = false;
  await expect(coordinator.read(ID, () => { read = true; })).rejects.toThrow(/not restored/);
  expect(read).toBe(false);
});

it("does not restore engine sessions the thread does not resume through the log consumer", async () => {
  const f = await fixture();
  const provider = ".claude/projects/project/0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d.jsonl";
  put(f.root);
  put(f.root, provider);
  await f.archiver.archive([PATH, provider]);
  const coordinator = f.coordinator();
  expect(await coordinator.beforeTurn(ID, () => true)).toBe(true);
  await coordinator.logsSettled(ID);
  expect(existsSync(join(f.root, provider))).toBe(false);
  expect(readFileSync(join(f.root, PATH), "utf8")).toBe(TEXT);
});

it("bounds scans by bytes, age, known threads and current busy state", async () => {
  const f = await fixture();
  put(f.root);
  put(f.root, ".laterdog/native/unknown-123456.ndjson");
  const recent = threadLogPaths("recent-123456")[0];
  put(f.root, recent);
  utimesSync(join(f.root, recent), new Date(), new Date());
  const options = { root: f.root, bridge: f.bridge, threads: () => [ID, "recent-123456"], idle: () => true };
  await new LogArchiveCoordinator({ ...options, byteLimit: 1 }).scan();
  expect(existsSync(join(f.root, PATH))).toBe(true);
  await new LogArchiveCoordinator({ ...options, idle: () => false }).scan();
  expect(existsSync(join(f.root, PATH))).toBe(true);
  await new LogArchiveCoordinator(options).scan();
  expect(existsSync(join(f.root, PATH))).toBe(false);
  expect(existsSync(join(f.root, recent))).toBe(true);
  expect(existsSync(join(f.root, ".laterdog/native/unknown-123456.ndjson"))).toBe(true);
});

it("refuses removal when process ownership is unknown or an open descriptor names the inode", async () => {
  const root = rootDir();
  put(root);
  const proc = join(root, "proc");
  mkdirSync(join(proc, "123/fd"), { recursive: true });
  const { linkSync } = await import("node:fs");
  linkSync(join(root, PATH), join(proc, "123/fd/7"));
  expect(await fileIsUnopened(join(root, PATH), { proc })).toBe(false);
  expect(await fileIsUnopened(join(root, PATH), { proc: join(root, "missing") })).toBe(false);
  rmSync(join(proc, "123/fd/7"));
  expect(await fileIsUnopened(join(root, PATH), { proc })).toBe(true);
  const kept = createArchiver({ root, store: memory(), canRemove: async () => false });
  expect(await kept.archive([PATH])).toMatchObject({ archived: 0, skipped: [{ path: PATH, why: "open-or-unknown" }] });
  expect(existsSync(join(root, PATH))).toBe(true);
});

it("does not remove a file changed during the ownership check", async () => {
  const root = rootDir();
  put(root);
  const archive = createArchiver({
    root, store: memory(), canRemove: async () => { put(root, PATH, "newer data"); return true; },
  });
  expect(await archive.archive([PATH])).toMatchObject({ archived: 0 });
  expect(readFileSync(join(root, PATH), "utf8")).toBe("newer data");
});

it("archives idle room and orphan thread logs when orphanLogs is enabled, keeping young, active or symlinked logs", async () => {
  const f = await fixture();
  const room = "room-thread-123456";
  const orphanEvents = "orphan-events-123456";
  const orphanNative = "orphan-native-123456";
  const orphanBusy = "orphan-busy-123456";
  const orphanFresh = "orphan-fresh-123456";
  const orphanLink = "orphan-link-123456";
  put(f.root, threadLogPaths(room)[0], "room log\n");
  put(f.root, threadLogPaths(orphanEvents)[0], "orphan events\n");
  put(f.root, threadLogPaths(orphanNative)[1], "orphan native\n");
  put(f.root, threadLogPaths(orphanBusy)[0], "orphan busy\n");
  put(f.root, threadLogPaths(orphanFresh)[0], "orphan fresh\n");
  utimesSync(join(f.root, threadLogPaths(orphanFresh)[0]), new Date(), new Date());
  put(f.root, "elsewhere.ndjson", "outside\n");
  const { symlinkSync } = await import("node:fs");
  symlinkSync(join(f.root, "elsewhere.ndjson"), join(f.root, threadLogPaths(orphanLink)[0]));
  const busy = new Set([orphanBusy]);
  const coordinator = new LogArchiveCoordinator({
    root: f.root,
    bridge: f.bridge,
    threads: () => [ID, room],
    orphanLogs: true,
    idle: id => !busy.has(id),
    retryMs: 5,
  });
  await coordinator.scan();
  expect(existsSync(join(f.root, threadLogPaths(room)[0]))).toBe(false);
  expect(existsSync(join(f.root, threadLogPaths(orphanEvents)[0]))).toBe(false);
  expect(existsSync(join(f.root, threadLogPaths(orphanNative)[1]))).toBe(false);
  expect(existsSync(join(f.root, threadLogPaths(orphanBusy)[0]))).toBe(true);
  expect(existsSync(join(f.root, threadLogPaths(orphanFresh)[0]))).toBe(true);
  expect(readFileSync(join(f.root, "elsewhere.ndjson"), "utf8")).toBe("outside\n");
  expect(await coordinator.beforeTurn(room, () => true)).toBe(true);
  await coordinator.logsSettled(room);
  expect(readFileSync(join(f.root, threadLogPaths(room)[0]), "utf8")).toBe("room log\n");
  expect(await coordinator.read(orphanEvents, () => readFileSync(join(f.root, threadLogPaths(orphanEvents)[0]), "utf8"))).toBe("orphan events\n");
});

it("rotates orphan log sweeps across threadLimit without starving later orphans", async () => {
  const f = await fixture();
  const ids = ["orphan-aaa-123456", "orphan-bbb-123456", "orphan-ccc-123456"];
  for (const id of ids) put(f.root, threadLogPaths(id)[0], `${id}\n`);
  const coordinator = new LogArchiveCoordinator({
    root: f.root,
    bridge: f.bridge,
    threads: () => [],
    orphanLogs: true,
    idle: () => true,
    threadLimit: 1,
  });
  await coordinator.scan();
  expect(ids.map(id => existsSync(join(f.root, threadLogPaths(id)[0])))).toEqual([false, true, true]);
  await coordinator.scan();
  expect(ids.map(id => existsSync(join(f.root, threadLogPaths(id)[0])))).toEqual([false, false, true]);
  await coordinator.scan();
  expect(ids.map(id => existsSync(join(f.root, threadLogPaths(id)[0])))).toEqual([false, false, false]);
});

it("says where the time went when a chat's saved logs are slow to come back", async () => {
  const f = await fixture();
  put(f.root);
  await f.archiver.archive([PATH]);
  let clock = 0;
  const bridge = { ...f.bridge, async restore(paths: string[]) { clock += 1_200; return f.bridge.restore(paths); } };
  const reports: string[] = [];
  const coordinator = new LogArchiveCoordinator({ root: f.root, bridge, threads: () => [ID], idle: () => true, retryMs: 5, now: () => clock, report: message => reports.push(message) });
  expect(await coordinator.beforeTurn(ID, () => true)).toBe(true);
  await coordinator.logsSettled(ID);
  expect(readFileSync(join(f.root, PATH), "utf8")).toBe(TEXT);
  expect(reports).toEqual(["thread-1 logs came back beside the turn in 1200 ms"]);
  clock = 0;
  const quick = new LogArchiveCoordinator({ root: f.root, bridge: f.bridge, threads: () => [ID], idle: () => true, retryMs: 5, now: () => clock, report: message => reports.push(message) });
  expect(await quick.beforeTurn(ID, () => true)).toBe(true);
  await quick.logsSettled(ID);
  expect(reports).toHaveLength(1);
});
