import { describe, expect, it } from "vitest";
import type { HomeSpaceFrame } from "../../shared/home-space.ts";
import type { UpkeepRun } from "./budget-upkeep.ts";
import { createChatSpace, type ChatSize } from "./chat-space.ts";
import { areaBudgets, IMAGE_BYTES, spaceFrom, type HomeSpace } from "./disk-budget.ts";
import type { DiskBreakdown } from "./disk-breakdown.ts";
import { CHAT_SIZE_TRUSTED_MS, onLevelChange, spaceAreas, spaceFrame, spaceState, topChats, topDogs, upkeepSummary, type ChatLabel } from "./space-state.ts";
import { startSpaceWatch } from "./space-watch.ts";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const TOTAL = 19_228_708_864;

const reading = (freeBytes: number, at = 1_000): HomeSpace =>
  spaceFrom({ at, disk: { totalBytes: TOTAL, freeBytes }, systemBytes: IMAGE_BYTES, ownBytes: 50 * MIB, saveSliceBytes: 0, saveCopyBytes: 0, pendingRestoreBytes: 0 });

const breakdown: DiskBreakdown = {
  at: 900,
  tookMs: 4_000,
  complete: true,
  entries: [
    { area: "engine-sessions", label: "Saved engine sessions", bytes: 5 * GIB },
    { area: "workspaces", label: "Dogs' work folders", bytes: 3 * GIB },
    { area: "caches", label: "Caches", bytes: 624 * MIB },
    { area: "packages", label: "Downloaded packages", bytes: 400 * MIB },
    { area: "database", label: "later.dog's databases", bytes: 700 * MIB },
    { area: "scratch", label: "Temporary files", bytes: 200 * MIB },
    { area: "workspaces-generated", label: "Rebuildable output", bytes: GIB, within: "workspaces" },
    { area: "dog:rex", label: "Rex", bytes: GIB, within: "workspaces", dogId: "rex", dogName: "Rex" },
    { area: "dog:gone", label: "A removed dog", bytes: 1_500 * MIB, within: "workspaces", dogId: "gone" },
    { area: "dog:pip", label: "Pip", bytes: 500 * MIB, within: "workspaces", dogId: "pip", dogName: "Pip" },
    { area: "dogs-other", label: "Other dogs", bytes: 9 * GIB, within: "workspaces" },
  ],
};

const run: UpkeepRun = {
  at: 950, reason: "tight", level: "tight", levelAfter: "room", evicted: true, needBytes: GIB, freedBytes: 1_200 * MIB,
  allowanceBefore: 3 * GIB, allowanceAfter: 4 * GIB, held: false,
  steps: [
    { name: "rebuildable output", area: "dog-folders", kind: "delete", freedBytes: 1_200 * MIB },
    { name: "engine sessions", area: "engine-sessions", kind: "move", freedBytes: 0, error: "the archive is unreachable" },
  ],
};

const chats: ChatSize[] = [
  { threadId: "t-small", bytes: 300 * MIB, measuredAt: 800 },
  { threadId: "t-big", bytes: 3 * GIB, measuredAt: 900 },
  { threadId: "t-deleted", bytes: 4 * GIB, measuredAt: 700 },
  { threadId: "t-empty", bytes: 0, measuredAt: 900 },
  { threadId: "t-room", bytes: GIB, measuredAt: 850 },
  { threadId: "t-moved", bytes: 6 * GIB, measuredAt: 1_000 - CHAT_SIZE_TRUSTED_MS - 1 },
];

const labels: Record<string, ChatLabel> = {
  "t-small": { title: null, dogName: "Pip" },
  "t-big": { title: "Build the site", dogName: "Rex" },
  "t-empty": { title: "Nothing yet", dogName: "Rex" },
  "t-room": { title: "Planning", dogName: null },
  "t-moved": { title: "Old work", dogName: "Rex" },
};

const chatLabel = (threadId: string) => labels[threadId] ?? null;
const noChats = { chats: [], chatLabel: () => null };

