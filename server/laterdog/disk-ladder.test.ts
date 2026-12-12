import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { budgetUpkeep, type UpkeepRun } from "./budget-upkeep.ts";
import { IMAGE_BYTES, spaceFrom, type HomeSpace } from "./disk-budget.ts";
import { DISK_RUNGS, diskRung, FULL_PRUNE_EVERY_MS, fileLadderStore, memoryStore, rebuildableSteps, STORE_PRUNE_EVERY_MS, TIDY_IDLE_MS, tidyIdleChats, tidyOrder, trackedByGit, type LadderStore, type RebuildableDeps } from "./disk-ladder.ts";
import type { WorkspaceTask } from "./janitor.ts";
import type { ProcessInfo } from "./process-reaper.ts";

const fresh = () => ({ cleared: {}, prunedAt: null });

const GB = 1024 ** 3;
const NOW = 1_000_000_000_000;
const disk = (freeShare: number) => ({ totalBytes: 20 * GB, freeBytes: Math.round(20 * GB * freeShare) });
const spaceAt = (freeBytes: number, at = NOW): HomeSpace => spaceFrom({ at, disk: { totalBytes: 20 * GB, freeBytes }, systemBytes: IMAGE_BYTES, ownBytes: 0, saveSliceBytes: 0, saveCopyBytes: 0, pendingRestoreBytes: 0 });
const untracked = () => false;

function fill(path: string, bytes = 64 * 1024) {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "blob"), Buffer.alloc(bytes, 1));
}

function chat(root: string, name: string, over: Partial<WorkspaceTask> = {}): WorkspaceTask {
  const dir = join(root, "dog", name);
  fill(join(dir, "app/node_modules/react"));
  fill(join(dir, "app/.next/cache"));
  writeFileSync(join(dir, "app/page.tsx"), "export default 1");
  fill(join(dir, "app/.git/objects"));
  fill(join(dir, "app/.git/.cache"));
  return { dir, busy: false, closed: false, lastActiveAt: NOW - TIDY_IDLE_MS - 1, ...over };
}

describe("the legacy rungs the shell refusals still name", () => {
  it("are set in one place, mildest first, and act long before the old low-disk mark", () => {
    expect(DISK_RUNGS.map((step) => step.name)).toEqual(["tidy", "sweep", "move", "refuse", "floor", "emergency"]);
    expect(DISK_RUNGS.every((step, at) => at === 0 || step.freeBelow <= DISK_RUNGS[at - 1]!.freeBelow)).toBe(true);
    expect(diskRung(disk(0.5))).toBe(0);
    expect(diskRung(disk(0.34))).toBe(1);
    expect(diskRung(disk(0.2))).toBe(2);
    expect(diskRung({ totalBytes: 19.2 * GB, freeBytes: 3.1 * GB })).toBe(2);
    expect(diskRung(disk(0.01))).toBe(6);
    expect(diskRung({ totalBytes: 19.2 * GB, freeBytes: 0.99 * GB })).toBe(6);
    expect(diskRung({ totalBytes: 19.2 * GB, freeBytes: 1.5 * GB })).toBe(4);
    expect(diskRung(null)).toBe(0);
    expect(diskRung({ totalBytes: 19.2 * GB, freeBytes: 4.9 * GB })).toBe(2);
    expect(diskRung({ totalBytes: 19.2 * GB, freeBytes: 1.95 * GB })).toBe(4);
  });
});

