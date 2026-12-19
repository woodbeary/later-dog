export const WINDOW_LOOK_MS = 1_000;

export interface RunWindow { left?: () => number; active?: () => boolean }

export const turnEndedBeforeStart = (): Error => Object.assign(new Error("the turn ended before the command started, so nothing was run"), { code: "cancelled" });
export const windowEndedBeforeStart = (): Error => Object.assign(new Error("the call's time ran out before the command started, so nothing was run"), { code: "window_ended" });

export function leaveWhenWindowEnds(window: RunWindow): void {
  if (window.active && !window.active()) throw turnEndedBeforeStart();
  if (window.left && window.left() <= 0) throw windowEndedBeforeStart();
}

export async function withinRunWindow<T>(work: Promise<T>, window: RunWindow, lookMs = WINDOW_LOOK_MS): Promise<T> {
  const left = window.left;
  if (!left) return work;
  const settled = work.then((value) => ({ value }), (error: unknown) => ({ error }));
  for (;;) {
    leaveWhenWindowEnds(window);
    let stopLooking = (): void => {};
    const looked = new Promise<undefined>((done) => {
      const timer = setTimeout(() => done(undefined), Math.min(lookMs, Math.max(1, left())));
      stopLooking = () => clearTimeout(timer);
    });
    const first = await Promise.race([settled, looked]);
    stopLooking();
    if (!first) continue;
    if ("error" in first) throw first.error;
    return first.value;
  }
}
