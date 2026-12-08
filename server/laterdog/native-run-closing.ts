import type { NativeActor, NativeActorState, NativeRun } from "../../shared/native-runs.ts";

const ended = (state: NativeActorState): boolean => state === "done" || state === "failed" || state === "stopped";

export const SUPERSEDE_QUIET_MS = 2 * 60_000;

export const ENGINE_GONE_ACTIVITY = "Stopped when the engine ended";

export function closeEndedActors(actors: readonly NativeActor[], at: number): NativeActor[] {
  return actors.map(actor => ended(actor.state)
    ? { ...actor, canStop: false }
    : { ...actor, state: "stopped", endedAt: actor.endedAt ?? at, canStop: false, ...(actor.kind === "parent" ? {} : { activity: ENGINE_GONE_ACTIVITY }) });
}

export function supersededBy(older: NativeRun, newer: NativeRun): boolean {
  if (older.id === newer.id || older.observation !== "live" || older.threadId !== newer.threadId) return false;
  if (older.turnId === newer.turnId || older.startedAt > newer.startedAt) return false;
  if (!older.botId || older.botId !== newer.botId || older.currentActivity) return false;
  if (newer.startedAt - (older.lastActivityAt ?? older.startedAt) < SUPERSEDE_QUIET_MS) return false;
  return older.actors.every(actor => actor.kind === "parent" || actor.ambient === true || ended(actor.state));
}