describe("the space payload for GET /api/storage", () => {
  it("reports the level, the disk, the reserve, the work allowance and what is left from one reading", () => {
    const space = reading(4 * GIB);
    const state = spaceState({ space, breakdown, lastRun: run, lastDay: { refusals: 3, stops: 1 }, chats, chatLabel });
    expect(state).toMatchObject({
      at: 1_000,
      level: "tight",
      totalBytes: TOTAL,
      freeBytes: 4 * GIB,
      systemBytes: IMAGE_BYTES,
      ownBytes: 50 * MIB,
      reserve: { bytes: GIB, maxBytes: 2 * GIB },
      workBytes: 16_802_538_240,
      allowanceLeft: 3 * GIB,
      tightBelowBytes: 4_200_634_560,
      fullAtBytes: 168_025_382,
      chatQuotaBytes: 2_100_317_280,
      measuredAt: 900,
      lastDay: { refusals: 3, stops: 1 },
    });
    expect(state.topChats.map((chat) => chat.threadId)).toEqual(["t-big", "t-room", "t-small"]);
    expect(Object.keys(state).sort()).toEqual([
      "allowanceLeft", "areas", "at", "chatQuotaBytes", "freeBytes", "fullAtBytes", "lastDay", "lastUpkeep", "level", "measuredAt",
      "ownBytes", "reserve", "systemBytes", "tightBelowBytes", "topChats", "topDogs", "totalBytes", "workBytes",
    ]);
  });

  it("puts each area's measured bytes against its budget, with everything unnamed under other and later.dog's own files left out", () => {
    const space = reading(4 * GIB);
    const areas = Object.fromEntries(spaceAreas(space.workBytes, breakdown).map((area) => [area.area, area]));
    const budgets = Object.fromEntries(areaBudgets(space.workBytes).map((budget) => [budget.area, budget.budgetBytes]));
    expect(Object.keys(areas)).toEqual(Object.keys(budgets));
    expect(areas["engine-sessions"]).toEqual({ area: "engine-sessions", label: "Saved engine sessions", bytes: 5 * GIB, budgetBytes: budgets["engine-sessions"], eviction: "move" });
    expect(areas["dog-folders"]).toMatchObject({ bytes: 3 * GIB, eviction: "move" });
    expect(areas["packages-caches"]).toMatchObject({ bytes: GIB, eviction: "delete" });
    expect(areas.other).toMatchObject({ bytes: 200 * MIB, eviction: "delete" });
    expect(areas.attachments).toMatchObject({ bytes: 0, budgetBytes: budgets.attachments, eviction: "keep" });
    expect(Object.values(areas).reduce((sum, area) => sum + (area.bytes ?? 0), 0)).toBe(9 * GIB + 200 * MIB);
  });

  it("says the areas are not measured yet instead of reporting them empty", () => {
    const state = spaceState({ space: reading(4 * GIB), breakdown: null, lastRun: null, lastDay: { refusals: 0, stops: 0 }, ...noChats });
    expect(state.areas.every((area) => area.bytes === null && area.budgetBytes > 0)).toBe(true);
    expect(state).toMatchObject({ measuredAt: null, topDogs: [], topChats: [], lastUpkeep: null });
  });

  it("lists the dogs with the largest work folders first, a removed dog without a name", () => {
    expect(topDogs(breakdown)).toEqual([
      { dogId: "gone", name: null, bytes: 1_500 * MIB },
      { dogId: "rex", name: "Rex", bytes: GIB },
      { dogId: "pip", name: "Pip", bytes: 500 * MIB },
    ]);
    expect(topDogs(breakdown, 1)).toHaveLength(1);
  });

  it("lists the chats holding the most on the home first, with their titles and dogs, leaving out deleted and empty chats", () => {
    const since = 1_000 - CHAT_SIZE_TRUSTED_MS;
    expect(topChats(chats, chatLabel, since)).toEqual([
      { threadId: "t-big", title: "Build the site", dogName: "Rex", bytes: 3 * GIB, measuredAt: 900 },
      { threadId: "t-room", title: "Planning", dogName: null, bytes: GIB, measuredAt: 850 },
      { threadId: "t-small", title: null, dogName: "Pip", bytes: 300 * MIB, measuredAt: 800 },
    ]);
    expect(topChats(chats, chatLabel, since, 1).map((chat) => chat.threadId)).toEqual(["t-big"]);
    expect(topChats([], chatLabel, since)).toEqual([]);
  });

  it("leaves out a chat whose last measurement is older than upkeep's guard, since upkeep may have moved its files since", () => {
    const state = spaceState({ space: reading(4 * GIB, 1_000), breakdown: null, lastRun: null, lastDay: { refusals: 0, stops: 0 }, chats, chatLabel });
    expect(state.topChats.map((chat) => chat.threadId)).toEqual(["t-big", "t-room", "t-small"]);
    expect(topChats(chats, chatLabel, Number.NEGATIVE_INFINITY)[0]?.threadId).toBe("t-moved");
  });

  it("takes each chat's size from the chat measurements, including what it wrote since", async () => {
    const sizes: Record<string, number> = { "t-a": 200 * MIB, "t-b": 50 * MIB };
    const space = createChatSpace({ workspacesDir: "/nowhere", tempRoot: "/nowhere-temp", folders: (threadId) => [threadId], walk: async ([threadId]) => sizes[threadId!] ?? 0, now: () => 5_000 });
    expect(space.sizes()).toEqual([]);
    await space.refresh("t-a");
    await space.refresh("t-b");
    space.grew("t-b", 30 * MIB);
    expect(space.sizes()).toEqual([{ threadId: "t-a", bytes: 200 * MIB, measuredAt: 5_000 }, { threadId: "t-b", bytes: 80 * MIB, measuredAt: 5_000 }]);
    space.forget("t-a");
    expect(space.sizes().map((size) => size.threadId)).toEqual(["t-b"]);
  });

  it("sums up the last upkeep pass with how many steps failed", () => {
    expect(upkeepSummary(run)).toEqual({ at: 950, reason: "tight", evicted: true, freedBytes: 1_200 * MIB, levelAfter: "room", failedSteps: 1 });
    expect(upkeepSummary(null)).toBeNull();
  });

  it("reports full once what is left falls to the full mark", () => {
    const space = reading(GIB + 100 * MIB);
    expect(spaceState({ space, breakdown: null, lastRun: null, lastDay: { refusals: 0, stops: 0 }, ...noChats })).toMatchObject({ level: "full", allowanceLeft: 100 * MIB });
  });
});

