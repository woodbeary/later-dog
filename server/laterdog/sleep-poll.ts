export const LONGEST_LEADING_SLEEP_S = 20;

const UNIT_SECONDS: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86_400 };
const LEADING_SLEEP = /^\s*(?:\(\s*)?sleep\s+(\d+(?:\.\d+)?)([smhd]?)\s*(?:;|&&|\|\||\n|\)|$)/;

export function leadingSleepSeconds(command: string): number {
  const match = LEADING_SLEEP.exec(command);
  if (!match) return 0;
  return Number(match[1]) * UNIT_SECONDS[match[2] ?? ""]!;
}

export function sleepPollText(seconds: number): string {
  return `Not run: this command starts by sleeping ${Math.round(seconds)} seconds, and later.dog does not run checks that wait first. `
    + "To wait for work on your computer, start it with run_on_computer, which gives you a run_id; then call run_on_computer with that run_id and wait_minutes, "
    + "which waits until it ends (later.dog also tells you when a run ends). To look at a background command now, run the same check without the sleep.";
}

export function refuseSleepPoll(command: unknown): string | null {
  if (typeof command !== "string") return null;
  const seconds = leadingSleepSeconds(command);
  return seconds > LONGEST_LEADING_SLEEP_S ? sleepPollText(seconds) : null;
}
