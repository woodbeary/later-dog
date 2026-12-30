import { api } from "@/lib/api";

export const HOME_UPDATE_POLL_MS = 30_000;
export const HOME_UPDATE_RESTARTING_POLL_MS = 2_000;

export interface HomeUpdateState {
  waiting: boolean;
  restarting: boolean;
  working: string[];
}

const NOTHING: HomeUpdateState = { waiting: false, restarting: false, working: [] };

export function homeUpdateIn(answer: unknown): HomeUpdateState {
  if (!answer || typeof answer !== "object") return NOTHING;
  const { waiting, restarting, working } = answer as Record<string, unknown>;
  if (waiting !== true) return NOTHING;
  return { waiting: true, restarting: restarting === true, working: Array.isArray(working) ? working.filter((name): name is string => typeof name === "string") : [] };
}

function same(a: HomeUpdateState, b: HomeUpdateState): boolean {
  return a.waiting === b.waiting && a.restarting === b.restarting && a.working.join("\n") === b.working.join("\n");
}

export interface HomeUpdateStore {
  subscribe(listener: () => void): () => void;
  state(): HomeUpdateState;
  restart(): Promise<boolean>;
  refresh(): Promise<void>;
}

export function createHomeUpdateStore(options: {
  read?: () => Promise<unknown>;
  ask?: () => Promise<unknown>;
  later?: (run: () => void, ms: number) => () => void;
  hidden?: () => boolean;
} = {}): HomeUpdateStore {
  const read = options.read ?? (() => api("/api/home/update"));
  const ask = options.ask ?? (() => api("/api/home/update/restart", { method: "POST", keepalive: true }));
  const later = options.later ?? ((run, ms) => { const timer = setTimeout(run, ms); return () => clearTimeout(timer); });
  const hidden = options.hidden ?? (() => typeof document !== "undefined" && document.hidden);
  const listeners = new Set<() => void>();
  let current = NOTHING;
  let cancel: (() => void) | null = null;

  const set = (next: HomeUpdateState) => {
    if (same(current, next)) return;
    current = next;
    for (const listener of listeners) listener();
  };
  const refresh = async () => {
    if (hidden()) return;
    const asked = current.restarting;
    const next = homeUpdateIn(await read().catch(() => (asked ? { waiting: true, restarting: true, working: current.working } : null)));
    set(next);
  };
  const loop = () => {
    cancel = later(() => { void refresh().finally(() => { if (listeners.size) loop(); }); }, current.restarting ? HOME_UPDATE_RESTARTING_POLL_MS : HOME_UPDATE_POLL_MS);
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) { void refresh(); loop(); }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) { cancel?.(); cancel = null; }
      };
    },
    state: () => current,
    async restart() {
      try {
        await ask();
      } catch {
        await refresh();
        return false;
      }
      set({ ...current, waiting: true, restarting: true });
      cancel?.();
      if (listeners.size) loop();
      return true;
    },
    refresh,
  };
}

export const homeUpdate = createHomeUpdateStore();
