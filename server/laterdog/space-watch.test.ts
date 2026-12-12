import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHomeSpace, IMAGE_BYTES, spaceFrom, type HomeSpace, type SpaceLevel } from "./disk-budget.ts";
import type { SaveStatus } from "./save-status.ts";
import { heldLevel, levelHoldBytes, QUIET_PASS_GAP_MS, SAFETY_PASS_MS, SPACE_SAMPLE_MS, startSpaceWatch, strongestReason, UPKEEP_SETTLE_MS, type SpaceWatch, type UpkeepReason } from "./space-watch.ts";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const TOTAL = 19_228_708_864;
const TRIGGER = 480_717_721;

function home(startFree = 10 * GIB) {
  let free = startFree;
  let copy = 0;
  let slice = 0;
  const passes: Array<{ reason: UpkeepReason; threads: readonly string[] }> = [];
  const levels: Array<[SpaceLevel, SpaceLevel | null]> = [];
  const lines: string[] = [];
  let hold: Promise<void> | null = null;
  let failNext = false;
  const read = (): HomeSpace => spaceFrom({ at: 0, disk: { totalBytes: TOTAL, freeBytes: free }, systemBytes: IMAGE_BYTES, ownBytes: 0, saveSliceBytes: slice, saveCopyBytes: copy, pendingRestoreBytes: 0 });
  const watch: SpaceWatch = startSpaceWatch({
    read,
    upkeep: async (reason, threads) => {
      passes.push({ reason, threads });
      if (failNext) {
        failNext = false;
        throw new Error("disk went away");
      }
      if (hold) await hold;
    },
    onLevel: (space, previous) => { levels.push([space.level, previous]); },
    log: (line) => lines.push(line),
  });
  return {
    watch, passes, levels, lines,
    setFree: (bytes: number) => { free = bytes; },
    use: (bytes: number) => { free -= bytes; },
    saving: (bytes: number) => { copy = bytes; slice = Math.max(slice, bytes); },
    hold: () => {
      let release!: () => void;
      hold = new Promise<void>((resolve) => { release = resolve; });
      return () => { hold = null; release(); };
    },
    failNext: () => { failNext = true; },
  };
}

const settle = () => vi.advanceTimersByTimeAsync(SPACE_SAMPLE_MS + UPKEEP_SETTLE_MS);

beforeEach(() => { vi.useFakeTimers({ now: 0 }); });
afterEach(() => { vi.useRealTimers(); });

describe("the bytes trigger", () => {
  it("asks for a pass once 2.5% of the disk or 512 MiB has been used since the last one, then counts again from zero", async () => {
    const h = home();
    h.use(400 * MIB);
    await settle();
    expect(h.passes).toEqual([]);
    expect(h.watch.consumedBytes()).toBe(400 * MIB);
    h.use(TRIGGER - 400 * MIB);
    await settle();
    expect(h.passes.map((pass) => pass.reason)).toEqual(["bytes"]);
    expect(h.watch.consumedBytes()).toBe(0);
    h.use(100 * MIB);
    await settle();
    expect(h.passes).toHaveLength(1);
    h.watch.stop();
  });

  it("counts from the most free space seen, so space that comes back and goes again is not counted twice", async () => {
    const h = home();
    h.use(300 * MIB);
    await settle();
    h.use(-300 * MIB);
    await settle();
    h.use(300 * MIB);
    await settle();
    expect(h.watch.consumedBytes()).toBe(300 * MIB);
    expect(h.passes).toEqual([]);
    h.watch.stop();
  });

  it("ignores the dip a save's copy explains, and the space it gives back", async () => {
    const h = home(6 * GIB);
    h.saving(900 * MIB);
    h.use(900 * MIB);
    await settle();
    expect(h.watch.consumedBytes()).toBe(0);
    h.saving(0);
    h.use(-900 * MIB);
    await settle();
    expect(h.watch.consumedBytes()).toBe(0);
    expect(h.passes).toEqual([]);
    expect(h.levels).toEqual([["room", null]]);
    h.watch.stop();
  });
});