describe("rebuildable output of quiet chats", () => {
  it("clears node_modules and build caches of a chat with no turn running", () => {
    const root = mkdtempSync(join(tmpdir(), "ladder-"));
    const quiet = chat(root, "quiet");
    const result = tidyIdleChats([quiet], [], untracked);
    expect(existsSync(join(quiet.dir, "app/node_modules"))).toBe(false);
    expect(existsSync(join(quiet.dir, "app/.next"))).toBe(false);
    expect(result.chats).toBe(1);
    expect(result.freed).toBeGreaterThan(100 * 1024);
  });

  it("never touches a chat where a turn is running", () => {
    const root = mkdtempSync(join(tmpdir(), "ladder-"));
    const busy = chat(root, "busy", { busy: true, lastActiveAt: NOW - 30 * 24 * 60 * 60_000 });
    expect(tidyOrder([busy], fresh(), NOW)).toEqual([]);
  });

  it("only touches a chat idle for a day or more, and leaves a chat it knows nothing about", () => {
    const root = mkdtempSync(join(tmpdir(), "ladder-"));
    const recent = chat(root, "recent", { lastActiveAt: NOW - TIDY_IDLE_MS + 60_000 });
    const unknown = chat(root, "unknown", { lastActiveAt: null });
    const gone = chat(root, "gone", { lastActiveAt: null, closed: true });
    const day = chat(root, "day", { lastActiveAt: NOW - TIDY_IDLE_MS });
    expect(tidyOrder([recent, unknown, gone, day], fresh(), NOW).map((c) => c.dir)).toEqual([gone.dir, day.dir]);
  });

  it("never touches source files or anything inside .git", () => {
    const root = mkdtempSync(join(tmpdir(), "ladder-"));
    const quiet = chat(root, "quiet");
    tidyIdleChats([quiet], [], untracked);
    expect(readFileSync(join(quiet.dir, "app/page.tsx"), "utf8")).toBe("export default 1");
    expect(existsSync(join(quiet.dir, "app/.git/objects/blob"))).toBe(true);
    expect(existsSync(join(quiet.dir, "app/.git/.cache/blob"))).toBe(true);
  });

  it("never touches output a live process works in", () => {
    const root = mkdtempSync(join(tmpdir(), "ladder-"));
    const quiet = chat(root, "quiet");
    tidyIdleChats([quiet], [{ pid: 9, ppid: 1, cwd: join(quiet.dir, "app"), argv: "node server.js" }], untracked);
    expect(existsSync(join(quiet.dir, "app/node_modules/react/blob"))).toBe(true);
  });

  it("never removes output a process holds a file open in, and tries that chat again later", () => {
    const root = mkdtempSync(join(tmpdir(), "ladder-"));
    const quiet = chat(root, "quiet");
    const result = tidyIdleChats([quiet], [], untracked, () => false, [join(quiet.dir, "app/node_modules/react/blob")]);
    expect(existsSync(join(quiet.dir, "app/node_modules/react/blob"))).toBe(true);
    expect(existsSync(join(quiet.dir, "app/.next"))).toBe(false);
    expect(result.done).toEqual([]);
  });

  it("never removes a folder the repository tracks, even one named like build output", () => {
    const root = mkdtempSync(join(tmpdir(), "ladder-"));
    const repo = join(root, "dog", "vendored");
    fill(join(repo, "node_modules/kept"));
    fill(join(repo, ".cache/scratch"));
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    git("init", "-q");
    git("add", "-f", "node_modules/kept/blob");
    expect(trackedByGit(join(repo, "node_modules"))).toBe(true);
    expect(trackedByGit(join(repo, ".cache"))).toBe(false);
    tidyIdleChats([{ dir: repo, busy: false, closed: true, lastActiveAt: null }], [], trackedByGit);
    expect(existsSync(join(repo, "node_modules/kept/blob"))).toBe(true);
    expect(existsSync(join(repo, ".cache"))).toBe(false);
  });

  it("counts a chat as done only when nothing removable is left, so a chat kept busy by a live program is tried again", async () => {
    const root = mkdtempSync(join(tmpdir(), "ladder-"));
    const held = chat(root, "held");
    const quiet = chat(root, "quiet");
    const live: ProcessInfo[] = [{ pid: 9, ppid: 1, cwd: join(held.dir, "app"), argv: "node server.js" }];
    const result = tidyIdleChats([held, quiet], live, untracked);
    expect(result.visited).toEqual([held.dir, quiet.dir]);
    expect(result.done).toEqual([quiet.dir]);
    const store = memoryStore();
    const steps = rebuildableSteps({ chats: () => [held], live: () => live, tracked: untracked, sweepTemp: () => ({ removed: [], freed: 0 }), pruneCaches: () => 0, store });
    const output = steps.find((step) => step.name === "rebuildable output")!;
    await output.run({ reason: "tight", level: "tight", now: NOW, needBytes: 1, guardMs: 0, rebuildableIdleMs: TIDY_IDLE_MS, deletedKeepMs: 0, threadIds: [], enough: () => false });
    expect(store.load().cleared).toEqual({});
  });

  it("treats a folder outside any repository as untracked, and one it cannot check as tracked", () => {
    const root = mkdtempSync(join(tmpdir(), "ladder-"));
    fill(join(root, "node_modules/x"));
    expect(trackedByGit(join(root, "node_modules"))).toBe(false);
    expect(trackedByGit(join(root, "missing/node_modules"))).toBe(true);
  });
});

