import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createArchiver, serveArchive } from "../runtime/archive.mjs";
import {
  CALM_SWEEP, FIRST_SWEEP_MS, FULL_SWEEP, LEAST_ARCHIVE_SWEEP_MS, LEAST_IDLE_MS, LEAST_PASS_BYTES, SWEEP_CHECK_MS,
  archiveFirstSweepMs, archiveMoveSteps, archiveScanThenSweep, archiveSweep, archiveSweepCheckMs,
  roomFor, roomToRestore, startArchiveSweeps,
} from "../../../../server/laterdog/archive-pressure.ts";
import { planFor } from "../../../../server/laterdog/budget-upkeep.ts";
import { createHomeSpace, IMAGE_BYTES, spaceFrom, spaceLine, upkeepNeedBytes, type HomeSpace } from "../../../../server/laterdog/disk-budget.ts";
import { SAVE_STATUS_FRESH_MS, freshSaveStatus, readSaveStatus, savesForStorage, type SaveStatus } from "../../../../server/laterdog/save-status.ts";
import {
  ARCHIVE_BATCH_BYTES, ARCHIVE_BATCH_PATHS, ARCHIVE_CALL_MAX_MS, ARCHIVE_CALL_MS, LogArchiveCoordinator, SWEEP_FAILURES_IN_A_ROW,
  archiveBatches, archiveCallMs, archivedSessionOf, claudeSessionIds, logArchiveBridge, threadLogPaths, type LogArchiveBridge,
} from "../../../../server/laterdog/log-archive.ts";

const roots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanups.splice(0)) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const spaceOf = (totalBytes: number, freeBytes: number, saveSliceBytes = 0, saveCopyBytes = 0): HomeSpace => spaceFrom({ at: 0, disk: { totalBytes, freeBytes }, systemBytes: IMAGE_BYTES, ownBytes: 0, saveSliceBytes, saveCopyBytes, pendingRestoreBytes: 0 });
const home = (freeGb: number) => spaceOf(19.2 * GB, freeGb * GB);
const THREADS = ["thread-pressure-1", "thread-pressure-2", "thread-pressure-3", "thread-pressure-4"];
const SESSION = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const SLUG = "-home-dog-work";
const transcript = (id: string) => `.claude/projects/${SLUG}/${id}.jsonl`;
const eventsOf = (id: string) => threadLogPaths(id)[0];

function scratch() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "archive-pressure-")));
  roots.push(root);
  return root;
}
function put(root: string, path: string, bytes: Buffer | string, agoMs: number) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), bytes);
  const when = new Date(Date.now() - agoMs);
  utimesSync(join(root, path), when, when);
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
async function fixture(canRemove: () => Promise<boolean> = async () => true) {
  const root = scratch();
  const archiver = createArchiver({ root, store: memory(), canRemove });
  const service = await serveArchive(archiver, { token: "archive-pressure-fixture" });
  cleanups.push(service.close);
  const bridge = logArchiveBridge(service.url, "archive-pressure-fixture");
  const busy = new Set<string>();
  const cursors: Record<string, Record<string, unknown>> = {};
  const reports: string[] = [];
  const coordinator = (extra: Partial<ConstructorParameters<typeof LogArchiveCoordinator>[0]> = {}) => new LogArchiveCoordinator({
    root, bridge, threads: () => THREADS, idle: id => !busy.has(id), retryMs: 5,
    sessions: id => claudeSessionIds(cursors[id]), report: message => reports.push(message), ...extra,
  });
  return { root, bridge, busy, cursors, reports, coordinator };
}
const here = (root: string, path: string) => existsSync(join(root, path));

it("while tight moves logs of chats idle half an hour and engine sessions idle an hour, as many bytes as the home is short of its goal", () => {
  const tight = home(3);
  expect(tight.level).toBe("tight");
  expect(upkeepNeedBytes(tight)).toBeGreaterThan(LEAST_PASS_BYTES);
  expect(archiveSweep(tight)).toMatchObject({ ageMs: 30 * MINUTE, sessionAgeMs: HOUR, byteLimit: upkeepNeedBytes(tight), sessionByteLimit: upkeepNeedBytes(tight), threadLimit: 1000, everyMs: MINUTE });
});