describe("saves seen through the home's reading", () => {
  it("never counts a save's 600 MB copy every minute as bytes used, nor lets it move the level, even when the copy is gone before the save ends", async () => {
    let free = 5_900_000_000;
    let save: SaveStatus | null = null;
    const reader = createHomeSpace({ dataDir: "/nowhere", disk: () => ({ totalBytes: TOTAL, freeBytes: free }), saveStatus: () => save, systemBytes: () => IMAGE_BYTES, ownBytes: () => 0 });
    const passes: UpkeepReason[] = [];
    const levels: SpaceLevel[] = [];
    const watch = startSpaceWatch({ read: () => reader.read(), upkeep: async (reason) => { passes.push(reason); }, onLevel: (space) => { levels.push(space.level); }, log: () => {} });
    const copy = 600 * MIB;
    const saving = (held: number) => ({ version: 1 as const, state: "saving" as const, final: false, startedAt: Date.now(), updatedAt: Date.now(), heldOnDiskBytes: held, heldInMemoryBytes: 0, copies: [] });
    for (let minute = 0; minute < 10; minute += 1) {
      save = saving(0);
      await vi.advanceTimersByTimeAsync(SPACE_SAMPLE_MS);
      free -= copy;
      save = saving(copy);
      await vi.advanceTimersByTimeAsync(20_000);
      free += copy;
      await vi.advanceTimersByTimeAsync(10_000);
      save = { ...saving(copy), state: "saved" };
      await vi.advanceTimersByTimeAsync(60_000 - 30_000 - SPACE_SAMPLE_MS);
    }
    expect(watch.consumedBytes()).toBe(0);
    expect(passes).toEqual([]);
    expect(levels).toEqual(["room"]);
    free -= copy;
    await vi.advanceTimersByTimeAsync(SPACE_SAMPLE_MS + UPKEEP_SETTLE_MS);
    expect(levels).toEqual(["room", "tight"]);
    expect(passes).toEqual(["tight"]);
    watch.stop();
  });
});

describe("saves that copy the database to disk only some minutes", () => {
  it("keeps the level and asks for no pass while saves alternate between a 600 MB copy on disk, a copy in memory and no copy", async () => {
    let free = 5_500_000_000;
    let save: SaveStatus | null = { version: 1, state: "saved", final: false, startedAt: 0, updatedAt: 0, heldOnDiskBytes: 600 * MIB, heldInMemoryBytes: 0, copies: [] };
    const reader = createHomeSpace({ dataDir: "/nowhere", disk: () => ({ totalBytes: TOTAL, freeBytes: free }), saveStatus: () => save, systemBytes: () => IMAGE_BYTES, ownBytes: () => 0 });
    const passes: UpkeepReason[] = [];
    const levels: SpaceLevel[] = [];
    const watch = startSpaceWatch({ read: () => reader.read(), upkeep: async (reason) => { passes.push(reason); }, onLevel: (space) => { levels.push(space.level); }, log: () => {} });
    await vi.advanceTimersByTimeAsync(SPACE_SAMPLE_MS + UPKEEP_SETTLE_MS);
    expect(levels).toEqual(["tight"]);
    expect(passes).toEqual(["tight"]);
    const status = (state: "saving" | "saved", startedAt: number, onDisk: number, inMemory: number): SaveStatus => ({ version: 1, state, final: false, startedAt, updatedAt: Date.now(), heldOnDiskBytes: onDisk, heldInMemoryBytes: inMemory, copies: [] });
    for (let minute = 0; minute < 12; minute += 1) {
      const startedAt = Date.now();
      const onDisk = minute % 3 === 0 ? 600 * MIB : 0;
      const inMemory = minute % 3 === 1 ? 600 * MIB : 0;
      save = status("saving", startedAt, 0, 0);
      await vi.advanceTimersByTimeAsync(SPACE_SAMPLE_MS);
      save = status("saving", startedAt, onDisk, inMemory);
      free -= onDisk;
      await vi.advanceTimersByTimeAsync(20_000);
      free += onDisk;
      await vi.advanceTimersByTimeAsync(10_000);
      save = status("saved", startedAt, onDisk, inMemory);
      await vi.advanceTimersByTimeAsync(60_000 - 30_000 - SPACE_SAMPLE_MS);
    }
    expect(levels).toEqual(["tight"]);
    expect(passes).toEqual(["tight"]);
    expect(watch.consumedBytes()).toBe(0);
    watch.stop();
  });
});

