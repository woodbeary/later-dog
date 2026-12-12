import type { HomeSpaceArea, HomeSpaceChat, HomeSpaceDog, HomeSpaceFrame, HomeSpaceLastDay, HomeSpaceState, HomeSpaceUpkeep } from "../../shared/home-space.ts";
import { UPKEEP_GUARD_MS, type UpkeepRun } from "./budget-upkeep.ts";
import type { ChatSize } from "./chat-space.ts";
import { areaBudgets, areaUse, type HomeSpace, type SpaceLevel } from "./disk-budget.ts";
import type { DiskBreakdown } from "./disk-breakdown.ts";

export const TOP_DOGS_SHOWN = 5;
export const TOP_CHATS_SHOWN = 5;
export const CHAT_SIZE_TRUSTED_MS = UPKEEP_GUARD_MS;

export interface ChatLabel {
  title: string | null;
  dogName: string | null;
}

export interface SpaceStateInputs {
  space: HomeSpace;
  breakdown: DiskBreakdown | null;
  lastRun: UpkeepRun | null;
  lastDay: HomeSpaceLastDay;
  chats: readonly ChatSize[];
  chatLabel(threadId: string): ChatLabel | null;
}

export function spaceAreas(workBytes: number, breakdown: DiskBreakdown | null): HomeSpaceArea[] {
  const use = breakdown ? areaUse(breakdown.entries) : null;
  return areaBudgets(workBytes).map((budget) => ({
    area: budget.area,
    label: budget.label,
    bytes: use ? use[budget.area] ?? 0 : null,
    budgetBytes: budget.budgetBytes,
    eviction: budget.eviction,
  }));
}

export function topDogs(breakdown: DiskBreakdown | null, shown = TOP_DOGS_SHOWN): HomeSpaceDog[] {
  return (breakdown?.entries ?? [])
    .filter((entry) => entry.dogId && entry.bytes > 0)
    .sort((left, right) => right.bytes - left.bytes)
    .slice(0, shown)
    .map((entry) => ({ dogId: entry.dogId!, name: entry.dogName ?? null, bytes: entry.bytes }));
}

export function topChats(sizes: readonly ChatSize[], label: (threadId: string) => ChatLabel | null, since: number, shown = TOP_CHATS_SHOWN): HomeSpaceChat[] {
  const found: HomeSpaceChat[] = [];
  for (const size of sizes.filter((entry) => entry.bytes > 0 && entry.measuredAt >= since).sort((left, right) => right.bytes - left.bytes)) {
    if (found.length >= shown) break;
    const named = label(size.threadId);
    if (named) found.push({ threadId: size.threadId, title: named.title, dogName: named.dogName, bytes: size.bytes, measuredAt: size.measuredAt });
  }
  return found;
}

export function upkeepSummary(run: UpkeepRun | null): HomeSpaceUpkeep | null {
  if (!run) return null;
  return {
    at: run.at,
    reason: run.reason,
    evicted: run.evicted,
    freedBytes: run.freedBytes,
    levelAfter: run.levelAfter,
    failedSteps: run.steps.filter((step) => step.error !== undefined).length,
  };
}

export function spaceState(inputs: SpaceStateInputs): HomeSpaceState {
  const { space } = inputs;
  return {
    at: space.at,
    level: space.level,
    totalBytes: space.totalBytes,
    freeBytes: space.freeBytes,
    systemBytes: space.systemBytes,
    ownBytes: space.ownBytes,
    reserve: { bytes: space.reserve.totalBytes, maxBytes: space.reserve.maxBytes },
    workBytes: space.workBytes,
    allowanceLeft: space.allowanceLeft,
    tightBelowBytes: space.tightBelowBytes,
    fullAtBytes: space.fullAtBytes,
    chatQuotaBytes: space.quotaBytes,
    areas: spaceAreas(space.workBytes, inputs.breakdown),
    measuredAt: inputs.breakdown?.at ?? null,
    topDogs: topDogs(inputs.breakdown),
    topChats: topChats(inputs.chats, (threadId) => inputs.chatLabel(threadId), space.at - CHAT_SIZE_TRUSTED_MS),
    lastUpkeep: upkeepSummary(inputs.lastRun),
    lastDay: { refusals: inputs.lastDay.refusals, stops: inputs.lastDay.stops },
  };
}

export function spaceFrame(space: HomeSpace, previous: SpaceLevel): HomeSpaceFrame {
  return { kind: "home.space", at: space.at, level: space.level, previous, allowanceLeft: space.allowanceLeft, workBytes: space.workBytes };
}

export function onLevelChange(send: (frame: HomeSpaceFrame, space: HomeSpace) => void): (space: HomeSpace, previous: SpaceLevel | null) => void {
  return (space, previous) => {
    if (previous === null || previous === space.level) return;
    send(spaceFrame(space, previous), space);
  };
}
