import { Session } from "node:inspector/promises";
import { frameName, RUNTIME_FRAMES, summarizeProfile, type CpuProfile, type ProfileNode } from "./switch-drain.ts";

export const HOLD_PROFILE_TRIGGER_MS = 500;
export const HOLD_PROFILE_WINDOW_MS = 45_000;
export const HOLD_PROFILE_COOL_MS = 10 * 60_000;
export const HOLD_STRETCH_MS = 300;
export const HOLD_SAMPLE_US = 2_000;
const SHOWN_STRETCHES = 6;

export interface BusyStretch { atMs: number; ms: number; within: { frame: string; ms: number }[]; self: { frame: string; ms: number }[] }

export function busyStretches(profile: CpuProfile, minMs = HOLD_STRETCH_MS, top = 8): BusyStretch[] {
  const byId = new Map<number, ProfileNode>(profile.nodes.map((node) => [node.id, node]));
  const parent = new Map<number, number>();
  for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  const spent = (i: number) => Math.max(0, deltas[i + 1] ?? 0);
  const idle = (i: number) => byId.get(samples[i]!)?.callFrame.functionName === "(idle)";
  const found: BusyStretch[] = [];
  let at = 0;
  let from = -1;
  let fromUs = 0;
  let us = 0;
  const close = (to: number) => {
    if (from === -1 || us < minMs * 1000) { from = -1; return; }
    const inclusive = new Map<string, number>();
    const self = new Map<string, number>();
    for (let i = from; i < to; i += 1) {
      const leaf = byId.get(samples[i]!);
      if (leaf && !RUNTIME_FRAMES.has(leaf.callFrame.functionName)) self.set(frameName(leaf), (self.get(frameName(leaf)) ?? 0) + spent(i));
      const seen = new Set<string>();
      for (let id: number | undefined = samples[i]; id !== undefined; id = parent.get(id)) {
        const node = byId.get(id);
        if (!node || RUNTIME_FRAMES.has(node.callFrame.functionName)) continue;
        seen.add(frameName(node));
      }
      for (const frame of seen) inclusive.set(frame, (inclusive.get(frame) ?? 0) + spent(i));
    }
    const rank = (map: Map<string, number>, count: number) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, count).map(([frame, frameUs]) => ({ frame, ms: Math.round(frameUs / 1000) }));
    found.push({ atMs: Math.round(fromUs / 1000), ms: Math.round(us / 1000), within: rank(inclusive, top), self: rank(self, 4) });
    from = -1;
  };
  for (let i = 0; i < samples.length; i += 1) {
    at += Math.max(0, deltas[i] ?? 0);
    if (idle(i)) { close(i); continue; }
    if (from === -1) { from = i; fromUs = at; us = 0; }
    us += spent(i);
  }
  close(samples.length);
  return found;
}

export function holdProfileLines(profile: CpuProfile, startedAt: number, windowMs: number): string[] {
  const summary = summarizeProfile(profile, 6);
  const stretches = busyStretches(profile).sort((a, b) => b.ms - a.ms).slice(0, SHOWN_STRETCHES).sort((a, b) => a.atMs - b.atMs);
  const hot = summary.hot.map((entry) => `${entry.frame} ${entry.ms} ms${entry.via.length ? ` via ${entry.via.slice(0, 3).join(" < ")}` : ""}`).join("; ");
  const lines = [`hold profile: ${Math.round(windowMs / 1000)} s from ${new Date(startedAt).toISOString()}, main thread busy ${summary.busyMs} ms, garbage collection ${summary.gcMs} ms; most time in: ${hot || "nothing"}`];
  for (const stretch of stretches) {
    lines.push(`hold profile: busy ${stretch.ms} ms at ${new Date(startedAt + stretch.atMs).toISOString()}, inside: ${stretch.within.map((entry) => `${entry.frame} ${entry.ms} ms`).join(", ")}; itself: ${stretch.self.map((entry) => `${entry.frame} ${entry.ms} ms`).join(", ")}`);
  }
  return lines;
}

export async function recordProfile(ms: number, sampleUs = HOLD_SAMPLE_US): Promise<CpuProfile> {
  const session = new Session();
  session.connect();
  try {
    await session.post("Profiler.enable");
    await session.post("Profiler.setSamplingInterval", { interval: sampleUs });
    await session.post("Profiler.start");
    await new Promise<void>((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });
    const { profile } = await session.post("Profiler.stop") as { profile: CpuProfile };
    return profile;
  } finally {
    try { await session.post("Profiler.disable"); } catch {}
    try { session.disconnect(); } catch {}
  }
}

export interface HoldProfilerOptions {
  log: (line: string) => void;
  record?: (ms: number) => Promise<CpuProfile>;
  now?: () => number;
  triggerMs?: number;
  windowMs?: number;
  coolMs?: number;
}

export function createHoldProfiler(options: HoldProfilerOptions) {
  const record = options.record ?? recordProfile;
  const now = options.now ?? Date.now;
  const triggerMs = options.triggerMs ?? HOLD_PROFILE_TRIGGER_MS;
  const windowMs = options.windowMs ?? HOLD_PROFILE_WINDOW_MS;
  const coolMs = options.coolMs ?? HOLD_PROFILE_COOL_MS;
  let running = false;
  let lastAt = Number.NEGATIVE_INFINITY;
  let windows = 0;
  const heard = (line: string): boolean => {
    const held = Number(/event loop held (\d+) ms/.exec(line)?.[1] ?? 0);
    if (held < triggerMs || running || now() - lastAt < coolMs) return false;
    running = true;
    lastAt = now();
    const startedAt = now();
    void record(windowMs).then(
      (profile) => { windows += 1; for (const text of holdProfileLines(profile, startedAt, windowMs)) options.log(text); },
      (error: unknown) => options.log(`hold profile could not run: ${error instanceof Error ? error.message : String(error)}`),
    ).finally(() => { running = false; lastAt = now(); });
    return true;
  };
  return { heard, windows: () => windows, running: () => running };
}
