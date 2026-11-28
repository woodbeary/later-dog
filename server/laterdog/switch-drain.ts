import { Session } from "node:inspector/promises";
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";

export const SWITCH_DRAIN_FILE = "/run/laterdog-switch-drain.json";
export const SWITCH_FILE_EVERY_MS = 1_000;
export const SWITCH_DRAIN_MAX_LEASE_MS = 60_000;
export const CODE_SWITCH_HOLDER = "code switch";
export const START_PROFILE_MS = 30_000;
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

interface ProfileNode {
  id: number;
  callFrame: { functionName: string; url: string; lineNumber: number };
  children?: number[];
}

export interface CpuProfile {
  nodes: ProfileNode[];
  samples?: number[];
  timeDeltas?: number[];
}

const RUNTIME_FRAMES = new Set(["(idle)", "(program)", "(garbage collector)", "(root)"]);

function frameName(node: ProfileNode): string {
  const { functionName, url, lineNumber } = node.callFrame;
  const where = url ? `${basename(url)}:${lineNumber + 1}` : "native";
  return `${functionName || "(anonymous)"} ${where}`;
}

export function summarizeProfile(profile: CpuProfile, top = 5): { busyMs: number; gcMs: number; hot: { frame: string; ms: number; via: string[] }[] } {
  const byId = new Map(profile.nodes.map((node) => [node.id, node]));
  const parent = new Map<number, number>();
  for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
  const self = new Map<number, number>();
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  for (let i = 0; i < samples.length; i += 1) {
    const us = Math.max(0, deltas[i + 1] ?? 0);
    self.set(samples[i]!, (self.get(samples[i]!) ?? 0) + us);
  }
  let busyUs = 0;
  let gcUs = 0;
  const byFrame = new Map<string, { us: number; via: Map<string, number> }>();
  for (const [id, us] of self) {
    const node = byId.get(id);
    if (!node) continue;
    const name = node.callFrame.functionName;
    if (name === "(garbage collector)") gcUs += us;
    if (RUNTIME_FRAMES.has(name)) continue;
    busyUs += us;
    const frame = frameName(node);
    const entry = byFrame.get(frame) ?? { us: 0, via: new Map<string, number>() };
    entry.us += us;
    const chain: string[] = [];
    for (let up = parent.get(id); up !== undefined && chain.length < 4; up = parent.get(up)) {
      const caller = byId.get(up);
      if (!caller || RUNTIME_FRAMES.has(caller.callFrame.functionName)) break;
      chain.push(frameName(caller));
    }
    const key = chain.join(" < ");
    entry.via.set(key, (entry.via.get(key) ?? 0) + us);
    byFrame.set(frame, entry);
  }
  const hot = [...byFrame.entries()]
    .sort((a, b) => b[1].us - a[1].us)
    .slice(0, top)
    .map(([frame, entry]) => {
      const via = [...entry.via.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
      return { frame, ms: Math.round(entry.us / 1000), via: via ? via.split(" < ") : [] };
    });
  return { busyMs: Math.round(busyUs / 1000), gcMs: Math.round(gcUs / 1000), hot };
}

export function startProfileLine(summary: ReturnType<typeof summarizeProfile>, forMs: number): string {
  const hot = summary.hot.map((entry) => `${entry.frame} ${entry.ms} ms${entry.via.length ? ` via ${entry.via.join(" < ")}` : ""}`).join("; ");
  return `start profile: first ${Math.round(forMs / 1000)} s after start, main thread busy ${summary.busyMs} ms, garbage collection ${summary.gcMs} ms; most time in: ${hot || "nothing"}`;
}

export async function profileStart(options: { forMs?: number; log: (line: string) => void }): Promise<void> {
  const forMs = options.forMs ?? START_PROFILE_MS;
  const session = new Session();
  try {
    session.connect();
    await session.post("Profiler.enable");
    await session.post("Profiler.setSamplingInterval", { interval: 1_000 });
    await session.post("Profiler.start");
    await new Promise<void>((resolve) => { const timer = setTimeout(resolve, forMs); timer.unref?.(); });
    const { profile } = await session.post("Profiler.stop") as { profile: CpuProfile };
    options.log(startProfileLine(summarizeProfile(profile), forMs));
  } catch (error) {
    options.log(`start profile could not run: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    try { session.disconnect(); } catch {}
  }
}

export const switchDrain = createSwitchDrain({ log: (line) => console.log(`[switch] ${line}`) });

if (process.env.LATERDOG_CLOUD_ROLE === "home") {
  followSwitchFile(switchDrain);
  void profileStart({ log: (line) => console.log(line) });
}