it("sweeps as it always did while the home has room, harder when tight, and without limit when full", () => {
  expect(archiveSweep(null)).toBe(CALM_SWEEP);
  expect(archiveSweep(home(10))).toBe(CALM_SWEEP);
  expect(archiveSweep(home(5.5))).toBe(CALM_SWEEP);
  expect(CALM_SWEEP).toMatchObject({ ageMs: 24 * HOUR, sessionAgeMs: 72 * HOUR, byteLimit: 64 * MB, sessionByteLimit: 128 * MB, threadLimit: 100, everyMs: 5 * MINUTE });
  const ladder = [CALM_SWEEP, archiveSweep(home(3)), archiveSweep(home(1))];
  expect(ladder[2]).toBe(FULL_SWEEP);
  expect(new Set(ladder).size).toBe(3);
  for (let at = 1; at < ladder.length; at++) {
    const [milder, harder] = [ladder[at - 1]!, ladder[at]!];
    expect(harder.ageMs, `age at step ${at}`).toBeLessThanOrEqual(milder.ageMs);
    expect(harder.sessionAgeMs, `session age at step ${at}`).toBeLessThanOrEqual(milder.sessionAgeMs);
    expect(harder.byteLimit, `bytes at step ${at}`).toBeGreaterThan(milder.byteLimit);
    expect(harder.sessionByteLimit, `session bytes at step ${at}`).toBeGreaterThan(milder.sessionByteLimit);
    expect(harder.threadLimit, `threads at step ${at}`).toBeGreaterThan(milder.threadLimit);
    expect(harder.everyMs, `pace at step ${at}`).toBeLessThanOrEqual(milder.everyMs);
    expect(harder.quietMs, `quiet at step ${at}`).toBeLessThanOrEqual(milder.quietMs);
  }
  expect(FULL_SWEEP).toMatchObject({ ageMs: LEAST_IDLE_MS, sessionAgeMs: HOUR, byteLimit: Infinity, sessionByteLimit: Infinity });
});

it("never takes what a chat used in the last half hour, however full the home is", () => {
  expect(LEAST_IDLE_MS).toBe(30 * MINUTE);
  for (const sweep of [CALM_SWEEP, archiveSweep(home(3)), FULL_SWEEP]) {
    expect(sweep.ageMs).toBeGreaterThanOrEqual(LEAST_IDLE_MS);
    expect(sweep.sessionAgeMs).toBeGreaterThanOrEqual(LEAST_IDLE_MS);
  }
  expect(archiveSweep(home(0))).toMatchObject({ ageMs: LEAST_IDLE_MS, sessionAgeMs: HOUR });
});

it("says there is room to bring files back while the restore slice of the reserve covers them, whatever the size of the disk", () => {
  expect(roomToRestore(null)).toBe(true);
  expect(roomToRestore(home(10))).toBe(true);
  expect(roomToRestore(home(0.6))).toBe(true);
  expect(roomToRestore(home(0.4))).toBe(false);
  expect(roomToRestore(spaceOf(228 * GB, 11 * GB))).toBe(true);
  expect(roomFor(home(3), 2.4 * GB)).toBe(true);
  expect(roomFor(home(3), 2.6 * GB)).toBe(false);
});

it("judges a large home by its own allowance: a small share left is tight, and a pass moves only what it is short of", () => {
  const large = spaceOf(228 * GB, 11.6 * GB);
  expect(large.level).toBe("tight");
  expect(archiveSweep(large).byteLimit).toBe(upkeepNeedBytes(large));
  expect(spaceOf(228 * GB, 80 * GB).level).toBe("room");
  expect(archiveSweep(spaceOf(228 * GB, 80 * GB))).toBe(CALM_SWEEP);
});

function saveStatus(fields: Partial<SaveStatus> = {}): SaveStatus {
  return { version: 1, state: "saved", final: false, startedAt: 1_000, updatedAt: 2_000, endedAt: 2_000, durationMs: 1_000, heldOnDiskBytes: 0, heldInMemoryBytes: 1_070 * MB, copies: [], ...fields };
}

