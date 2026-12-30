import type { WireMessage } from "../../shared/wire.ts";
import type { Routine, RoutineRun } from "../routines.ts";

export const WAITING_ON_DOG = "Waiting on another dog";
export const RESTARTED_MID_RUN = "later.dog restarted while this routine was running";

export const CUT_ROUTINE_ENDINGS = {
  twice: "later.dog restarted again while this routine was running, so it was not run a third time. Check what it did, then run it again if you need to.",
  waiting: "later.dog restarted while this routine was waiting for you, so it was not run again by itself. Answer what it asked, or run it again.",
  old: `${RESTARTED_MID_RUN}. It started more than six hours ago, so it was not run again by itself. Run it again if you still need it.`,
  deleted: `${RESTARTED_MID_RUN}. It has since been deleted, so it was not run again.`,
  off: `${RESTARTED_MID_RUN}. It has since been turned off, so it was not run again.`,
  webhookOff: `${RESTARTED_MID_RUN}. Its webhook has since been paused or removed, so it was not run again.`,
} as const;

export interface CutRunFacts {
  routine: Pick<Routine, "enabled" | "schedule" | "nextRunAt"> | undefined;
  heldForPerson: boolean;
  startedSince: number;
}

function turnedOff(routine: NonNullable<CutRunFacts["routine"]>): boolean {
  if (routine.enabled || routine.schedule.type === "once") return false;
  return !(routine.schedule.type === "interval" && routine.nextRunAt === null);
}

export function cutRunEnding(run: RoutineRun, { routine, heldForPerson, startedSince }: CutRunFacts): string | null {
  if (heldForPerson || (run.status === "waiting" && run.attention !== WAITING_ON_DOG)) return CUT_ROUTINE_ENDINGS.waiting;
  if (run.interruptedAt !== undefined) return CUT_ROUTINE_ENDINGS.twice;
  if (run.threadId === undefined || run.startedAt === undefined) return RESTARTED_MID_RUN;
  if (run.startedAt < startedSince) return CUT_ROUTINE_ENDINGS.old;
  if (run.webhookId) return null;
  if (!routine) return CUT_ROUTINE_ENDINGS.deleted;
  return !run.manual && turnedOff(routine) ? CUT_ROUTINE_ENDINGS.off : null;
}

export function askedByRoutine(run: Pick<RoutineRun, "webhookId"> | null | undefined, path: readonly Pick<WireMessage, "at" | "fromRoutine">[], at: number): boolean {
  return Boolean(run && (run.webhookId || path.some((message) => message.at === at && message.fromRoutine)));
}

export function cutRoutineLine(run: Pick<RoutineRun, "routineName" | "error">): string {
  return `Routine “${run.routineName}”: ${run.error ?? RESTARTED_MID_RUN}`;
}
