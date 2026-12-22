import { keptBackReason, type RestartKeep } from "./box-keeping";

export const OWNER_BOX = "registry";
export const SLEEP_AFTER_MS = 2 * 60 * 60_000;
export const SLEEP_LOAD = 0.3;
export const SLEEP_RETRY_MS = 30 * 60_000;
export const PROGRAMS_HOLD_MS = 6 * 60 * 60_000;

export interface SleepFacts {
  person: string;
  desktops: number;
  streams: number;
  keeping: boolean;
  askedAt: number;
  triedAt: number;
  now: number;
  load1?: number;
}

export function maySleep(facts: SleepFacts): boolean {
  if (facts.person === OWNER_BOX) return false;
  if (facts.desktops > 0 || facts.streams > 0 || facts.keeping) return false;
  if (facts.now - facts.askedAt < SLEEP_AFTER_MS) return false;
  if (facts.now - facts.triedAt < SLEEP_RETRY_MS) return false;
  return facts.load1 !== undefined && Number.isFinite(facts.load1) && facts.load1 < SLEEP_LOAD;
}

const minutes = (ms: number) => Math.round(ms / 60_000);

export function sleptLine(generation: number, keep: RestartKeep, idleMs: number): string {
  const unchanged = keep.present.length - keep.saved.length;
  return `laterdog computers: [box] generation ${generation} went to sleep after ${minutes(idleMs)} min with no request, desktop or running work; saved the ${keep.saved.length} of ${keep.present.length} dogs with changes${unchanged > 0 ? ` (${unchanged} had none)` : ""}, and the next request starts it again`;
}

export function sleepPutOffLine(generation: number, keep: RestartKeep): string {
  return `laterdog computers: [box] generation ${generation} stays awake: ${keptBackReason(keep)}; it tries again after ${minutes(SLEEP_RETRY_MS)} min`;
}

export function sleepsDespiteUnsentLine(generation: number, keep: RestartKeep, quietMs: number): string {
  return `laterdog computers: [box] generation ${generation} sleeps after ${Math.round(quietMs / 3_600_000)} h with no request though ${keptBackReason(keep)}; those files do not come back`;
}

export interface DogPrograms { dog: string; programs: string }

export function programsScript(uid: number): string {
  return Number.isSafeInteger(uid) && uid > 0
    ? `ps -o comm= -U ${uid} 2>/dev/null | sort | uniq -c | sort -rn | head -6 | awk '{printf "%s%s x%s", (NR>1?", ":""), $2, $1}'`
    : "echo unknown";
}

export function awakeForWorkLine(generation: number, working: DogPrograms[]): string {
  const named = working.map((one) => one.programs ? `${one.dog}: ${one.programs}` : one.dog).join("; ");
  return `laterdog computers: [box] generation ${generation} stays awake: ${working.length === 1 ? "1 dog has" : `${working.length} dogs have`} programs running (${named}); it looks again after ${minutes(SLEEP_RETRY_MS)} min`;
}

export function programsHold(askedAt: number, now: number): boolean {
  return now - askedAt < PROGRAMS_HOLD_MS;
}

export function sleepsDespiteProgramsLine(generation: number, working: DogPrograms[], quietMs: number): string {
  const named = working.map((one) => one.programs ? `${one.dog}: ${one.programs}` : one.dog).join("; ");
  return `laterdog computers: [box] generation ${generation} sleeps with programs still running after ${Math.round(quietMs / 3_600_000)} h with no request (${named}); their files are saved first`;
}
