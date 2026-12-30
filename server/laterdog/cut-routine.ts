import type { Routine, RoutineRun } from "../routines.ts";
import { PICKUP_MAX_AGE_MS } from "./restart-pickup.ts";

export const WAITING_ON_A_DOG = "Waiting on another dog";

export const CUT_ROUTINE_NOTE = "[later.dog restarted while this routine was running, so it is running again by itself. Part of it may already be done. Check what you already did before you repeat anything that sends, posts, buys, changes or deletes something outside.]";

const CUT = "later.dog restarted while this routine was running";

export const CUT_ROUTINE_ENDINGS = {
  twice: "later.dog restarted again while this routine was running, so it was not run a third time. Check what it did, then run it again if you need to.",
  waiting: "later.dog restarted while this routine was waiting for you, so it was not run again by itself. Answer what it asked, or run it again.",
  old: `${CUT}, too long ago to run it again by itself. Run it again if you still need it.`,
  deleted: `${CUT}. It has since been deleted, so it was not run again.`,
  off: `${CUT}. It has since been turned off, so it was not run again.`,
  webhookOff: `${CUT}. Its webhook has since been paused or removed, so it was not run again.`,
} as const;

export interface CutRunFacts {
  routine: Pick<Routine, "enabled" | "schedule" | "nextRunAt"> | undefined;
  heldForPerson: boolean;
  now: number;
}

function turnedOff(routine: NonNullable<CutRunFacts["routine"]>): boolean {
  if (routine.enabled || routine.schedule.type === "once") return false;
  return !(routine.schedule.type === "interval" && routine.nextRunAt === null);
}

export function cutRunEnding(run: RoutineRun, { routine, heldForPerson, now }: CutRunFacts): string | null {
  if (heldForPerson || (run.status === "waiting" && run.attention !== WAITING_ON_A_DOG)) return CUT_ROUTINE_ENDINGS.waiting;
  if (run.rerunAfterCut) return CUT_ROUTINE_ENDINGS.twice;
  if (now - (run.cutAt ?? run.startedAt ?? run.createdAt) > PICKUP_MAX_AGE_MS) return CUT_ROUTINE_ENDINGS.old;
  if (run.webhookId) return null;
  if (!routine) return CUT_ROUTINE_ENDINGS.deleted;
  return !run.manual && turnedOff(routine) ? CUT_ROUTINE_ENDINGS.off : null;
}

export function cutRoutineLine(run: Pick<RoutineRun, "routineName" | "error">): string {
  return `Routine “${run.routineName}”: ${run.error ?? CUT}`;
}