function homeReading(status: () => SaveStatus | null, free: () => number, now: () => number = () => 2_000) {
  return createHomeSpace({ dataDir: "/nowhere", disk: () => ({ totalBytes: 19.2 * GB, freeBytes: free() }), saveStatus: status, systemBytes: () => IMAGE_BYTES, ownBytes: () => 0, now });
}

it("reserves what the last save copied to disk and credits a save still copying, so the reading holds through the save", () => {
  let status: SaveStatus | null = saveStatus({ heldOnDiskBytes: 567 * MB });
  let free = 6 * GB;
  const reading = homeReading(() => status, () => free);
  const calm = reading.read()!;
  expect(calm.reserve.saveBytes).toBe(567 * MB);
  status = saveStatus({ state: "saving", copying: "messages.db", heldOnDiskBytes: 567 * MB });
  free = 6 * GB - 567 * MB;
  const saving = reading.read()!;
  expect(saving.saveCopyBytes).toBe(567 * MB);
  expect(saving.allowanceLeft).toBe(calm.allowanceLeft);
  expect(saving.level).toBe(calm.level);
  expect(archiveSweep(saving)).toBe(archiveSweep(calm));
  expect(roomToRestore(saving)).toBe(roomToRestore(calm));
});

it("holds no save slice while the last save copied its databases to memory", () => {
  const reading = homeReading(() => saveStatus(), () => 6 * GB);
  expect(reading.read()!.reserve.saveBytes).toBe(0);
  expect(homeReading(() => saveStatus({ state: "saving", heldOnDiskBytes: 0 }), () => 6 * GB).read()!.saveCopyBytes).toBe(0);
});

it("keeps the last save's slice through a failed save, a long save and a status that goes quiet, and holds none before any readable status", () => {
  let status: SaveStatus | null = saveStatus({ heldOnDiskBytes: 567 * MB });
  let clock = 2_000;
  const reading = homeReading(() => status, () => 6 * GB, () => clock);
  const saved = reading.read()!;
  expect(saved.reserve.saveBytes).toBe(567 * MB);
  status = saveStatus({ state: "failed", heldOnDiskBytes: 0 });
  expect(reading.read()!.reserve.saveBytes).toBe(567 * MB);
  status = saveStatus({ state: "saving", heldOnDiskBytes: 0 });
  clock = 2_000 + SAVE_STATUS_FRESH_MS + 1;
  expect(reading.read()!.reserve.saveBytes).toBe(567 * MB);
  status = null;
  expect(reading.read()!).toMatchObject({ allowanceLeft: saved.allowanceLeft, level: saved.level });
  expect(homeReading(() => null, () => 6 * GB).read()!.reserve.saveBytes).toBe(0);
  const root = scratch();
  const file = join(root, "save-status.json");
  expect(readSaveStatus(file)).toBeNull();
  for (const body of ["not json", "{}", JSON.stringify({ ...saveStatus(), version: 2 }), JSON.stringify({ ...saveStatus(), heldOnDiskBytes: -1 }), JSON.stringify({ ...saveStatus(), state: "done" }), JSON.stringify({ ...saveStatus(), copies: null })]) {
    writeFileSync(file, body);
    expect(readSaveStatus(file)).toBeNull();
    expect(homeReading(() => readSaveStatus(file), () => 6 * GB).read()!.reserve.saveBytes).toBe(0);
  }
  expect(freshSaveStatus(null)).toBe(false);
});

it("shows the last save in the storage status, marked fresh or not", () => {
  const root = scratch();
  const file = join(root, "save-status.json");
  expect(savesForStorage(file, 2_000)).toBeNull();
  writeFileSync(file, JSON.stringify(saveStatus()));
  expect(savesForStorage(file, 2_000)).toEqual({ ...saveStatus(), fresh: true });
  expect(savesForStorage(file, 2_000 + SAVE_STATUS_FRESH_MS + 1)).toMatchObject({ state: "saved", fresh: false });
});

