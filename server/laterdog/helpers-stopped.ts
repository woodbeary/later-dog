export interface StoppedWork {
  helpers: number;
  commands: number;
}

const counted = (count: number, one: string, many: string) => (count === 1 ? one : `${count} ${many}`);

export const TURN_ENDED = "when this turn ended";

export function helpersStoppedLine({ helpers, commands }: StoppedWork, when = TURN_ENDED): string | null {
  if (helpers <= 0 && commands <= 0) return null;
  if (commands <= 0) return `${counted(helpers, "A helper", "helpers")} stopped ${when}.`;
  const running = `${counted(commands, "a command", "commands")} running in the background`;
  if (helpers <= 0) return `${running[0]!.toUpperCase()}${running.slice(1)} stopped ${when}.`;
  return `${counted(helpers, "A helper", "helpers")} and ${running} stopped ${when}.`;
}

export type HelpersStoppedEvent =
  | { type: "runtime.notice"; message: string }
  | { type: "runtime.error"; message: string };

export function helpersStoppedEvent(stopped: StoppedWork, askedToStop: boolean, when = TURN_ENDED): HelpersStoppedEvent | null {
  const message = helpersStoppedLine(stopped, when);
  if (message === null) return null;
  return askedToStop ? { type: "runtime.notice", message } : { type: "runtime.error", message };
}

export function engineLossTold(event: HelpersStoppedEvent | null, lostWhy: string | null): boolean {
  return lostWhy !== null && event?.type === "runtime.error";
}