type Upkeep = {
  pass(reason?: Parameters<typeof budgetUpkeep>[1]): Promise<UpkeepRun>;
  lines: string[];
  calls: string[];
  chats: WorkspaceTask[];
  store: LadderStore;
  setFree(bytes: number): void;
  freeAfterClear(bytes: number): void;
  setNow(at: number): void;
};

function upkeepAt(freeBytes: number, names = ["quiet"], store: LadderStore = fileLadderStore(join(mkdtempSync(join(tmpdir(), "ladder-mem-")), "disk-ladder.json")), over: Partial<RebuildableDeps> = {}): Upkeep {
  const root = mkdtempSync(join(tmpdir(), "ladder-"));
  const chats = names.map((name, at) => chat(root, name, { lastActiveAt: NOW - TIDY_IDLE_MS - (names.length - at) * 60_000 }));
  const lines: string[] = [];
  const calls: string[] = [];
  let free = freeBytes;
  let now = NOW;
  let afterClear: number | null = null;
  let temps = 0;
  const steps = rebuildableSteps({
    chats: () => chats,
    live: () => [],
    tracked: () => { if (afterClear !== null) free = afterClear; return false; },
    sweepTemp: () => { calls.push("temp"); temps += 1; return temps === 1 ? { removed: ["/t/x"], freed: 1024 ** 2 } : { removed: [], freed: 0 }; },
    dropDeleted: (keepMs) => { calls.push(`deleted kept ${keepMs / 86_400_000} days`); return 0; },
    pruneCaches: () => { calls.push("caches"); return 2 * 1024 ** 2; },
    store,
    ...over,
  });
  return {
    pass: (reason = "tight") => budgetUpkeep({ space: () => spaceAt(free, now), steps, now: () => now, log: (line) => lines.push(line) }, reason),
    lines, calls, chats, store,
    setFree: (next) => { free = next; },
    freeAfterClear: (next) => { afterClear = next; },
    setNow: (next) => { now = next; },
  };
}

const kept = (c: WorkspaceTask) => existsSync(join(c.dir, "app/node_modules/react/blob"));