describe("level crossings", () => {
  it("asks for a pass at once when the home becomes tight or full, and not when it recovers", async () => {
    const h = home();
    h.setFree(3 * GIB);
    await settle();
    h.setFree(GIB);
    await settle();
    h.setFree(3 * GIB);
    await settle();
    h.setFree(10 * GIB);
    await settle();
    expect(h.levels).toEqual([["room", null], ["tight", "room"], ["full", "tight"], ["tight", "full"], ["room", "tight"]]);
    expect(h.passes.map((pass) => pass.reason)).toEqual(["tight", "full"]);
    expect(h.lines.filter((line) => line.startsWith("laterdog home: work space"))).toHaveLength(5);
    h.watch.stop();
  });

  it("holds a level until the home is clear of its mark, so small dips at the mark each minute do not flip it, tell the owner or start passes", async () => {
    const h = home();
    await settle();
    const first = h.watch.last()!;
    const reserve = first.reserve.totalBytes;
    const hold = levelHoldBytes(first);
    const tightAt = first.tightBelowBytes + reserve;
    const fullAt = first.fullAtBytes + reserve;
    for (let minute = 0; minute < 6; minute++) {
      h.setFree(tightAt + (minute % 2 ? MIB : -MIB));
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(h.levels).toEqual([["room", null], ["tight", "room"]]);
    h.setFree(tightAt + hold + MIB);
    await settle();
    expect(h.levels.at(-1)).toEqual(["room", "tight"]);
    for (let minute = 0; minute < 6; minute++) {
      h.setFree(fullAt + (minute % 2 ? MIB : 0));
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(h.levels.slice(3)).toEqual([["full", "room"]]);
    h.setFree(fullAt + hold + MIB);
    await settle();
    expect(h.levels.slice(3)).toEqual([["full", "room"], ["tight", "full"]]);
    expect(h.passes.map((pass) => pass.reason)).toEqual(["tight", "full"]);
    expect(h.lines.filter((line) => line.startsWith("laterdog home: work space"))).toHaveLength(5);
    h.watch.stop();
  });

  it("holds a level by a quarter of the bytes trigger, and by at least 64 MiB on a small disk", () => {
    const at = (total: number, free: number) => spaceFrom({ at: 0, disk: { totalBytes: total, freeBytes: free }, systemBytes: IMAGE_BYTES, ownBytes: 0, saveSliceBytes: 0, saveCopyBytes: 0, pendingRestoreBytes: 0 });
    expect(levelHoldBytes(at(TOTAL, 10 * GIB))).toBe(Math.floor(TRIGGER / 4));
    expect(levelHoldBytes(at(4 * GIB, GIB))).toBe(64 * MIB);
    const tight = at(TOTAL, 3 * GIB);
    expect(heldLevel(tight, null)).toBe("tight");
    expect(heldLevel(tight, "room")).toBe("tight");
    expect(heldLevel(at(TOTAL, 10 * GIB), "full")).toBe("room");
  });

  it("asks for a pass when it starts on a home that is already short", async () => {
    const h = home(GIB);
    await settle();
    expect(h.passes.map((pass) => pass.reason)).toEqual(["full"]);
    h.watch.stop();
  });
});

describe("other triggers", () => {
  it("runs one pass for the turns that ended together, naming their chats", async () => {
    const h = home();
    h.watch.turnEnded("chat-1");
    h.watch.turnEnded("chat-2");
    await settle();
    expect(h.passes).toEqual([{ reason: "turn", threads: ["chat-1", "chat-2"] }]);
    h.watch.stop();
  });

  it("runs a safety pass every hour", async () => {
    const h = home();
    await vi.advanceTimersByTimeAsync(SAFETY_PASS_MS + UPKEEP_SETTLE_MS);
    expect(h.passes.map((pass) => pass.reason)).toEqual(["hourly"]);
    h.watch.stop();
  });

  it("runs a pass for ended turns at most once a minute, while a home turning tight is seen to at once", async () => {
    const h = home();
    h.watch.turnEnded("chat-1");
    await settle();
    expect(h.passes.map((pass) => pass.reason)).toEqual(["turn"]);
    h.watch.turnEnded("chat-2");
    await vi.advanceTimersByTimeAsync(QUIET_PASS_GAP_MS / 2);
    expect(h.passes).toHaveLength(1);
    h.setFree(3 * GIB);
    await settle();
    expect(h.passes.map((pass) => pass.reason)).toEqual(["turn", "tight"]);
    expect(h.passes[1]!.threads).toEqual(["chat-2"]);
    h.watch.turnEnded("chat-3");
    await vi.advanceTimersByTimeAsync(QUIET_PASS_GAP_MS - 3 * UPKEEP_SETTLE_MS);
    expect(h.passes).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(3 * UPKEEP_SETTLE_MS);
    expect(h.passes.map((pass) => pass.reason)).toEqual(["turn", "tight", "turn"]);
    h.watch.stop();
  });

  it("answers a request once the pass that covers it has run", async () => {
    const h = home();
    const release = h.hold();
    let answered = false;
    const asked = h.watch.request("asked").then(() => { answered = true; });
    await settle();
    expect(h.passes).toHaveLength(1);
    expect(answered).toBe(false);
    release();
    await asked;
    expect(answered).toBe(true);
    h.watch.stop();
  });

  it("names the strongest reason when several wait together, the owner's own request above all", () => {
    expect(strongestReason(["hourly", "turn", "bytes"])).toBe("bytes");
    expect(strongestReason(["turn", "tight", "full"])).toBe("full");
    expect(strongestReason(["bytes", "asked", "tight"])).toBe("asked");
    expect(strongestReason([])).toBeNull();
  });
});

describe("one pass at a time", () => {
  it("runs what was asked during a pass once, after it, with the strongest reason", async () => {
    const h = home();
    const release = h.hold();
    h.watch.request("hourly");
    await settle();
    expect(h.passes).toHaveLength(1);
    h.watch.turnEnded("chat-1");
    h.watch.request("asked");
    h.setFree(3 * GIB);
    await settle();
    expect(h.passes).toHaveLength(1);
    release();
    await h.watch.idle();
    expect(h.passes.map((pass) => pass.reason)).toEqual(["hourly", "asked"]);
    expect(h.passes[1]!.threads).toEqual(["chat-1"]);
    h.watch.stop();
  });

  it("logs a pass that fails and still runs the next one", async () => {
    const h = home();
    h.failNext();
    h.watch.request("asked");
    await settle();
    h.watch.request("asked");
    await settle();
    expect(h.passes).toHaveLength(2);
    expect(h.lines.some((line) => line.includes("upkeep pass failed: disk went away"))).toBe(true);
    h.watch.stop();
  });

  it("stops sampling and asking once stopped", async () => {
    const h = home();
    h.watch.stop();
    h.setFree(GIB);
    h.watch.request("asked");
    await vi.advanceTimersByTimeAsync(SAFETY_PASS_MS * 2);
    expect(h.passes).toEqual([]);
  });
});
