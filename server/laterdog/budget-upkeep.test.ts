import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { budgetUpkeep, REBUILDABLE_IDLE_MS, SLOW_STEP_EVERY_MS, spaced, UPKEEP_GUARD_MS, upkeepOrder, type UpkeepPlan, type UpkeepStep } from "./budget-upkeep.ts";
import { DELETED_FOLDER_KEEP_MS, removeDeletedChatFolders, setAsideChatFolders } from "./deleted-chat-folders.ts";
import { IMAGE_BYTES, spaceFrom, type BudgetArea, type HomeSpace } from "./disk-budget.ts";
import { rebuildableSteps } from "./disk-ladder.ts";
import type { WorkspaceTask } from "./janitor.ts";
import type { UpkeepReason } from "./space-watch.ts";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const TOTAL = 19_228_708_864;
const NOW = 1_000_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function home(startFree: number) {
  let free = startFree;
  const space = (): HomeSpace => spaceFrom({ at: NOW, disk: { totalBytes: TOTAL, freeBytes: free }, systemBytes: IMAGE_BYTES, ownBytes: 0, saveSliceBytes: 0, saveCopyBytes: 0, pendingRestoreBytes: 0 });
  return { space, free: () => free, setFree: (bytes: number) => { free = bytes; } };
}

function step(name: string, area: BudgetArea, kind: "delete" | "move", ran: string[], run: (plan: UpkeepPlan) => number = () => 0): UpkeepStep {
  return { name, area, kind, run: (plan) => { ran.push(name); return run(plan); } };
}

const ROOM = 10 * GIB;
const TIGHT = 3 * GIB;
const FULL = GIB;

describe("when upkeep evicts", () => {
  it("leaves a home with room alone on the hourly pass and after a turn, but runs every step when asked", async () => {
    const h = home(ROOM);
    const ran: string[] = [];
    const steps = [step("temp", "other", "delete", ran), step("logs", "engine-sessions", "move", ran)];
    for (const reason of ["hourly", "turn"] as UpkeepReason[]) expect((await budgetUpkeep({ space: h.space, steps, now: () => NOW }, reason)).evicted).toBe(false);
    expect(ran).toEqual([]);
    const asked = await budgetUpkeep({ space: h.space, steps, now: () => NOW }, "asked");
    expect(asked.evicted).toBe(true);
    expect(ran).toEqual(["temp", "logs"]);
  });

  it("evicts on the bytes trigger while the allowance is under the goal, even before the home is tight", async () => {
    const goalFree = (space: HomeSpace) => space.goalBytes + space.reserve.totalBytes;
    const h = home(ROOM);
    const nearly = goalFree(h.space()) - MIB;
    h.setFree(nearly);
    expect(h.space().level).toBe("room");
    const ran: string[] = [];
    const steps = [step("temp", "other", "delete", ran, () => { h.setFree(nearly + 2 * MIB); return 2 * MIB; })];
    const run = await budgetUpkeep({ space: h.space, steps, now: () => NOW }, "bytes");
    expect(run.evicted).toBe(true);
    expect(ran).toEqual(["temp"]);
    expect((await budgetUpkeep({ space: h.space, steps, now: () => NOW }, "bytes")).evicted).toBe(false);
  });

  it("does nothing without a reading of the disk", async () => {
    const ran: string[] = [];
    const run = await budgetUpkeep({ space: () => null, steps: [step("temp", "other", "delete", ran)] }, "full");
    expect(run).toMatchObject({ evicted: false, level: null, freedBytes: 0 });
    expect(ran).toEqual([]);
  });
});

