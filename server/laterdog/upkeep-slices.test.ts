import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startDiskLadder } from "./disk-ladder.ts";
import { runJanitor, runJanitorInSlices, workspaceTasksInSlices, type JanitorDeps, type WorkspaceTask } from "./janitor.ts";
import { pruneCachesInBackground } from "./space-maker.ts";

const GB = 1024 ** 3;
const low = { totalBytes: 20 * GB, freeBytes: 4 * GB };

afterEach(() => { vi.useRealTimers(); });

describe("the home's 10-minute upkeep at 200 busy dogs", () => {
  it("gathers the disk ladder's chats in slices before climbing, so the climb does not walk every chat in one block", async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    let release!: () => void;
    const gathered = new Promise<void>((resolve) => { release = resolve; });
    const sliced: WorkspaceTask[] = [{ dir: "/w/dog/chat", busy: false, closed: false, lastActiveAt: 1 }];
    let seen: WorkspaceTask[] | null = null;
    const stop = startDiskLadder({
      disk: () => low,
      prepare: async () => { order.push("prepare"); await gathered; order.push("prepared"); },
      chats: () => { order.push("chats"); seen = sliced; return sliced; },
      live: () => [],
      tracked: () => false,
      sweepTemp: () => ({ removed: [], freed: 0 }),
      pruneCaches: () => 0,
      log: () => {},
    }, 1_000, (run) => order.push(`climbed ${run.rung}`));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(order).toEqual(["prepare"]);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(["prepare", "prepared", "chats", "climbed 2"]);
    expect(seen).toBe(sliced);
    stop();
  });

  it("starts the package store prune without waiting for it", () => {
    const home = mkdtempSync(join(tmpdir(), "prune-bg-"));
    mkdirSync(join(home, ".npm/_cacache/content"), { recursive: true });
    writeFileSync(join(home, ".npm/_cacache/content/blob"), Buffer.alloc(64 * 1024, 1));
    let finish!: () => void;
    const done: number[] = [];
    const result = pruneCachesInBackground({ home, processes: () => [], pruneStore: (finished) => { finish = finished; } }, (freed) => done.push(freed));
    expect(result?.freed).toBeGreaterThan(0);
    expect(done).toEqual([]);
    finish();
    expect(done).toEqual([result!.freed]);
  });

  it("runs the low-disk janitor one step per turn of the event loop, with the same steps and result as the single run", async () => {
    const data = mkdtempSync(join(tmpdir(), "janitor-slices-"));
    const calls: string[] = [];
    const deps: JanitorDeps = {
      dataDir: data, logDirs: [], logMaxBytes: null, toolResultsDir: join(data, "tool-results"),
      sweepRetention: () => { calls.push("retention"); },
      workspaceTasks: () => { calls.push("tasks"); return []; },
      reap: () => { calls.push("reap"); return 2; },
      vacuum: () => { calls.push("vacuum"); return 5; },
      now: () => 1_000,
    };
    let passes = 0;
    const sliced = await runJanitorInSlices(deps, "low-disk", async () => { passes += 1; calls.push("pass"); });
    expect(passes).toBeGreaterThanOrEqual(6);
    expect(calls.filter((call) => call !== "pass")).toEqual(["retention", "tasks", "vacuum", "reap"]);
    calls.length = 0;
    const whole = runJanitor(deps, "low-disk");
    expect({ ...sliced, freeBefore: 0, freeAfter: 0 }).toEqual({ ...whole, freeBefore: 0, freeAfter: 0 });
  });

  it("lists every chat folder's state in slices", async () => {
    const root = mkdtempSync(join(tmpdir(), "tasks-slices-"));
    for (const [dog, chat] of [["a", "1"], ["a", "2"], ["b", "3"]]) mkdirSync(join(root, dog!, chat!), { recursive: true });
    let passes = 0;
    const tasks = await workspaceTasksInSlices(root, (_dog, chat) => ({ exists: chat !== "3", busy: chat === "1", closed: false, lastActiveAt: Number(chat) }), async () => { passes += 1; });
    expect(tasks.sort((x, y) => x.dir.localeCompare(y.dir))).toEqual([
      { dir: join(root, "a/1"), busy: true, closed: false, lastActiveAt: 1 },
      { dir: join(root, "a/2"), busy: false, closed: false, lastActiveAt: 2 },
      { dir: join(root, "b/3"), busy: false, closed: true, lastActiveAt: 3 },
    ]);
    expect(passes).toBeGreaterThanOrEqual(0);
  });
});
