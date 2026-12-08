export const ASLEEP_REUSE_MS = 3_000;

export type GuestState = "running" | "asleep" | "gone" | "unsure";

export function readsFromStorage(state: GuestState): boolean {
  return state !== "running";
}

type Checked<T> = { at: number; view: T | null };
export type ColdLook = { opening?: boolean };

export function coldViews<S extends { path: string }, T>(
  asleep: (scope: S) => Promise<boolean>,
  make: (scope: S) => Promise<T>,
  { reuseMs = ASLEEP_REUSE_MS, now = Date.now }: { reuseMs?: number; now?: () => number } = {},
): (scope: S, look?: ColdLook) => Promise<T | null> {
  const views = new Map<string, T>();
  const checked = new Map<string, Checked<T>>();
  const pending = new Map<string, Promise<T | null>>();
  const kept = async (scope: S) => {
    const view = views.get(scope.path) ?? await make(scope);
    views.set(scope.path, view);
    return view;
  };
  return (scope, look = {}) => {
    if (look.opening) return kept(scope);
    const last = checked.get(scope.path);
    if (last && now() - last.at < reuseMs) return Promise.resolve(last.view);
    const running = pending.get(scope.path);
    if (running) return running;
    const work = (async () => {
      if (!(await asleep(scope))) {
        views.delete(scope.path);
        checked.set(scope.path, { at: now(), view: null });
        return null;
      }
      const view = await kept(scope);
      checked.set(scope.path, { at: now(), view });
      return view;
    })().finally(() => pending.delete(scope.path));
    pending.set(scope.path, work);
    return work;
  };
}
