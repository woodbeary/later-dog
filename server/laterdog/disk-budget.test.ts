import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  areaBudgets, areaUse, budgetAreaOf, chatQuota, createHomeSpace, fullMarkBytes, homeSpace, IMAGE_BYTES, ownFilesBytes, reserveFor,
  RESERVE_MAX_BYTES, roomToBringBack, SAVE_DIP_WINDOW_MS, SAVE_SLICE_HOLD_MS, spaceFrom, spaceLevel, systemBytesOf, tightMarkBytes, triggerBytes, upkeepNeedBytes, useHomeSpace, wholeVacuumAllowed,
  type SpaceInputs,
} from "./disk-budget.ts";
import { HOME_SERVER_LOG_DIR } from "./home-server-log.ts";
import type { SaveStatus } from "./save-status.ts";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const OWN = 50 * MIB;

const inputs = (totalBytes: number, freeBytes: number, over: Partial<SpaceInputs> = {}): SpaceInputs => ({
  at: 0, disk: { totalBytes, freeBytes }, systemBytes: IMAGE_BYTES, ownBytes: OWN, saveSliceBytes: 0, saveCopyBytes: 0, pendingRestoreBytes: 0, ...over,
});

const status = (over: Partial<SaveStatus>): SaveStatus => ({ version: 1, state: "saving", final: false, startedAt: 0, updatedAt: 0, heldOnDiskBytes: 0, heldInMemoryBytes: 0, copies: [], ...over });

afterEach(() => { useHomeSpace(null); });

describe("the work allowance on an 8 GB home", () => {
  const space = spaceFrom(inputs(8_000_000_000, 4 * GIB));

  it("takes the image, the reserve and later.dog's own files off the disk before anything else", () => {
    expect(space.reserve).toMatchObject({ integrityBytes: 256 * MIB, engineBytes: 256 * MIB, restoreBytes: 512 * MIB, saveBytes: 0, totalBytes: 1_073_741_824 });
    expect(space.workBytes).toBe(5_573_829_376);
    expect(space.allowanceLeft).toBe(4 * GIB - 1_073_741_824);
  });

  it("sets the tight and full marks, the upkeep goal, the trigger and the chat quota from the allowance", () => {
    expect(space.tightBelowBytes).toBe(1_393_457_344);
    expect(space.fullAtBytes).toBe(64 * MIB);
    expect(space.triggerBytes).toBe(200_000_000);
    expect(space.goalBytes).toBe(1_593_457_344);
    expect(space.quotaBytes).toBe(696_728_672);
    expect(space.level).toBe("room");
  });

  it("holds the last save's copy as a slice of the reserve, capped at a gigabyte", () => {
    const saved = spaceFrom(inputs(8_000_000_000, 4 * GIB, { saveSliceBytes: 400_000_000 }));
    expect(saved.reserve.totalBytes).toBe(1_473_741_824);
    expect(saved.workBytes).toBe(5_173_829_376);
    expect(saved.tightBelowBytes).toBe(1_293_457_344);
    expect(saved.quotaBytes).toBe(646_728_672);
    expect(reserveFor(5 * GIB).saveBytes).toBe(GIB);
    expect(reserveFor(5 * GIB).totalBytes).toBe(RESERVE_MAX_BYTES);
  });

  it("splits the allowance into area budgets that together stay under it", () => {
    const budgets = Object.fromEntries(areaBudgets(space.workBytes).map((budget) => [budget.area, budget.budgetBytes]));
    expect(budgets).toEqual({
      "engine-sessions": 1_114_765_875, "dog-folders": 1_449_195_637, "packages-caches": 445_906_350, programs: 501_644_643,
      attachments: 390_168_056, "conversation-logs": 222_953_175, checkpoints: 222_953_175, "tool-results": 111_476_587,
      "deleted-chats": 111_476_587, browser: 111_476_587, other: 334_429_762,
    });
    expect(Object.values(budgets).reduce((sum, bytes) => sum + bytes, 0)).toBeLessThanOrEqual(space.workBytes);
  });
});

