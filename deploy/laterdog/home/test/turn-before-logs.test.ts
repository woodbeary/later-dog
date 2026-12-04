import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { RESTORE_FILES_AT_ONCE, createArchiver, serveArchive } from "../runtime/archive.mjs";
import { LogArchiveCoordinator, logArchiveBridge, threadLogPaths, type LogArchiveBridge } from "../../../../server/laterdog/log-archive.ts";
import { HeldThreadLogs } from "../../../../server/laterdog/held-thread-logs.ts";
import { createWarmOnIntent } from "../../../../server/laterdog/warm-on-intent.ts";

const roots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const ID = "thread-first-reply";
const [EVENTS, NATIVE] = threadLogPaths(ID);
const SESSION = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const TRANSCRIPT = `.claude/projects/-home-dog-work/${SESSION}.jsonl`;
const LOG = "a line from November\n";
const NATIVE_LOG = "native line from November\n";
const RESUME = "{\"type\":\"user\",\"message\":\"resume me\"}\n";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function put(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
  utimesSync(join(root, path), new Date(0), new Date(0));
}

function gated() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { opened, open };
}

function memory() {
  const blobs = new Map<string, Uint8Array>();
  let index: unknown = null;
  const store = {
    reads: 0,
    readsAtOnce: 0,
    mostAtOnce: 0,
    hold: null as null | { hash: string; opened: Promise<void> },
    async archiveIndex() { return structuredClone(index); },
    async putArchiveIndex(next: unknown) { index = structuredClone(next); },
    async hasArchived(key: string) { return blobs.has(key); },
    async putArchived(key: string, bytes: Uint8Array) { blobs.set(key, new Uint8Array(bytes)); },
    async getArchived(key: string) {
      store.reads += 1;
      store.readsAtOnce += 1;
      store.mostAtOnce = Math.max(store.mostAtOnce, store.readsAtOnce);
      try {
        if (store.hold?.hash === key) await store.hold.opened;
        await new Promise(resolve => setTimeout(resolve, 5));
        const found = blobs.get(key);
        if (!found) throw new Error("missing");
        return found;
      } finally {
        store.readsAtOnce -= 1;
      }
    },
    saved: () => index as { entries: Record<string, { restoredAt?: number }> } | null,
  };
  return store;
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "turn-before-logs-"));
  roots.push(root);
  const store = memory();
  const archiver = createArchiver({ root, store });
  const service = await serveArchive(archiver, { token: "turn-before-logs-fixture" });
  cleanups.push(service.close);
  const calls: string[] = [];
  const real = logArchiveBridge(service.url, "turn-before-logs-fixture");
  const bridge: LogArchiveBridge = {
    ...real,
    restore: paths => { calls.push("logs"); return real.restore(paths); },
    restoreSessions: sessions => { calls.push("sessions"); return real.restoreSessions(sessions); },
  };
  const held = new HeldThreadLogs((file, text) => appendFileSync(file, text));
  const reports: string[] = [];
  const coordinator = new LogArchiveCoordinator({
    root, bridge, held, threads: () => [ID], idle: () => true, sessions: () => [SESSION], retryMs: 5,
    report: line => reports.push(line),
  });
  put(root, EVENTS, LOG);
  put(root, NATIVE, NATIVE_LOG);
  put(root, TRANSCRIPT, RESUME);
  await archiver.archive([EVENTS, NATIVE, TRANSCRIPT]);
  for (const path of [EVENTS, NATIVE, TRANSCRIPT]) expect(existsSync(join(root, path))).toBe(false);
  return { root, store, archiver, coordinator, held, calls, reports };
}

it("starts a turn on an archived chat once its engine session is back, before its logs, and keeps the turn's log lines after the old ones", async () => {
  const f = await fixture();
  const logs = gated();
  f.store.hold = { hash: hash(LOG), opened: logs.opened };
  expect(await f.coordinator.beforeTurn(ID, () => true)).toBe(true);
  expect(readFileSync(join(f.root, TRANSCRIPT), "utf8")).toBe(RESUME);
  expect(existsSync(join(f.root, EVENTS))).toBe(false);
  expect(f.held.keep(ID, join(f.root, EVENTS), "the turn's first event\n")).toBe(true);
  expect(f.held.keep(ID, join(f.root, NATIVE), "the turn's first native line\n")).toBe(true);
  logs.open();
  await f.coordinator.logsSettled(ID);
  expect(f.held.holding(ID)).toBe(false);
  expect(readFileSync(join(f.root, EVENTS), "utf8")).toBe(`${LOG}the turn's first event\n`);
  expect(readFileSync(join(f.root, NATIVE), "utf8")).toBe(`${NATIVE_LOG}the turn's first native line\n`);
  expect(f.held.keep(ID, join(f.root, EVENTS), "later\n")).toBe(false);
});

