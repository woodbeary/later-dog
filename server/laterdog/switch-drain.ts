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

export interface ProfileNode {
  id: number;
  callFrame: { functionName: string; url: string; lineNumber: number };
  children?: number[];
}

export interface CpuProfile {
  nodes: ProfileNode[];
  samples?: number[];
  timeDeltas?: number[];
}

export const RUNTIME_FRAMES = new Set(["(idle)", "(program)", "(garbage collector)", "(root)"]);

export function frameName(node: ProfileNode): string {
  const { functionName, url, lineNumber } = node.callFrame;
  const where = url ? `${basename(url)}:${lineNumber + 1}` : "native";
  return `${functionName || "(anonymous)"} ${where}`;
}

export interface ProfileSummary {
  busyMs: number;
  gcMs: number;
  hot: { frame: string; ms: number; via: string[] }[];
}

export interface ProfileStretch {
  atMs: number;
  ms: number;
  within: { frame: string; ms: number }[];
}

function profileIndex(profile: CpuProfile) {
  const byId = new Map(profile.nodes.map((node) => [node.id, node]));
  const parent = new Map<number, number>();
  for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  const spent = (i: number) => Math.max(0, deltas[i + 1] ?? 0);
  const busy = (i: number) => {
    const node = byId.get(samples[i]!);
    return Boolean(node) && node!.callFrame.functionName !== "(idle)";
  };
  return { byId, parent, samples, deltas, spent, busy };
}

export function summarizeProfile(profile: CpuProfile, top = 5): ProfileSummary {
  const { byId, parent, samples, spent } = profileIndex(profile);
  const self = new Map<number, number>();
  for (let i = 0; i < samples.length; i += 1) self.set(samples[i]!, (self.get(samples[i]!) ?? 0) + spent(i));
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

export function longestStretch(profile: CpuProfile, top = 8): ProfileStretch | null {
  const { byId, parent, samples, deltas, spent, busy } = profileIndex(profile);
  let at = 0;
  let best: { from: number; to: number; us: number; atUs: number } | null = null;
  let from = -1;
  let us = 0;
  let startUs = 0;
  for (let i = 0; i <= samples.length; i += 1) {
    if (i < samples.length) at += Math.max(0, deltas[i] ?? 0);
    if (i < samples.length && busy(i)) {
      if (from === -1) { from = i; us = 0; startUs = at; }
      us += spent(i);
      continue;
    }
    if (from !== -1 && (!best || us > best.us)) best = { from, to: i, us, atUs: startUs };
    from = -1;
  }
  if (!best) return null;
  const inclusive = new Map<string, number>();
  for (let i = best.from; i < best.to; i += 1) {
    const seen = new Set<string>();
    for (let id: number | undefined = samples[i]; id !== undefined; id = parent.get(id)) {
      const node = byId.get(id);
      if (!node || RUNTIME_FRAMES.has(node.callFrame.functionName) || !node.callFrame.url) continue;
      seen.add(frameName(node));
    }
    for (const frame of seen) inclusive.set(frame, (inclusive.get(frame) ?? 0) + spent(i));
  }
  const within = [...inclusive.entries()].sort((a, b) => b[1] - a[1]).slice(0, top).map(([frame, spentUs]) => ({ frame, ms: Math.round(spentUs / 1000) }));
  return { atMs: Math.round(best.atUs / 1000), ms: Math.round(best.us / 1000), within };
}

export function startProfileLine(summary: ProfileSummary, forMs: number, stretch: ProfileStretch | null = null): string {
  const hot = summary.hot.map((entry) => `${entry.frame} ${entry.ms} ms${entry.via.length ? ` via ${entry.via.join(" < ")}` : ""}`).join("; ");
  const longest = stretch ? `; longest hold ${stretch.ms} ms at ${(stretch.atMs / 1000).toFixed(1)} s, inside: ${stretch.within.map((entry) => `${entry.frame} ${entry.ms} ms`).join(", ")}` : "";
  return `start profile: first ${Math.round(forMs / 1000)} s after start, main thread busy ${summary.busyMs} ms, garbage collection ${summary.gcMs} ms; most time in: ${hot || "nothing"}${longest}`;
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
    options.log(startProfileLine(summarizeProfile(profile), forMs, longestStretch(profile)));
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