describe("the work allowance on a 20 GB home", () => {
  const space = spaceFrom(inputs(19_228_708_864, 6 * GIB));

  it("leaves most of the disk to the dogs and keeps the same reserve", () => {
    expect(space.workBytes).toBe(16_802_538_240);
    expect(space.tightBelowBytes).toBe(4_200_634_560);
    expect(space.fullAtBytes).toBe(168_025_382);
    expect(space.triggerBytes).toBe(480_717_721);
    expect(space.goalBytes).toBe(4_681_352_281);
    expect(space.quotaBytes).toBe(2_100_317_280);
    expect(space.level).toBe("room");
  });

  it("caps the files shared in chats and keeps every budget under the allowance", () => {
    const budgets = areaBudgets(space.workBytes);
    expect(budgets.find((budget) => budget.area === "attachments")!.budgetBytes).toBe(1_176_177_676);
    expect(budgets.find((budget) => budget.area === "engine-sessions")!.budgetBytes).toBe(3_360_507_648);
    expect(budgets.reduce((sum, budget) => sum + budget.budgetBytes, 0)).toBe(15_122_284_410);
    expect(areaBudgets(64 * GIB).find((budget) => budget.area === "attachments")!.budgetBytes).toBe(2 * GIB);
  });

  it("asks upkeep for what lies between the allowance left and the goal", () => {
    const tight = spaceFrom(inputs(19_228_708_864, 3 * GIB));
    expect(tight.level).toBe("tight");
    expect(upkeepNeedBytes(tight)).toBe(4_681_352_281 - (3 * GIB - 1_073_741_824));
    expect(upkeepNeedBytes(space)).toBe(0);
  });
});

describe("the three levels", () => {
  const work = 16_802_538_240;

  it("is room from the tight mark up, tight below it, and full at one percent of the allowance or 64 MiB", () => {
    expect(spaceLevel(tightMarkBytes(work), work)).toBe("room");
    expect(spaceLevel(tightMarkBytes(work) - 1, work)).toBe("tight");
    expect(spaceLevel(fullMarkBytes(work) + 1, work)).toBe("tight");
    expect(spaceLevel(fullMarkBytes(work), work)).toBe("full");
    expect(spaceLevel(-GIB, work)).toBe("full");
    expect(fullMarkBytes(GIB)).toBe(64 * MIB);
    expect(fullMarkBytes(work)).toBe(168_025_382);
  });

  it("triggers upkeep after 2.5% of the disk or 512 MiB, whichever is less", () => {
    expect(triggerBytes(8_000_000_000)).toBe(200_000_000);
    expect(triggerBytes(19_228_708_864)).toBe(480_717_721);
    expect(triggerBytes(100 * GIB)).toBe(512 * MIB);
  });

  it("gives each chat an eighth of the allowance, never under 512 MiB or over 4 GiB", () => {
    expect(chatQuota(GIB)).toBe(512 * MIB);
    expect(chatQuota(work)).toBe(2_100_317_280);
    expect(chatQuota(64 * GIB)).toBe(4 * GIB);
  });

  it("does not move while a save's copy swings free space, once the last save's size is known", () => {
    const copy = 900 * MIB;
    const calm = spaceFrom(inputs(19_228_708_864, 6 * GIB, { saveSliceBytes: copy }));
    const saving = spaceFrom(inputs(19_228_708_864, 6 * GIB - copy, { saveSliceBytes: copy, saveCopyBytes: copy }));
    expect(saving.allowanceLeft).toBe(calm.allowanceLeft);
    expect(saving.level).toBe(calm.level);
    const bigger = spaceFrom(inputs(19_228_708_864, 6 * GIB - 2 * copy, { saveSliceBytes: copy, saveCopyBytes: 2 * copy }));
    expect(bigger.allowanceLeft).toBe(calm.allowanceLeft - copy);
  });

  it("counts bytes a restore is about to bring back as already used", () => {
    const space = spaceFrom(inputs(19_228_708_864, 6 * GIB, { pendingRestoreBytes: 300 * MIB }));
    expect(space.allowanceLeft).toBe(6 * GIB - 1_073_741_824 - 300 * MIB);
  });

  it("lets the database be compacted as a whole only once the home is tight, never on a reading it does not have", () => {
    expect(wholeVacuumAllowed(spaceFrom(inputs(19_228_708_864, 6 * GIB)))).toBe(false);
    expect(wholeVacuumAllowed(spaceFrom(inputs(19_228_708_864, 3 * GIB)))).toBe(true);
    expect(wholeVacuumAllowed(spaceFrom(inputs(19_228_708_864, GIB)))).toBe(true);
    expect(wholeVacuumAllowed(null)).toBe(false);
  });

  it("brings files back while the restore slice covers them, and always when it cannot read the disk", () => {
    const full = spaceFrom(inputs(19_228_708_864, GIB + 100 * MIB));
    expect(full.level).toBe("full");
    expect(roomToBringBack(full, 600 * MIB)).toBe(true);
    expect(roomToBringBack(full, 700 * MIB)).toBe(false);
    expect(roomToBringBack(null, 100 * GIB)).toBe(true);
  });
});

