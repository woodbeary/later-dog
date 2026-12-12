import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { UpkeepRun } from "./budget-upkeep.ts";
import { chatTempDir, chatTempRoot, usedBy } from "./chat-temp.ts";
import { IMAGE_BYTES, spaceFrom, type HomeSpace } from "./disk-budget.ts";
import { FLOOR_SENTENCE } from "./disk-floor.ts";
import { emptyTempAfterTurn, startHomeUpkeep } from "./home-upkeep.ts";

function root() {
  return chatTempRoot(mkdtempSync(join(tmpdir(), "upkeep-")));
}

function counting() {
  let reads = 0;
  const sweep = () => {
    reads += 1;
    return { atWork: () => false, engineAlive: () => true, inUse: usedBy([], []) };
  };
  return { sweep, reads: () => reads };
}

describe("emptying a chat's temp folder when its turn ends", () => {
  it("reads no processes when the folder is empty or missing", () => {
    const temp = root();
    mkdirSync(chatTempDir(temp, "chat-a"), { recursive: true });
    const { sweep, reads } = counting();
    const lines: string[] = [];
    emptyTempAfterTurn(temp, "chat-a", sweep, (line) => lines.push(line));
    emptyTempAfterTurn(temp, "chat-missing", sweep, (line) => lines.push(line));
    expect(reads()).toBe(0);
    expect(lines).toEqual([]);
    expect(existsSync(chatTempDir(temp, "chat-a"))).toBe(true);
  });

  it("reads them once and clears what nothing uses when the folder has entries", () => {
    const temp = root();
    const dir = chatTempDir(temp, "chat-a");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "scratch.txt"), "x");
    const { sweep, reads } = counting();
    const lines: string[] = [];
    emptyTempAfterTurn(temp, "chat-a", sweep, (line) => lines.push(line));
    expect(reads()).toBe(1);
    expect(existsSync(join(dir, "scratch.txt"))).toBe(false);
    expect(lines).toHaveLength(1);
  });
});

describe("the home's upkeep once started", () => {
  const GB = 1024 ** 3;
  const HOUR = 60 * 60_000;

  function started() {
    const base = mkdtempSync(join(tmpdir(), "home-upkeep-"));
    const dataDir = join(base, "data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "disk-ladder.json"), JSON.stringify({ cleared: {}, prunedAt: Date.now(), emergencyPrunedAt: Date.now() }));
    let free = 10 * GB;
    let listener: (event: { type: string; threadId: string }) => void = () => {};
    const runs: UpkeepRun[] = [];
    const lines: string[] = [];
    let probed = 0;
    let measured = 0;
    let clock = 1_000 * HOUR;
    const upkeep = startHomeUpkeep({
      subscribe: (next) => { listener = next; },
      atWork: () => false,
      chats: () => [],
      dataDir,
      home: join(base, "home"),
      workspacesDir: join(base, "work"),
      storeChanges: () => {},
      tempRoot: chatTempRoot(base),
      repoCacheRoot: join(base, "repos"),
      log: (line) => lines.push(line),
      space: (): HomeSpace => spaceFrom({ at: clock, disk: { totalBytes: 19.2 * GB, freeBytes: free }, systemBytes: IMAGE_BYTES, ownBytes: 0, saveSliceBytes: 0, saveCopyBytes: 0, pendingRestoreBytes: 0 }),
      steps: () => [{ name: "probe", area: "other", kind: "move", run: () => { probed += 1; return 0; } }],
      measureAreas: () => { measured += 1; },
      onUpkeep: (run) => runs.push(run),
      watch: { settleMs: 1, sampleMs: HOUR, safetyMs: 10 * HOUR, quietGapMs: 0, now: () => clock },
    });
    return {
      upkeep, runs, lines,
      turnEnded: (threadId: string) => listener({ type: "turn.completed", threadId }),
      setFree: (bytes: number) => { free = bytes; },
      probed: () => probed,
      measured: () => measured,
      later: (ms: number) => { clock += ms; },
    };
  }

  it("looks at the home after a chat's turn ends, and leaves a home with room alone", async () => {
    const home = started();
    home.turnEnded("chat-ended-turn-1");
    await home.upkeep.watch.idle();
    expect(home.runs.map((run) => [run.reason, run.evicted])).toEqual([["turn", false]]);
    expect(home.probed()).toBe(0);
    expect(home.measured()).toBe(0);
    home.upkeep.stop();
  });

  it("cleans when asked, once at a time, and measures the areas at most every half hour", async () => {
    const home = started();
    const first = await home.upkeep.clean();
    expect(first).toMatchObject({ reason: "asked", evicted: true, level: "room" });
    expect(first!.steps.map((step) => step.name)).toContain("probe");
    expect(home.probed()).toBe(1);
    expect(home.measured()).toBe(1);
    await home.upkeep.clean();
    expect(home.probed()).toBe(2);
    expect(home.measured()).toBe(1);
    home.later(HOUR / 2);
    await home.upkeep.clean();
    expect(home.measured()).toBe(2);
    expect(home.upkeep.lastRun()).toBe(home.runs.at(-1));
    home.upkeep.stop();
  });

  it("works at once when the home turns full, and says it is held full only while a pass that ran every step left it so", async () => {
    const home = started();
    expect(home.upkeep.warning()).toBeNull();
    home.setFree(GB);
    home.upkeep.watch.sample();
    await home.upkeep.watch.idle();
    expect(home.runs.map((run) => [run.reason, run.evicted, run.held])).toEqual([["full", true, true]]);
    expect(home.upkeep.warning()).toBe(FLOOR_SENTENCE);
    home.setFree(10 * GB);
    home.upkeep.watch.sample();
    expect(home.upkeep.warning()).toBeNull();
    expect(home.lines.filter((line) => line.startsWith("laterdog home: work space"))).toHaveLength(3);
    home.upkeep.stop();
  });
});
