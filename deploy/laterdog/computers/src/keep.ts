import { MINUTE } from "./idle";
import { UNSENT_FOLDER } from "./unsent-work";

export const KEEP_EVERY_MS = 10 * MINUTE;
export const KEEP_QUIET_MS = 2 * MINUTE;
export const KEEP_GAP_MS = 3 * MINUTE;
export const KEEP_LIMIT_MS = 5 * MINUTE;

export interface KeepState {
  lastActiveAt: number;
  since: number;
  inFlight: number;
  job?: boolean;
}

export function keepAt(state: KeepState): number | undefined {
  const busy = state.inFlight > 0 || state.job === true;
  if (!busy && state.lastActiveAt <= state.since) return undefined;
  const periodic = state.since + KEEP_EVERY_MS;
  return busy ? periodic : Math.min(periodic, Math.max(state.since + KEEP_GAP_MS, state.lastActiveAt + KEEP_QUIET_MS));
}

export const STOP_NOTE_SCRIPT = `mkdir -p "$HOME/${UNSENT_FOLDER}" && printf '%s\\n' "$2" > "$HOME/${UNSENT_FOLDER}/$1"`;

export const stopNoteName = (stoppedAt: number): string => `computer-stopped-${new Date(stoppedAt).toISOString().replace(/[:.]/g, "-")}.txt`;

export function stopNote(stoppedAt: number, savedAt: number | undefined): string {
  const back = savedAt === undefined
    ? "It started again from an empty disk, so files made on it before then are gone."
    : `It is back from its save of ${new Date(savedAt).toISOString()}. Files written after that save are gone.`;
  return `This computer stopped on its own, noticed ${new Date(stoppedAt).toISOString()}. ${back} Programs that were running are not running now. Check that what you need is still here before going on, and keep results you cannot lose in your working folder.`;
}