describe("the home.space broadcast", () => {
  it("carries the new level, the one before, what is left and the allowance", () => {
    expect(spaceFrame(reading(4 * GIB, 7), "room")).toEqual({ kind: "home.space", at: 7, level: "tight", previous: "room", allowanceLeft: 3 * GIB, workBytes: 16_802_538_240 });
  });

  it("goes out only when the level changes, never for the first reading or a reading at the same level", () => {
    const sent: HomeSpaceFrame[] = [];
    const announce = onLevelChange((frame) => { sent.push(frame); });
    announce(reading(8 * GIB), null);
    announce(reading(8 * GIB), "room");
    announce(reading(4 * GIB), "room");
    announce(reading(3 * GIB), "tight");
    expect(sent.map((frame) => [frame.previous, frame.level])).toEqual([["room", "tight"]]);
  });

  it("follows the space watch's readings: one frame per change of level, none while the level holds", () => {
    const free = [8 * GIB, 7 * GIB, 4 * GIB, 3.5 * GIB, GIB + 10 * MIB, GIB + 20 * MIB, 9 * GIB, 9 * GIB];
    let at = 0;
    const sent: HomeSpaceFrame[] = [];
    const watch = startSpaceWatch({
      read: () => reading(free[Math.min(at, free.length - 1)]!, at),
      upkeep: async () => undefined,
      onLevel: onLevelChange((frame) => { sent.push(frame); }),
      log: () => {},
      sampleMs: 3_600_000,
      safetyMs: 3_600_000,
    });
    try {
      for (at = 1; at < free.length; at++) watch.sample();
    } finally {
      watch.stop();
    }
    expect(sent.map((frame) => [frame.at, frame.previous, frame.level])).toEqual([[2, "room", "tight"], [4, "tight", "full"], [6, "full", "room"]]);
  });
});