describe("upkeep of rebuildable output and caches", () => {
  it("does nothing while the home has room", async () => {
    const { pass, lines, calls, chats } = upkeepAt(12 * GB);
    expect((await pass("hourly")).evicted).toBe(false);
    expect(lines).toEqual([]);
    expect(calls).toEqual([]);
    expect(kept(chats[0]!)).toBe(true);
  });

  it("at tight sweeps temp, keeps deleted chats a week, clears output of chats idle a day, then prunes caches, in one line", async () => {
    const { pass, lines, calls, chats } = upkeepAt(4 * GB);
    const run = await pass();
    expect(run.level).toBe("tight");
    expect(calls).toEqual(["temp", "deleted kept 7 days", "caches"]);
    expect(kept(chats[0]!)).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^laterdog home: upkeep \(tight\) at tight: freed \d+ MB \(chat temp files 1 MB, rebuildable output \d+ MB, package caches 2 MB\); work space tight$/);
  });

  it("writes nothing on a pass that removed nothing", async () => {
    const { pass, lines } = upkeepAt(4 * GB);
    await pass();
    await pass();
    expect(lines).toHaveLength(1);
  });

  it("works from the least recently used chat and stops once the allowance is back above the goal", async () => {
    const { pass, chats, freeAfterClear } = upkeepAt(4 * GB, ["oldest", "middle", "newest"]);
    freeAfterClear(7 * GB);
    await pass();
    expect(chats.map(kept)).toEqual([false, true, true]);
  });

  it("keeps going while the allowance stays under the goal", async () => {
    const { pass, chats, freeAfterClear } = upkeepAt(4 * GB, ["oldest", "middle", "newest"]);
    freeAfterClear(5.5 * GB);
    await pass();
    expect(chats.map(kept)).toEqual([false, false, false]);
  });

  it("never clears a chat twice until it has had a turn since, even after the home restarts", async () => {
    const first = upkeepAt(4 * GB);
    await first.pass();
    fill(join(first.chats[0]!.dir, "app/node_modules/react"));
    const later = NOW + 3 * TIDY_IDLE_MS;
    const steps = rebuildableSteps({ chats: () => first.chats, live: () => [], tracked: untracked, sweepTemp: () => ({ removed: [], freed: 0 }), pruneCaches: () => 0, store: first.store });
    const again = () => budgetUpkeep({ space: () => spaceAt(4 * GB, later), steps, now: () => later }, "tight");
    await again();
    expect(kept(first.chats[0]!)).toBe(true);
    first.chats[0]!.lastActiveAt = NOW + 60_000;
    await again();
    expect(kept(first.chats[0]!)).toBe(false);
  });

  it("prunes the package store at most once a day while tight", async () => {
    const { pass, calls, setNow } = upkeepAt(4 * GB);
    await pass();
    setNow(NOW + STORE_PRUNE_EVERY_MS);
    await pass();
    expect(calls.filter((c) => c === "caches")).toHaveLength(1);
    setNow(NOW + STORE_PRUNE_EVERY_MS + 1);
    await pass();
    expect(calls.filter((c) => c === "caches")).toHaveLength(2);
  });

  it("tries the store prune again on the next pass when an install kept it from running", async () => {
    const store = fileLadderStore(join(mkdtempSync(join(tmpdir(), "ladder-mem-")), "disk-ladder.json"));
    let installing = true;
    let tries = 0;
    const { pass, setNow } = upkeepAt(4 * GB, [], store, { pruneCaches: () => { tries += 1; return installing ? null : 0; } });
    await pass();
    expect(store.load().prunedAt).toBeNull();
    installing = false;
    setNow(NOW + 10 * 60_000);
    await pass();
    expect(tries).toBe(2);
    expect(store.load().prunedAt).toBe(NOW + 10 * 60_000);
  });
});

describe("a day while the home is tight", () => {
  it("never makes a working dog reinstall, prunes the store at most once and clears no chat twice", async () => {
    const root = mkdtempSync(join(tmpdir(), "ladder-"));
    const repo = join(root, "dog", "chat", "app");
    const install = () => fill(join(repo, "node_modules/x"));
    let now = NOW;
    let lastTurn = now;
    let prunes = 0;
    let reinstalls = 0;
    const lines: string[] = [];
    const steps = rebuildableSteps({
      chats: () => [{ dir: join(root, "dog", "chat"), busy: false, closed: false, lastActiveAt: lastTurn }],
      live: () => [],
      tracked: untracked,
      sweepTemp: () => ({ removed: [], freed: 0 }),
      pruneCaches: () => { prunes += 1; return 0; },
    });
    for (let minute = 0; minute <= 24 * 60; minute += 10) {
      now = NOW + minute * 60_000;
      if (minute % 30 === 0) {
        if (!existsSync(join(repo, "node_modules"))) reinstalls += 1;
        install();
        lastTurn = now;
      }
      await budgetUpkeep({ space: () => spaceAt(2.3e9, now), steps, now: () => now, log: (line) => lines.push(line) }, minute % 60 === 0 ? "hourly" : "bytes");
    }
    expect(reinstalls).toBe(1);
    expect(prunes).toBeLessThanOrEqual(1);
    expect(lines).toEqual([]);
  });
});