it("gives one archive call more time the more bytes it carries, up to a ceiling", () => {
  expect(archiveCallMs()).toBe(ARCHIVE_CALL_MS);
  expect(archiveCallMs(32 * MB)).toBe(ARCHIVE_CALL_MS + 64_000);
  expect(archiveCallMs(600 * MB)).toBeGreaterThan(10 * MINUTE);
  expect(archiveCallMs(1024 * GB)).toBe(ARCHIVE_CALL_MAX_MS);
});

it("splits a session's files into calls of bounded size, keeping their order and sending an oversized file alone", () => {
  const files = Array.from({ length: 120 }, (_, at) => ({ path: `f${at}`, size: 10 }));
  const split = archiveBatches(files);
  expect(split.map((batch) => batch.length)).toEqual([ARCHIVE_BATCH_PATHS, ARCHIVE_BATCH_PATHS, 20]);
  expect(split.flat()).toEqual(files);
  const heavy = [{ path: "a", size: 20 * MB }, { path: "b", size: 20 * MB }, { path: "huge", size: 5 * ARCHIVE_BATCH_BYTES }, { path: "c", size: 1 }];
  expect(archiveBatches(heavy).map((batch) => batch.map((file) => file.path))).toEqual([["a"], ["b"], ["huge"], ["c"]]);
  expect(archiveBatches([])).toEqual([]);
});

it("reads the engine session out of an archived path and nothing out of any other path", () => {
  expect(archivedSessionOf(transcript(SESSION))).toBe(SESSION);
  expect(archivedSessionOf(`.laterdog/providers/claude-2/projects/${SLUG}/${SESSION}/tool-results/shot.jpg`)).toBe(SESSION);
  expect(archivedSessionOf(eventsOf(THREADS[0]!))).toBeNull();
  expect(archivedSessionOf(`.claude/projects/${SLUG}/${SESSION}.jsonl.bak`)).toBeNull();
});

it("archives younger logs and sessions only when the sweep it is given asks for them", async () => {
  const f = await fixture();
  f.cursors[THREADS[0]!] = { claude: SESSION };
  put(f.root, eventsOf(THREADS[0]!), "three hours old\n", 3 * HOUR);
  put(f.root, transcript(SESSION), "eight hours old\n", 8 * HOUR);
  let limits = { ...CALM_SWEEP };
  const coordinator = f.coordinator({ sweep: () => limits });
  await coordinator.scan();
  expect(here(f.root, eventsOf(THREADS[0]!))).toBe(true);
  expect(here(f.root, transcript(SESSION))).toBe(true);
  expect(f.reports).toEqual([]);
  limits = { ...archiveSweep(home(3)) };
  await coordinator.scan();
  expect(here(f.root, eventsOf(THREADS[0]!))).toBe(false);
  expect(here(f.root, transcript(SESSION))).toBe(false);
  expect(f.reports[0]).toBe("now archiving logs idle 30 min and engine sessions idle 1 h");
  expect(f.reports[1]).toMatch(/^archived 1 logs \/ 16 bytes and 1 engine session files \/ 16 bytes; free disk \d+ -> \d+ bytes$/);
  f.busy.add(THREADS[0]!);
  expect(await coordinator.beforeTurn(THREADS[0]!, () => true)).toBe(true);
  await coordinator.logsSettled(THREADS[0]!);
  expect(readFileSync(join(f.root, eventsOf(THREADS[0]!)), "utf8")).toBe("three hours old\n");
  expect(readFileSync(join(f.root, transcript(SESSION)), "utf8")).toBe("eight hours old\n");
});