describe("the order of upkeep", () => {
  it("deletes what can be rebuilt before moving anything to storage, the area furthest over its budget first", async () => {
    const h = home(TIGHT);
    const ran: string[] = [];
    const steps = [
      step("logs", "engine-sessions", "move", ran),
      step("temp", "other", "delete", ran),
      step("folders", "dog-folders", "move", ran),
      step("caches", "packages-caches", "delete", ran),
      step("deleted", "deleted-chats", "delete", ran),
    ];
    const areaBytes = () => ({ "packages-caches": 6 * GIB, other: 2 * GIB, "dog-folders": 9 * GIB, "engine-sessions": 2 * GIB });
    await budgetUpkeep({ space: h.space, steps, areaBytes, now: () => NOW }, "tight");
    expect(ran).toEqual(["caches", "temp", "deleted", "folders", "logs"]);
  });

  it("keeps the listed order within each kind when it knows no area sizes", () => {
    const ran: string[] = [];
    const steps = [step("logs", "engine-sessions", "move", ran), step("temp", "other", "delete", ran), step("caches", "packages-caches", "delete", ran)];
    expect(upkeepOrder(steps, 16 * GIB, null).map((one) => one.name)).toEqual(["temp", "caches", "logs"]);
  });

  it("stops as soon as the allowance is back above the goal", async () => {
    const h = home(TIGHT);
    const ran: string[] = [];
    const steps = [
      step("temp", "other", "delete", ran, () => { h.setFree(ROOM); return 7 * GIB; }),
      step("caches", "packages-caches", "delete", ran),
    ];
    const run = await budgetUpkeep({ space: h.space, steps, now: () => NOW }, "tight");
    expect(ran).toEqual(["temp"]);
    expect(run).toMatchObject({ level: "tight", levelAfter: "room", freedBytes: 7 * GIB, held: false });
  });

  it("keeps going after a step that fails, and names the failure in its one line", async () => {
    const h = home(TIGHT);
    const ran: string[] = [];
    const lines: string[] = [];
    const steps = [
      step("temp", "other", "delete", ran, () => { throw new Error("permission denied"); }),
      step("caches", "packages-caches", "delete", ran, () => 3 * MIB),
      { name: "logs", area: "engine-sessions" as const, kind: "move" as const, run: async () => { ran.push("logs"); throw new Error("storage unreachable"); } },
      step("folders", "dog-folders", "move", ran, () => 5 * MIB),
    ];
    const run = await budgetUpkeep({ space: h.space, steps, now: () => NOW, log: (line) => lines.push(line) }, "tight");
    expect(ran).toEqual(["temp", "caches", "logs", "folders"]);
    expect(run.steps.map((one) => [one.name, one.freedBytes, one.error ?? null])).toEqual([
      ["temp", 0, "permission denied"], ["caches", 3 * MIB, null], ["logs", 0, "storage unreachable"], ["folders", 5 * MIB, null],
    ]);
    expect(run.freedBytes).toBe(8 * MIB);
    expect(lines).toEqual(["laterdog home: upkeep (tight) at tight: freed 8 MB (caches 3 MB, folders 5 MB); work space tight; 2 step(s) failed, first temp: permission denied"]);
  });

  it("says the home is held full only after a pass that ran every step and left it full", async () => {
    const stuck = home(FULL);
    const ran: string[] = [];
    expect((await budgetUpkeep({ space: stuck.space, steps: [step("temp", "other", "delete", ran)], now: () => NOW }, "full")).held).toBe(true);
    const freed = home(FULL);
    expect((await budgetUpkeep({ space: freed.space, steps: [step("temp", "other", "delete", ran, () => { freed.setFree(TIGHT); return 0; })], now: () => NOW }, "full")).held).toBe(false);
  });
});

describe("slow steps", () => {
  it("run at most every ten minutes while the home is tight, but on every pass when it is full or when asked", async () => {
    let now = NOW;
    let free = TIGHT;
    const space = () => spaceFrom({ at: now, disk: { totalBytes: TOTAL, freeBytes: free }, systemBytes: IMAGE_BYTES, ownBytes: 0, saveSliceBytes: 0, saveCopyBytes: 0, pendingRestoreBytes: 0 });
    const ran: string[] = [];
    const janitor = spaced(step("janitor", "other", "delete", ran));
    const pass = (reason: UpkeepReason) => budgetUpkeep({ space, steps: [janitor], now: () => now }, reason);
    await pass("tight");
    now += SLOW_STEP_EVERY_MS - MINUTE;
    await pass("turn");
    expect(ran).toEqual(["janitor"]);
    await pass("asked");
    expect(ran).toEqual(["janitor", "janitor"]);
    free = FULL;
    now += MINUTE;
    await pass("full");
    await pass("turn");
    expect(ran).toHaveLength(4);
    free = TIGHT;
    now += SLOW_STEP_EVERY_MS - 1;
    await pass("turn");
    expect(ran).toHaveLength(4);
    now += 1;
    await pass("turn");
    expect(ran).toHaveLength(5);
    expect(SLOW_STEP_EVERY_MS).toBe(10 * MINUTE);
  });
});