it("lets a chat read wait for the logs and the turn's held lines", async () => {
  const f = await fixture();
  const logs = gated();
  f.store.hold = { hash: hash(LOG), opened: logs.opened };
  expect(await f.coordinator.beforeTurn(ID, () => true)).toBe(true);
  f.held.keep(ID, join(f.root, EVENTS), "held\n");
  const read = f.coordinator.read(ID, () => readFileSync(join(f.root, EVENTS), "utf8"));
  logs.open();
  expect(await read).toBe(`${LOG}held\n`);
});

it("starts bringing an archived chat back when the person shows intent, so the send finds it there", async () => {
  const f = await fixture();
  const intent = createWarmOnIntent({ warm: () => Promise.resolve("unknown"), prepare: (_botId, threadId) => void f.coordinator.prepare(threadId) });
  expect(await intent.intent("person", "bot-1", ID)).toBe("unknown");
  await f.coordinator.prepare(ID);
  expect(readFileSync(join(f.root, TRANSCRIPT), "utf8")).toBe(RESUME);
  expect(readFileSync(join(f.root, EVENTS), "utf8")).toBe(LOG);
  const readsBefore = f.store.reads;
  expect(await f.coordinator.beforeTurn(ID, () => true)).toBe(true);
  await f.coordinator.logsSettled(ID);
  expect(f.store.reads).toBe(readsBefore);
  expect(await intent.intent("person", "bot-1", ID)).toBe("repeat");
  expect(f.calls.filter(call => call === "sessions")).toHaveLength(2);
});

it("a send during the intent's restore waits only for the session restore already under way", async () => {
  const f = await fixture();
  const session = gated();
  f.store.hold = { hash: hash(RESUME), opened: session.opened };
  const ahead = f.coordinator.prepare(ID);
  let started = false;
  const turn = f.coordinator.beforeTurn(ID, () => true).then(ready => { started = ready; });
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(started).toBe(false);
  session.open();
  await Promise.all([ahead, turn, f.coordinator.logsSettled(ID)]);
  expect(started).toBe(true);
  expect(f.calls.filter(call => call === "sessions")).toHaveLength(1);
  expect(readFileSync(join(f.root, EVENTS), "utf8")).toBe(LOG);
});

it("answers a restore before the archive index is saved, and brings files back several at once", async () => {
  const root = mkdtempSync(join(tmpdir(), "turn-before-logs-"));
  roots.push(root);
  const store = memory();
  const archiver = createArchiver({ root, store });
  const files = Array.from({ length: 8 }, (_, at) => `.claude/projects/-home-dog-work/${SESSION}/tool-results/out-${at}.txt`);
  files.forEach((path, at) => put(root, path, `tool result ${at}\n`));
  await archiver.archive(files);
  const save = gated();
  const putIndex = store.putArchiveIndex;
  store.putArchiveIndex = async (next: unknown) => { await save.opened; return putIndex(next); };
  expect(await archiver.restoreSessions([SESSION])).toMatchObject({ restored: 8, failed: 0 });
  for (const [at, path] of files.entries()) expect(readFileSync(join(root, path), "utf8")).toBe(`tool result ${at}\n`);
  expect(store.mostAtOnce).toBe(RESTORE_FILES_AT_ONCE);
  expect(Object.values(store.saved()!.entries).some(entry => entry.restoredAt)).toBe(false);
  expect((await archiver.status()).files).toBe(0);
  save.open();
  await archiver.indexSaved();
  expect(Object.values(store.saved()!.entries).every(entry => entry.restoredAt)).toBe(true);
});

it("an archive that lands while restore marks are being saved keeps both in the saved index", async () => {
  const root = mkdtempSync(join(tmpdir(), "turn-before-logs-"));
  roots.push(root);
  const store = memory();
  const archiver = createArchiver({ root, store });
  put(root, EVENTS, LOG);
  await archiver.archive([EVENTS]);
  const save = gated();
  const putIndex = store.putArchiveIndex;
  let first = true;
  store.putArchiveIndex = async (next: unknown) => {
    if (first) { first = false; await save.opened; }
    return putIndex(next);
  };
  await archiver.restore([], [EVENTS]);
  put(root, NATIVE, NATIVE_LOG);
  const archived = archiver.archive([NATIVE]);
  save.open();
  expect(await archived).toMatchObject({ archived: 1 });
  await archiver.indexSaved();
  const saved = store.saved()!.entries;
  expect(saved[EVENTS]?.restoredAt).toEqual(expect.any(Number));
  expect(saved[NATIVE]).toBeDefined();
  expect(existsSync(join(root, NATIVE))).toBe(false);
});
