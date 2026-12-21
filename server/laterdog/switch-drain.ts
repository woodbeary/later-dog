import { readFileSync, statSync } from "node:fs";

export const SWITCH_DRAIN_FILE = "/run/laterdog-switch-drain.json";
export const SWITCH_FILE_EVERY_MS = 1_000;
export const SWITCH_DRAIN_MAX_LEASE_MS = 60_000;
export const CODE_SWITCH_HOLDER = "code switch";
export const HAND_OVER_AFTER_MS = 5 * 60_000;

type Timer = { cancel: () => void };

export interface SwitchDrainOptions {
  now?: () => number;
  later?: (run: () => void, ms: number) => Timer;
  log?: (line: string) => void;
}

export interface SwitchDrain {
  hold(holder: string, forMs?: number): number;
  release(holder: string): void;
  holds(onRelease?: () => void): boolean;
  holders(): string[];
}

const defaultLater = (run: () => void, ms: number): Timer => {
  const timer = setTimeout(run, ms);
  timer.unref?.();
  return { cancel: () => clearTimeout(timer) };
};

export function createSwitchDrain(options: SwitchDrainOptions = {}): SwitchDrain {
  const now = options.now ?? Date.now;
  const later = options.later ?? defaultLater;
  const held = new Map<string, number>();
  const waiting = new Set<() => void>();
  let expiry: Timer | null = null;

  const live = (): string[] => {
    const at = now();
    for (const [holder, until] of held) if (until <= at) held.delete(holder);
    return [...held.keys()];
  };

  const settle = () => {
    expiry?.cancel();
    expiry = null;
    if (live().length) {
      const next = Math.min(...held.values());
      if (Number.isFinite(next)) expiry = later(settle, Math.max(1, next - now()));
      return;
    }
    if (!waiting.size) return;
    const resume = [...waiting];
    waiting.clear();
    options.log?.("new turns start again");
    for (const run of resume) {
      try { run(); } catch (error) {
        options.log?.(`a held turn could not start again: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };

  return {
    hold(holder, forMs) {
      const first = live().length === 0;
      const until = forMs === undefined ? Number.POSITIVE_INFINITY : now() + Math.max(0, forMs);
      held.set(holder, until);
      if (first) options.log?.(`${holder}: new turns wait for it while the turns already running finish`);
      settle();
      return until;
    },
    release(holder) {
      if (!held.delete(holder)) return;
      settle();
    },
    holds(onRelease) {
      if (!live().length) return false;
      if (onRelease) waiting.add(onRelease);
      return true;
    },
    holders: live,
  };
}

export interface SwitchFileOptions {
  path?: string;
  now?: () => number;
  every?: (run: () => void, ms: number) => { stop: () => void };
  read?: (path: string) => { owner: number; text: string } | null;
}

function readOwned(path: string): { owner: number; text: string } | null {
  try {
    return { owner: statSync(path).uid, text: readFileSync(path, "utf8") };
  } catch {
    return null;
  }
}

export function switchFileUntil(found: { owner: number; text: string } | null, at: number): number | null {
  if (!found || found.owner !== 0) return null;
  let until: unknown;
  try { until = (JSON.parse(found.text) as { until?: unknown })?.until; } catch { return null; }
  if (typeof until !== "number" || !Number.isFinite(until) || until <= at) return null;
  return Math.min(until, at + SWITCH_DRAIN_MAX_LEASE_MS);
}

export function followSwitchFile(drain: SwitchDrain, options: SwitchFileOptions = {}): () => void {
  const path = options.path ?? SWITCH_DRAIN_FILE;
  const now = options.now ?? Date.now;
  const read = options.read ?? readOwned;
  const look = () => {
    const at = now();
    const until = switchFileUntil(read(path), at);
    if (until !== null) drain.hold(CODE_SWITCH_HOLDER, until - at);
    else drain.release(CODE_SWITCH_HOLDER);
  };
  look();
  const every = options.every ?? ((run: () => void, ms: number) => {
    const timer = setInterval(run, ms);
    timer.unref?.();
    return { stop: () => clearInterval(timer) };
  });
  return every(look, SWITCH_FILE_EVERY_MS).stop;
}

export const switchDrain = createSwitchDrain({ log: (line) => console.log(`[switch] ${line}`) });

if (process.env.LATERDOG_CLOUD_ROLE === "home") followSwitchFile(switchDrain);