it("keeps a chat that worked minutes ago on a full home, and archives its log after half an hour idle and its session after an hour", async () => {
  const f = await fixture();
  let clock = Date.now();
  f.cursors[THREADS[0]!] = { claude: SESSION };
  put(f.root, eventsOf(THREADS[0]!), "a turn ended three minutes ago\n", 3 * MINUTE);
  put(f.root, transcript(SESSION), "and so did its engine session\n", 3 * MINUTE);
  const coordinator = f.coordinator({ now: () => clock, sweep: () => archiveSweep(home(0.5)) });
  await coordinator.scan();
  expect(here(f.root, eventsOf(THREADS[0]!))).toBe(true);
  expect(here(f.root, transcript(SESSION))).toBe(true);
  clock += 20 * MINUTE;
  await coordinator.scan();
  expect(here(f.root, eventsOf(THREADS[0]!))).toBe(true);
  expect(here(f.root, transcript(SESSION))).toBe(true);
  clock += 10 * MINUTE;
  await coordinator.scan();
  expect(here(f.root, eventsOf(THREADS[0]!))).toBe(false);
  expect(here(f.root, transcript(SESSION))).toBe(true);
  clock += 30 * MINUTE;
  await coordinator.scan();
  expect(here(f.root, transcript(SESSION))).toBe(false);
});

it("starts a turn at once on a full home with two gigabytes free beside a one-gigabyte save copy, bringing the chat's archived log back", async () => {
  const f = await fixture();
  put(f.root, eventsOf(THREADS[0]!), "archived while the chat was idle\n", 30 * HOUR);
  await f.coordinator().scan();
  expect(here(f.root, eventsOf(THREADS[0]!))).toBe(false);
  const GIB = 1024 ** 3;
  const full = spaceOf(17.91 * GIB, 2.02 * GIB, 1.26 * GIB);
  expect(full.level).toBe("full");
  expect(archiveSweep(full)).toBe(FULL_SWEEP);
  const coordinator = f.coordinator({ room: () => roomToRestore(full), sweep: () => archiveSweep(full) });
  f.busy.add(THREADS[0]!);
  expect(await coordinator.beforeTurn(THREADS[0]!, () => true)).toBe(true);
  await coordinator.logsSettled(THREADS[0]!);
  expect(readFileSync(join(f.root, eventsOf(THREADS[0]!)), "utf8")).toBe("archived while the chat was idle\n");
  expect(f.reports.filter((line) => line.startsWith("no room"))).toEqual([]);
});

it("leaves a chat alone for the quiet time after someone read it or a turn began, then archives it", async () => {
  const f = await fixture();
  let clock = Date.now();
  put(f.root, eventsOf(THREADS[0]!), "read a moment ago\n", 30 * HOUR);
  put(f.root, eventsOf(THREADS[1]!), "nobody is looking\n", 30 * HOUR);
  const coordinator = f.coordinator({ now: () => clock, sweep: () => ({ quietMs: 10 * MINUTE }) });
  expect(await coordinator.read(THREADS[0]!, () => "read")).toBe("read");
  await coordinator.scan();
  expect(here(f.root, eventsOf(THREADS[0]!))).toBe(true);
  expect(here(f.root, eventsOf(THREADS[1]!))).toBe(false);
  clock += 9 * MINUTE;
  await coordinator.scan();
  expect(here(f.root, eventsOf(THREADS[0]!))).toBe(true);
  clock += 2 * MINUTE;
  await coordinator.scan();
  expect(here(f.root, eventsOf(THREADS[0]!))).toBe(false);
});

it("keeps a session whose chat was just read, even when another idle chat shares it", async () => {
  const f = await fixture();
  f.cursors[THREADS[0]!] = { claude: SESSION };
  f.cursors[THREADS[1]!] = { claude: SESSION };
  put(f.root, transcript(SESSION), "shared\n", 100 * HOUR);
  const coordinator = f.coordinator({ sweep: () => ({ quietMs: 10 * MINUTE }) });
  await coordinator.readMany([THREADS[1]!], () => null);
  await coordinator.scan();
  expect(here(f.root, transcript(SESSION))).toBe(true);
});

