export const STILL_OPENING_EVERY_MS = 60_000;

export type OpeningWatch = {
  on(computer: string, phase: string): void;
  phase(name: string): void;
  progress(): void;
  stop(): void;
};

export function watchOpening(folder: string, report: ((message: string) => void) | undefined, everyMs = STILL_OPENING_EVERY_MS, now: () => number = () => performance.now()): OpeningWatch {
  const began = now();
  let computer = "its computer";
  let phase = "computer";
  let lastProgress: number | null = null;
  const seconds = (ms: number) => Math.round(ms / 1000);
  const timer = report ? setInterval(() => {
    const progress = lastProgress === null ? "no progress yet" : `last progress ${seconds(now() - lastProgress)} s ago`;
    report(`Work folder ${folder} still opening on ${computer} after ${seconds(now() - began)} s (${phase}, ${progress})`);
  }, everyMs) : undefined;
  timer?.unref?.();
  return {
    on(id, next) { computer = id; phase = next; },
    phase(next) { phase = next; },
    progress() { lastProgress = now(); },
    stop() { clearInterval(timer); },
  };
}
