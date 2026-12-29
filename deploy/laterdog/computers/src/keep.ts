import { MINUTE } from "./idle";
import { UNSENT_FOLDER } from "./unsent-work";

export const KEEP_EVERY_MS = 10 * MINUTE;
export const KEEP_QUIET_MS = 2 * MINUTE;
export const KEEP_GAP_MS = 3 * MINUTE;
export const KEEP_LIMIT_MS = 5 * MINUTE;
export const KEPT_START_TRIES = 2;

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

export type StartedFrom = { from: "awake" | "sleep"; at?: number } | { from: "environment" | "image" };

export function stopNote(stoppedAt: number, start: StartedFrom): string {
  const savedAt = "at" in start && start.at !== undefined ? `, at ${new Date(start.at).toISOString()}` : "";
  const back = {
    awake: `It is back from a save made while it was running${savedAt}. Files written after that are gone.`,
    sleep: `It is back from the save made when it last slept or updated${savedAt}. Files written after that are gone.`,
    environment: "It started again from the saved environment for its repository, so other files made on it before then are gone.",
    image: "It started again from an empty disk, so files made on it before then are gone.",
  }[start.from];
  return `This computer stopped without saving, noticed ${new Date(stoppedAt).toISOString()}. ${back} Programs that were running are not running now. Check that what you need is still here before going on, and keep results you cannot lose in your working folder.`;
}