describe("the guards every pass keeps", () => {
  async function planAt(free: number): Promise<UpkeepPlan> {
    let seen: UpkeepPlan | null = null;
    await budgetUpkeep({ space: home(free).space, steps: [{ name: "look", area: "other", kind: "delete", run: (plan) => { seen = plan; return 0; } }], now: () => NOW }, "bytes");
    return seen!;
  }

  it("never touches anything used in the last half hour, and waits a day for rebuildable output and a week for deleted chats until the home is full", async () => {
    const tight = await planAt(TIGHT);
    expect(tight).toMatchObject({ level: "tight", guardMs: UPKEEP_GUARD_MS, rebuildableIdleMs: REBUILDABLE_IDLE_MS, deletedKeepMs: DELETED_FOLDER_KEEP_MS });
    const full = await planAt(FULL);
    expect(full).toMatchObject({ level: "full", guardMs: UPKEEP_GUARD_MS, rebuildableIdleMs: UPKEEP_GUARD_MS, deletedKeepMs: 0 });
    expect(UPKEEP_GUARD_MS).toBe(30 * MINUTE);
    expect(REBUILDABLE_IDLE_MS).toBe(24 * HOUR);
    expect(DELETED_FOLDER_KEEP_MS).toBe(7 * 24 * HOUR);
  });

  function chats() {
    const root = mkdtempSync(join(tmpdir(), "upkeep-guards-"));
    const make = (name: string, over: Partial<WorkspaceTask>): WorkspaceTask => {
      const dir = join(root, "dog", name);
      mkdirSync(join(dir, "app/node_modules/x"), { recursive: true });
      writeFileSync(join(dir, "app/node_modules/x/blob"), Buffer.alloc(32 * 1024, 1));
      writeFileSync(join(dir, "app/index.ts"), "export {}");
      return { dir, busy: false, closed: false, lastActiveAt: NOW - HOUR, ...over };
    };
    return [
      make("busy", { busy: true, lastActiveAt: NOW - 30 * 24 * HOUR }),
      make("recent", { lastActiveAt: NOW - 10 * MINUTE }),
      make("hour", { lastActiveAt: NOW - 2 * HOUR }),
      make("day", { lastActiveAt: NOW - 25 * HOUR }),
    ];
  }
  const cleared = (chat: WorkspaceTask) => !existsSync(join(chat.dir, "app/node_modules"));

  it("removes a deleted chat's folder only after its week, unless the home is full", async () => {
    for (const [free, expected] of [[TIGHT, ["three-days"]], [FULL, []]] as const) {
      const root = mkdtempSync(join(tmpdir(), "upkeep-deleted-"));
      const workspaces = join(root, "work");
      const aside = join(root, "aside");
      for (const [chat, daysAgo] of [["three-days", 3], ["eight-days", 8]] as const) {
        mkdirSync(join(workspaces, "dog", chat), { recursive: true });
        writeFileSync(join(workspaces, "dog", chat, "notes.md"), chat);
        setAsideChatFolders(chat, workspaces, aside, NOW - daysAgo * 24 * HOUR);
      }
      const steps = rebuildableSteps({ chats: () => [], live: () => [], sweepTemp: () => ({ removed: [], freed: 0 }), pruneCaches: () => 0, dropDeleted: (keepMs, at) => removeDeletedChatFolders(aside, at, keepMs).freed });
      await budgetUpkeep({ space: home(free).space, steps, now: () => NOW }, "bytes");
      const left = existsSync(join(aside, "dog")) ? readdirSync(join(aside, "dog")).map((name) => name.replace(/-\d+$/, "")) : [];
      expect(left).toEqual(expected);
    }
  });

  it("never clears a busy chat or one used in the last half hour, even when full, and clears a chat idle two hours only when full", async () => {
    for (const [free, expected] of [[TIGHT, [false, false, false, true]], [FULL, [false, false, true, true]]] as const) {
      const all = chats();
      const steps = rebuildableSteps({ chats: () => all, live: () => [], tracked: () => false, sweepTemp: () => ({ removed: [], freed: 0 }), pruneCaches: () => 0 });
      await budgetUpkeep({ space: home(free).space, steps, now: () => NOW }, "bytes");
      expect(all.map(cleared)).toEqual(expected);
      expect(all.every((chat) => existsSync(join(chat.dir, "app/index.ts")))).toBe(true);
    }
  });
});