describe("upkeep when the home is full", () => {
  const MB = 1024 ** 2;
  const HOUR = 60 * 60_000;

  function full(freeBytes: (chats: WorkspaceTask[]) => number, live: (chats: WorkspaceTask[]) => ProcessInfo[] = () => []) {
    const root = mkdtempSync(join(tmpdir(), "ladder-full-"));
    const names = ["busy", "running", "a", "b", "c", "d"];
    const chats = names.map((name, at) => chat(root, name, { lastActiveAt: NOW - HOUR + at * 60_000, busy: name === "busy" }));
    const recent = chat(root, "recent", { lastActiveAt: NOW - 10 * 60_000 });
    const lines: string[] = [];
    let prunes = 0;
    let now = NOW;
    const store = fileLadderStore(join(root, "disk-ladder.json"));
    const steps = rebuildableSteps({
      chats: () => [...chats, recent],
      live: () => live(chats),
      tracked: untracked,
      sweepTemp: () => ({ removed: [], freed: 0 }),
      pruneCaches: () => { prunes += 1; return 5 * MB; },
      store,
    });
    const pass = () => budgetUpkeep({ space: () => spaceAt(freeBytes(chats), now), steps, now: () => now, log: (line) => lines.push(line) }, "full");
    const at = (name: string) => (name === "recent" ? recent : chats[names.indexOf(name)]!);
    return { pass, lines, at, store, prunes: () => prunes, setNow: (next: number) => { now = next; } };
  }
  const cleared = (chat: WorkspaceTask) => !existsSync(join(chat.dir, "app/node_modules"));
  const others = (chats: WorkspaceTask[]): ProcessInfo[] => [{ pid: 40, ppid: 30, argv: "node server.js", cwd: chats[1]!.dir }, { pid: 30, ppid: 21, argv: "claude --output-format stream-json", cwd: chats[2]!.dir }];

  it("clears chats idle half an hour, least recently used first, and stops once the allowance is back above the goal", async () => {
    const run = full((chats) => 300 * MB + chats.filter(cleared).length * 3.2 * GB, others);
    const done = await run.pass();
    expect(done.level).toBe("full");
    expect(["a", "b"].map((name) => cleared(run.at(name)))).toEqual([true, true]);
    expect(["c", "d", "busy", "running", "recent"].map((name) => cleared(run.at(name)))).toEqual([false, false, false, false, false]);
    expect(existsSync(join(run.at("a").dir, "app/page.tsx"))).toBe(true);
    expect(existsSync(join(run.at("a").dir, "app/.git/.cache"))).toBe(true);
    expect(run.store.load().emergencyPrunedAt).toBeNull();
    expect(run.lines).toHaveLength(1);
    expect(run.lines[0]).toMatch(/^laterdog home: upkeep \(full\) at full: freed \d+ MB \(rebuildable output \d+ MB\); work space room$/);
  });

  it("prunes the store only when clearing chats was not enough, at most once an hour, and clears nothing twice", async () => {
    const run = full(() => 300 * MB, others);
    const done = await run.pass();
    expect(["a", "b", "c", "d"].every((name) => cleared(run.at(name)))).toBe(true);
    expect(["busy", "running", "recent"].some((name) => cleared(run.at(name)))).toBe(false);
    expect(run.prunes()).toBe(1);
    expect(run.store.load().emergencyPrunedAt).toBe(NOW);
    expect(done.held).toBe(true);
    fill(join(run.at("a").dir, "app/node_modules/again"));
    const linesBefore = run.lines.length;
    run.setNow(NOW + 10 * 60_000);
    await run.pass();
    expect(cleared(run.at("a"))).toBe(false);
    expect(run.prunes()).toBe(1);
    expect(run.lines).toHaveLength(linesBefore);
    run.setNow(NOW + 10 * 60_000 + FULL_PRUNE_EVERY_MS);
    await run.pass();
    expect(run.prunes()).toBe(2);
  });

  it("while only tight, clears nothing used within the day and prunes once", async () => {
    const run = full(() => 3 * GB);
    const done = await run.pass();
    expect(done.level).toBe("tight");
    expect(["busy", "running", "a", "b", "c", "d", "recent"].some((name) => cleared(run.at(name)))).toBe(false);
    expect(run.prunes()).toBe(1);
    expect(run.store.load().emergencyPrunedAt).toBeNull();
  });
});