it("sends a large session in several bounded calls and archives every file", async () => {
  const f = await fixture();
  f.cursors[THREADS[0]!] = { claude: SESSION };
  put(f.root, transcript(SESSION), "transcript\n", 100 * HOUR);
  const shots = Array.from({ length: 119 }, (_, at) => `.claude/projects/${SLUG}/${SESSION}/tool-results/shot-${String(at).padStart(3, "0")}.jpg`);
  for (const shot of shots) put(f.root, shot, "jpg", 100 * HOUR);
  const calls: Array<{ paths: number; bytes: number | undefined }> = [];
  const bridge: LogArchiveBridge = { ...f.bridge, archive: (paths, bytes) => { calls.push({ paths: paths.length, bytes }); return f.bridge.archive(paths, bytes); } };
  await f.coordinator({ bridge }).scan();
  expect(calls.map((call) => call.paths)).toEqual([ARCHIVE_BATCH_PATHS, ARCHIVE_BATCH_PATHS, 20]);
  expect(calls.every((call) => typeof call.bytes === "number" && call.bytes > 0)).toBe(true);
  for (const path of [transcript(SESSION), ...shots]) expect(here(f.root, path), path).toBe(false);
  expect(f.reports.at(-1)).toMatch(/^archived 0 logs \/ 0 bytes and 120 engine session files \/ \d+ bytes; free disk/);
});

it("says why it kept a file the archive service would not remove", async () => {
  const f = await fixture(async () => false);
  put(f.root, eventsOf(THREADS[0]!), "held open\n", 30 * HOUR);
  await f.coordinator().scan();
  expect(here(f.root, eventsOf(THREADS[0]!))).toBe(true);
  expect(f.reports).toHaveLength(1);
  expect(f.reports[0]).toMatch(/^archived 0 logs \/ 0 bytes and 0 engine session files \/ 0 bytes; free disk \d+ -> \d+ bytes; kept 1 open-or-unknown$/);
});

it("carries on past one chat whose archive fails and names it", async () => {
  const f = await fixture();
  for (const id of THREADS) put(f.root, eventsOf(id), `${id}\n`, 30 * HOUR);
  const bridge: LogArchiveBridge = { ...f.bridge, archive: (paths, bytes) => paths[0] === eventsOf(THREADS[1]!) ? Promise.reject(new Error("fixture outage")) : f.bridge.archive(paths, bytes) };
  await f.coordinator({ bridge }).scan();
  expect(THREADS.map((id) => here(f.root, eventsOf(id)))).toEqual([false, true, false, false]);
  expect(f.reports.at(-1)).toMatch(/^archived 3 logs \/ \d+ bytes and 0 engine session files \/ 0 bytes; free disk \d+ -> \d+ bytes; 1 failed, first thread-p: fixture outage$/);
});

it("stops a sweep after several failures in a row instead of trying every chat", async () => {
  const f = await fixture();
  const many = Array.from({ length: 12 }, (_, at) => `thread-failing-${String(at).padStart(2, "0")}`);
  for (const id of many) put(f.root, eventsOf(id), `${id}\n`, 30 * HOUR);
  let calls = 0;
  const bridge: LogArchiveBridge = { ...f.bridge, archive: () => { calls += 1; return Promise.reject(new Error("fixture outage")); } };
  await expect(f.coordinator({ bridge, threads: () => many }).scan()).rejects.toThrow("keeps failing");
  expect(calls).toBe(SWEEP_FAILURES_IN_A_ROW);
  expect(f.reports.at(-1)).toContain(`${SWEEP_FAILURES_IN_A_ROW} failed, first thread-f: fixture outage`);
});

it("starts the turn while there is no room to bring its saved log back, makes room, then brings the log back", async () => {
  const f = await fixture();
  put(f.root, eventsOf(THREADS[0]!), "needed before the turn\n", 30 * HOUR);
  put(f.root, eventsOf(THREADS[1]!), "x".repeat(4096), 30 * HOUR);
  await f.coordinator({ threads: () => [THREADS[0]!] }).scan();
  expect(here(f.root, eventsOf(THREADS[0]!))).toBe(false);
  let room = false;
  let asked = 0;
  const coordinator = f.coordinator({
    sweep: () => ({ quietMs: 10 * MINUTE }),
    room: () => { asked += 1; if (!here(f.root, eventsOf(THREADS[1]!))) room = true; return room; },
  });
  f.busy.add(THREADS[0]!);
  expect(await coordinator.beforeTurn(THREADS[0]!, () => true)).toBe(true);
  await coordinator.logsSettled(THREADS[0]!);
  expect(asked).toBeGreaterThan(1);
  expect(here(f.root, eventsOf(THREADS[1]!))).toBe(false);
  expect(readFileSync(join(f.root, eventsOf(THREADS[0]!)), "utf8")).toBe("needed before the turn\n");
  expect(f.reports.filter((line) => line.startsWith("no room"))).toEqual([]);
});