describe("the areas a breakdown names", () => {
  it("maps each breakdown area to a budget area and leaves later.dog's database out", () => {
    expect(budgetAreaOf("workspaces")).toBe("dog-folders");
    expect(budgetAreaOf("packages")).toBe("packages-caches");
    expect(budgetAreaOf("caches")).toBe("packages-caches");
    expect(budgetAreaOf("database")).toBeNull();
    expect(budgetAreaOf("downloads")).toBe("other");
  });

  it("adds up top-level entries only", () => {
    expect(areaUse([
      { area: "workspaces", bytes: 10 },
      { area: "workspaces-generated", bytes: 4, within: "workspaces" },
      { area: "packages", bytes: 3 },
      { area: "caches", bytes: 2 },
      { area: "database", bytes: 100 },
      { area: "downloads", bytes: 1 },
    ])).toEqual({ "dog-folders": 10, "packages-caches": 5, other: 1 });
  });
});

describe("reading the home's space", () => {
  function reader(over: { free?: () => number; save?: () => SaveStatus | null; now?: () => number; own?: () => number; disk?: () => { totalBytes: number; freeBytes: number } | null } = {}) {
    let systemReads = 0;
    let ownReads = 0;
    const space = createHomeSpace({
      dataDir: "/nowhere",
      disk: over.disk ?? (() => ({ totalBytes: 19_228_708_864, freeBytes: (over.free ?? (() => 6 * GIB))() })),
      saveStatus: over.save ?? (() => null),
      systemBytes: () => { systemReads += 1; return IMAGE_BYTES; },
      ownBytes: () => { ownReads += 1; return (over.own ?? (() => OWN))(); },
      now: over.now ?? (() => 0),
      ownEveryMs: 60_000,
    });
    return { space, systemReads: () => systemReads, ownReads: () => ownReads };
  }

  it("measures the image once and later.dog's own files at most once a minute", () => {
    let now = 0;
    const { space, systemReads, ownReads } = reader({ now: () => now });
    space.read();
    now = 30_000;
    space.read();
    expect(systemReads()).toBe(1);
    expect(ownReads()).toBe(1);
    now = 60_000;
    space.read();
    expect(ownReads()).toBe(2);
  });

  it("credits a save's copy only for the dip it explains, and keeps the last save's size as the save slice", () => {
    let save: SaveStatus | null = status({ state: "saving", heldOnDiskBytes: 0 });
    let now = 1_000;
    let free = 6 * GIB;
    const { space } = reader({ save: () => save, now: () => now, free: () => free });
    const calm = space.read()!;
    expect(calm).toMatchObject({ saveCopyBytes: 0, reserve: { saveBytes: 0 } });
    now += 2_000;
    free -= 300 * MIB;
    save = status({ state: "saving", heldOnDiskBytes: 300 * MIB, updatedAt: now });
    expect(space.read()).toMatchObject({ saveCopyBytes: 300 * MIB, reserve: { saveBytes: 300 * MIB } });
    now += 2_000;
    free -= 200 * MIB;
    save = status({ state: "saving", heldOnDiskBytes: 500 * MIB, updatedAt: now });
    const copying = space.read()!;
    expect(copying).toMatchObject({ saveCopyBytes: 500 * MIB, reserve: { saveBytes: 500 * MIB } });
    now += 2_000;
    free += 500 * MIB;
    const copied = space.read()!;
    expect(copied).toMatchObject({ saveCopyBytes: 0, reserve: { saveBytes: 500 * MIB } });
    expect(copied.allowanceLeft).toBe(copying.allowanceLeft);
    now += 2_000;
    free -= 100 * MIB;
    expect(space.read()).toMatchObject({ saveCopyBytes: 100 * MIB });
    free += 100 * MIB;
    save = status({ state: "saved", heldOnDiskBytes: 450 * MIB, updatedAt: now });
    expect(space.read()).toMatchObject({ saveCopyBytes: 0, reserve: { saveBytes: 450 * MIB } });
    save = status({ state: "failed", heldOnDiskBytes: 0, updatedAt: now });
    expect(space.read()).toMatchObject({ saveCopyBytes: 0, reserve: { saveBytes: 450 * MIB } });
    now += 10 * 60_000;
    save = status({ state: "saving", heldOnDiskBytes: 450 * MIB, updatedAt: 0 });
    free -= 450 * MIB;
    expect(space.read()).toMatchObject({ saveCopyBytes: 0, reserve: { saveBytes: 450 * MIB } });
  });

  it("keeps the save slice through saves that copy nothing to disk, and lowers it only once the larger copy is hours old", () => {
    let now = 0;
    let save: SaveStatus | null = status({ state: "saved", startedAt: 0, updatedAt: 0, heldOnDiskBytes: 590 * MIB });
    const { space } = reader({ save: () => save, now: () => now });
    const copied = space.read()!;
    expect(copied.reserve.saveBytes).toBe(590 * MIB);
    for (let minute = 1; minute <= 30; minute += 1) {
      now = minute * 60_000;
      const startedAt = now;
      save = minute % 3 === 0
        ? status({ state: "saved", startedAt, updatedAt: now, heldOnDiskBytes: 590 * MIB })
        : minute % 3 === 1
          ? status({ state: "saved", startedAt, updatedAt: now, heldOnDiskBytes: 0, heldInMemoryBytes: 590 * MIB })
          : status({ state: "saved", startedAt, updatedAt: now, heldOnDiskBytes: 0 });
      const reading = space.read()!;
      expect(reading.reserve.saveBytes).toBe(590 * MIB);
      expect(reading.allowanceLeft).toBe(copied.allowanceLeft);
      expect(reading.level).toBe(copied.level);
    }
    now += 60_000;
    save = status({ state: "saved", startedAt: now, updatedAt: now, heldOnDiskBytes: 20 * MIB });
    expect(space.read()?.reserve.saveBytes).toBe(590 * MIB);
    now += SAVE_SLICE_HOLD_MS;
    save = status({ state: "saved", startedAt: now, updatedAt: now, heldOnDiskBytes: 0 });
    expect(space.read()?.reserve.saveBytes).toBe(20 * MIB);
    now += SAVE_SLICE_HOLD_MS;
    expect(space.read()?.reserve.saveBytes).toBe(20 * MIB);
  });

  it("stops crediting a copy once the dip is older than the window", () => {
    let now = 0;
    let free = 6 * GIB;
    const save = () => status({ state: "saving", heldOnDiskBytes: 400 * MIB, updatedAt: now });
    const { space } = reader({ save, now: () => now, free: () => free });
    space.read();
    now = 2_000;
    free -= 400 * MIB;
    expect(space.read()?.saveCopyBytes).toBe(400 * MIB);
    now = 2_000 + SAVE_DIP_WINDOW_MS;
    expect(space.read()?.saveCopyBytes).toBe(0);
  });

  it("still credits a save's dip after thousands of quick reads, measured against the most free space in the window", () => {
    let now = 0;
    let free = 6 * GIB;
    const save = () => status({ state: "saving", heldOnDiskBytes: 400 * MIB, updatedAt: now });
    const { space } = reader({ save, now: () => now, free: () => free });
    for (let read = 0; read < 5_000; read += 1) {
      now = read * 10;
      space.read();
    }
    now += 1;
    free -= 400 * MIB;
    expect(space.read()?.saveCopyBytes).toBe(400 * MIB);
  });

  it("says nothing about a disk it cannot read, and the shared reading follows the reader in use", () => {
    expect(reader({ disk: () => null }).space.read()).toBeNull();
    expect(homeSpace()).toBeNull();
    const { space } = reader();
    useHomeSpace(space);
    expect(homeSpace()?.level).toBe("room");
    expect(space.last()).toEqual(homeSpace());
  });

  it("counts later.dog's own databases and logs, and nothing the dogs made", () => {
    const data = mkdtempSync(join(tmpdir(), "own-files-"));
    expect(ownFilesBytes(data)).toBe(0);
    mkdirSync(join(data, "workspaces", "dog"), { recursive: true });
    writeFileSync(join(data, "workspaces", "dog", "big.bin"), Buffer.alloc(256 * 1024, 1));
    writeFileSync(join(data, "notes.txt"), Buffer.alloc(64 * 1024, 1));
    expect(ownFilesBytes(data)).toBe(0);
    writeFileSync(join(data, "messages.db"), Buffer.alloc(64 * 1024, 1));
    writeFileSync(join(data, "messages.db-wal"), Buffer.alloc(64 * 1024, 1));
    mkdirSync(join(data, HOME_SERVER_LOG_DIR), { recursive: true });
    writeFileSync(join(data, HOME_SERVER_LOG_DIR, "server.log"), Buffer.alloc(64 * 1024, 1));
    expect(ownFilesBytes(data)).toBeGreaterThanOrEqual(3 * 64 * 1024);
    expect(ownFilesBytes(data)).toBeLessThan(256 * 1024 + 64 * 1024);
  });

  it("takes the image off only when the data folder shares the system disk", () => {
    const data = mkdtempSync(join(tmpdir(), "system-disk-"));
    expect(systemBytesOf(data, data)).toBe(IMAGE_BYTES);
    expect(systemBytesOf(join(data, "missing"))).toBe(0);
  });
});
