import type { WireMessage } from "../../shared/wire.ts";

export const PULSE_STALL_MS = 10 * 60_000;
export const PULSE_SILENT_MS = 20 * 60_000;
export const PULSE_LONG_MS = 20 * 60_000;
export const PULSE_GAP_MS = 20 * 60_000;
export const PULSE_EVERY_MS = 60_000;
export const PULSE_LOOKBACK_MS = 24 * 60 * 60_000;

export interface PulseTimes {
  stallMs: number;
  silentMs: number;
  longMs: number;
  gapMs: number;
}

export const PULSE_TIMES: PulseTimes = { stallMs: PULSE_STALL_MS, silentMs: PULSE_SILENT_MS, longMs: PULSE_LONG_MS, gapMs: PULSE_GAP_MS };

export interface PulseHelper {
  id: string;
  label: string;
  startedAt: number;
  lastActivityAt: number;
}

export type PulseReason =
  | { kind: "stalled"; key: string; helper: PulseHelper; quietMs: number }
  | { kind: "quiet"; key: string; helper: PulseHelper; ranMs: number; silentMs: number };

export interface PulseMemory {
  lastAt?: number;
  fired: ReadonlySet<string>;
}

const minutes = (ms: number): number => Math.max(1, Math.round(ms / 60_000));

export function pulseDue(helpers: readonly PulseHelper[], heardAt: number | undefined, now: number, memory: PulseMemory, times: PulseTimes = PULSE_TIMES): PulseReason | null {
  if (!helpers.length) return null;
  if (memory.lastAt !== undefined && now - memory.lastAt < times.gapMs) return null;
  const byQuiet = [...helpers].sort((a, b) => a.lastActivityAt - b.lastActivityAt);
  for (const helper of byQuiet) {
    const quietMs = now - helper.lastActivityAt;
    if (quietMs < times.stallMs) continue;
    const key = `stalled:${helper.id}:${helper.lastActivityAt}`;
    if (memory.fired.has(key)) continue;
    if (heardAt !== undefined && heardAt >= helper.lastActivityAt + times.stallMs) continue;
    return { kind: "stalled", key, helper, quietMs };
  }
  const moving = helpers.filter(helper => now - helper.lastActivityAt < times.stallMs);
  const longest = moving.sort((a, b) => a.startedAt - b.startedAt)[0];
  if (!longest || now - longest.startedAt < times.longMs) return null;
  const silentSince = heardAt ?? longest.startedAt;
  if (now - silentSince < times.silentMs) return null;
  const key = `quiet:${silentSince}`;
  if (memory.fired.has(key)) return null;
  return { kind: "quiet", key, helper: longest, ranMs: now - longest.startedAt, silentMs: now - silentSince };
}

export function helperPulsePrompt(reason: PulseReason): string {
  const what = reason.kind === "stalled"
    ? `your helper "${reason.helper.label}" has done nothing for ${minutes(reason.quietMs)} minutes`
    : `your helper "${reason.helper.label}" has been working for ${minutes(reason.ranMs)} minutes and the person has not heard from you for ${minutes(reason.silentMs)}`;
  return `[later.dog note, not typed by the person: ${what}. Call check_helpers and look where the work writes its progress, then tell the person in one short line where things stand or what is stuck, saying what you checked. If it has stalled and you can fix it, do. Do not wait for the helper in this turn.]`;
}

export function lastHeardAt(path: readonly WireMessage[]): number | undefined {
  return path.findLast(message => message.role === "bot" && message.kind === "text" && (Boolean(message.text?.trim()) || Boolean(message.attachments?.length)))?.at;
}

export interface HelperPulseHost {
  chats(): Iterable<{ botId: string; threadId: string }>;
  helpers(threadId: string): PulseHelper[];
  heardAt(threadId: string): number | undefined;
  ready(botId: string, threadId: string): boolean;
  deliver(botId: string, threadId: string, prompt: string): Promise<unknown>;
  now?(): number;
  log?(line: string): void;
}

export interface HelperPulseOptions {
  times?: Partial<PulseTimes>;
  everyMs?: number;
  ready?: Promise<unknown>;
}

const reasonOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function createHelperPulse(host: HelperPulseHost, options: HelperPulseOptions = {}) {
  const times: PulseTimes = { ...PULSE_TIMES, ...options.times };
  const now = host.now ?? Date.now;
  const log = host.log ?? (() => {});
  const memory = new Map<string, { lastAt?: number; fired: Set<string> }>();
  const delivering = new Set<string>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let started = false;

  const check = (botId: string, threadId: string): PulseReason | null => {
    if (delivering.has(threadId)) return null;
    const helpers = host.helpers(threadId);
    if (!helpers.length) {
      memory.delete(threadId);
      return null;
    }
    const at = now();
    const kept = memory.get(threadId) ?? { fired: new Set<string>() };
    const reason = pulseDue(helpers, host.heardAt(threadId), at, kept, times);
    if (!reason || !host.ready(botId, threadId)) return null;
    kept.lastAt = at;
    kept.fired.add(reason.key);
    memory.set(threadId, kept);
    delivering.add(threadId);
    log(`${threadId} checking in (${reason.kind}: "${reason.helper.label}")`);
    void Promise.resolve().then(() => host.deliver(botId, threadId, helperPulsePrompt(reason))).catch((error: unknown) => {
      kept.fired.delete(reason.key);
      log(`${threadId} could not check in: ${reasonOf(error)}`);
    }).finally(() => delivering.delete(threadId));
    return reason;
  };

  return {
    sweep(): Array<{ threadId: string; reason: PulseReason }> {
      const pulsed: Array<{ threadId: string; reason: PulseReason }> = [];
      for (const { botId, threadId } of host.chats()) {
        try {
          const reason = check(botId, threadId);
          if (reason) pulsed.push({ threadId, reason });
        } catch (error) {
          log(`${threadId} could not be checked: ${reasonOf(error)}`);
        }
      }
      return pulsed;
    },
    start(): void {
      if (started) return;
      started = true;
      const begin = () => {
        if (!started || timer) return;
        timer = setInterval(() => { this.sweep(); }, options.everyMs ?? PULSE_EVERY_MS);
        timer.unref?.();
      };
      if (options.ready) void options.ready.then(begin, begin);
      else begin();
    },
    stop(): void {
      started = false;
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