it("keeps the turn pending and says so once while room for its engine session cannot be made", async () => {
  const f = await fixture();
  f.cursors[THREADS[0]!] = { claude: SESSION };
  put(f.root, transcript(SESSION), "needed before the turn\n", 100 * HOUR);
  await f.coordinator().scan();
  expect(here(f.root, transcript(SESSION))).toBe(false);
  let room = false;
  let checks = 0;
  const coordinator = f.coordinator({ room: () => room });
  f.busy.add(THREADS[0]!);
  const turn = coordinator.beforeTurn(THREADS[0]!, () => { checks += 1; if (checks === 4) room = true; return true; });
  expect(await turn).toBe(true);
  expect(f.reports.filter((line) => line.startsWith("no room"))).toEqual(["no room to bring saved engine sessions back; making room and keeping the pending turn"]);
  expect(readFileSync(join(f.root, transcript(SESSION)), "utf8")).toBe("needed before the turn\n");
});

it("starts a turn at once when the disk is full but nothing of that chat is archived", async () => {
  const f = await fixture();
  put(f.root, eventsOf(THREADS[1]!), "another chat's archived log\n", 30 * HOUR);
  await f.coordinator().scan();
  put(f.root, eventsOf(THREADS[0]!), "already here\n", 0);
  const coordinator = f.coordinator({ room: () => false });
  f.busy.add(THREADS[0]!);
  expect(await coordinator.beforeTurn(THREADS[0]!, () => true)).toBe(true);
  expect(f.reports.filter((line) => line.startsWith("no room"))).toEqual([]);
});

it("starts a turn as before when the archive service cannot say what it holds", async () => {
  const f = await fixture();
  const bridge: LogArchiveBridge = { ...f.bridge, pending: () => Promise.reject(new Error("fixture outage")) };
  f.busy.add(THREADS[0]!);
  expect(await f.coordinator({ bridge, room: () => false }).beforeTurn(THREADS[0]!, () => true)).toBe(true);
  const { pending: _unused, ...older } = f.bridge;
  expect(await f.coordinator({ bridge: older, room: () => false }).beforeTurn(THREADS[0]!, () => true)).toBe(true);
});

it("paces calm sweeps a minute after start and every five minutes, and leaves a short home's moves to upkeep", async () => {
  vi.useFakeTimers();
  let free = 10;
  const scans: number[] = [];
  const started = Date.now();
  const stop = startArchiveSweeps({ scan: async () => { scans.push(Date.now() - started); }, space: () => home(free) });
  await vi.advanceTimersByTimeAsync(FIRST_SWEEP_MS - 1);
  expect(scans).toEqual([]);
  await vi.advanceTimersByTimeAsync(SWEEP_CHECK_MS);
  expect(scans).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(CALM_SWEEP.everyMs - SWEEP_CHECK_MS);
  expect(scans).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(2 * SWEEP_CHECK_MS);
  expect(scans).toHaveLength(2);
  free = 0.5;
  await vi.advanceTimersByTimeAsync(20 * MINUTE);
  expect(scans).toHaveLength(2);
  free = 10;
  await vi.advanceTimersByTimeAsync(SWEEP_CHECK_MS);
  expect(scans).toHaveLength(3);
  stop();
  const before = scans.length;
  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  expect(scans).toHaveLength(before);
});

it("keeps production archive sweep defaults unless explicitly overridden for isolated tests", () => {
  expect(archiveFirstSweepMs({})).toBe(FIRST_SWEEP_MS);
  expect(archiveSweepCheckMs({})).toBe(SWEEP_CHECK_MS);
  expect(archiveFirstSweepMs({ LATERDOG_ARCHIVE_SWEEP_FIRST_MS: "200" })).toBe(200);
  expect(archiveSweepCheckMs({ LATERDOG_ARCHIVE_SWEEP_CHECK_MS: "100" })).toBe(100);
  expect(archiveFirstSweepMs({ LATERDOG_ARCHIVE_SWEEP_FIRST_MS: "5" })).toBe(LEAST_ARCHIVE_SWEEP_MS);
  expect(archiveSweepCheckMs({ LATERDOG_ARCHIVE_SWEEP_CHECK_MS: "5" })).toBe(LEAST_ARCHIVE_SWEEP_MS);
  expect(archiveFirstSweepMs({ LATERDOG_ARCHIVE_SWEEP_FIRST_MS: "0" })).toBe(FIRST_SWEEP_MS);
  expect(archiveSweepCheckMs({ LATERDOG_ARCHIVE_SWEEP_CHECK_MS: "soon" })).toBe(SWEEP_CHECK_MS);
});

it("never overlaps calm sweeps, survives a failing one, and stays out of the way while the home is full", async () => {
  vi.useFakeTimers();
  let running = 0;
  let most = 0;
  let scans = 0;
  let free = 10;
  const warned: string[] = [];
  const stop = startArchiveSweeps({
    space: () => home(free),
    warn: (line) => warned.push(line),
    scan: async () => {
      scans += 1;
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 7 * MINUTE));
      running -= 1;
      if (scans === 1) throw new Error("fixture outage");
    },
  });
  await vi.advanceTimersByTimeAsync(30 * MINUTE);
  expect(most).toBe(1);
  expect(scans).toBeGreaterThanOrEqual(2);
  expect(warned).toEqual(["[log archive] scan deferred"]);
  free = 0.5;
  const before = scans;
  await vi.advanceTimersByTimeAsync(30 * MINUTE);
  expect(scans).toBe(before);
  stop();
});

it("names the home's level, what is left of the allowance and what later.dog keeps, in one line", () => {
  expect(spaceLine(home(10))).toBe("laterdog home: work space room, 9.0 GB of 17.0 GB left (10.0 GB free of 19.2 GB, 1.0 GB kept for later.dog)");
  expect(spaceLine(home(3))).toBe("laterdog home: work space tight, 2.0 GB of 17.0 GB left (3.0 GB free of 19.2 GB, 1.0 GB kept for later.dog)");
  expect(spaceLine(home(0.5))).toBe("laterdog home: work space full, 0.0 GB of 17.0 GB left (0.5 GB free of 19.2 GB, 1.0 GB kept for later.dog)");
});

it("moves logs and sessions, then work folders, as upkeep steps that report the bytes they moved, each in its own try", async () => {
  const f = await fixture();
  f.cursors[THREADS[0]!] = { claude: SESSION };
  put(f.root, eventsOf(THREADS[0]!), "x".repeat(1000), 30 * HOUR);
  put(f.root, transcript(SESSION), "y".repeat(500), 100 * HOUR);
  let swept = 0;
  const folders = { sweep: async () => { swept += 1; return 4096; } };
  const steps = archiveMoveSteps(f.coordinator(), folders);
  expect(steps.map((step) => [step.name, step.area, step.kind])).toEqual([["logs and engine sessions to storage", "engine-sessions", "move"], ["work folders to storage", "dog-folders", "move"]]);
  const plan = planFor(home(3), "tight", Date.now(), [], () => false);
  expect(await steps[0]!.run(plan)).toBe(1500);
  expect(await steps[1]!.run(plan)).toBe(4096);
  const warned: string[] = [];
  await archiveScanThenSweep({ scan: () => Promise.reject(new Error("fixture outage")) }, folders, (line) => warned.push(line));
  expect(swept).toBe(2);
  expect(warned).toEqual(["[log archive] scan deferred: fixture outage"]);
  await archiveScanThenSweep(null, { sweep: () => Promise.reject(new Error("no storage")) }, (line) => warned.push(line));
  expect(warned.at(-1)).toBe("[work folders] sweep deferred: no storage");
  expect(archiveMoveSteps(null, null)).toEqual([]);
});
