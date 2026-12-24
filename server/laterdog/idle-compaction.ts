export const IDLE_COMPACT_COMMAND = "/compact";
export const IDLE_COMPACT_AFTER_MS = 4 * 60_000;
export const IDLE_COMPACT_FULL = 0.8;
export const IDLE_COMPACT_SMALLEST = 50_000;
export const IDLE_COMPACT_AGAIN_MS = 60 * 60_000;
export const IDLE_COMPACT_LIMIT_MS = 15 * 60_000;
export const IDLE_COMPACT_WAITING = 500;
export const IDLE_COMPACT_TICK_MS = 30_000;

export interface IdleUsage {
  input: number;
  output: number;
  cachedInput?: number;
}

export type IdleCompaction =
  | { kind: "compacted"; preTokens?: number; postTokens?: number; costUsd?: number | null; usage?: IdleUsage }
  | { kind: "skipped"; why: string; usage?: IdleUsage }
  | { kind: "failed"; why: string; usage?: IdleUsage };

export interface IdleChatFacts {
  tokens?: number;
  fullAt?: number;
}

export interface IdleCompactionSettings {
  off: boolean;
  afterMs: number;
  full: number;
  tickMs: number;
}

const positive = (value: number | undefined): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

export function idleCompactionSettings(env: Record<string, string | undefined> = process.env): IdleCompactionSettings {
  const off = /^(off|0|false|no)$/i.test(env.LATERDOG_IDLE_COMPACTION?.trim() ?? "");
  const afterMs = Number(env.LATERDOG_IDLE_COMPACT_AFTER_MS);
  const full = Number(env.LATERDOG_IDLE_COMPACT_FULL);
  const tickMs = Number(env.LATERDOG_IDLE_COMPACT_TICK_MS);
  return {
    tickMs: positive(tickMs) ? Math.max(1_000, tickMs) : IDLE_COMPACT_TICK_MS,
    off,
    afterMs: positive(afterMs) ? Math.max(1_000, afterMs) : IDLE_COMPACT_AFTER_MS,
    full: positive(full) && full < 1 ? full : IDLE_COMPACT_FULL,
  };
}

export function nearlyFull(facts: IdleChatFacts | undefined, full = IDLE_COMPACT_FULL): boolean {
  if (!facts || !positive(facts.tokens) || !positive(facts.fullAt)) return false;
  return facts.tokens >= IDLE_COMPACT_SMALLEST && facts.tokens >= facts.fullAt * full;
}

export function idleCompactionLine(threadId: string, outcome: IdleCompaction, ms: number): string {
  const took = `${Math.round(ms / 1000)} s`;
  if (outcome.kind !== "compacted") return `[idle-compaction] ${threadId.slice(0, 8)} ${outcome.kind}: ${outcome.why} (${took})`;
  const size = (tokens: number | undefined) => tokens === undefined ? "?" : `${Math.round(tokens / 1000)}K`;
  return `[idle-compaction] ${threadId.slice(0, 8)} compacted while idle: ${size(outcome.preTokens)} -> ${size(outcome.postTokens)} tokens in ${took}`;
}

export interface IdleCompactionDeps {
  facts(botId: string, threadId: string): Promise<IdleChatFacts | undefined>;
  free(botId: string, threadId: string): boolean;
  compact(botId: string, threadId: string): Promise<void>;
  log?(line: string): void;
  settings?: IdleCompactionSettings;
  now?: () => number;
  limitMs?: number;
}

interface Waiting {
  botId: string;
  due: number;
}

export class IdleCompactions {
  readonly #deps: IdleCompactionDeps;
  readonly #settings: IdleCompactionSettings;
  readonly #now: () => number;
  readonly #waiting = new Map<string, Waiting>();
  readonly #done = new Map<string, number>();
  #running: string | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: IdleCompactionDeps) {
    this.#deps = deps;
    this.#settings = deps.settings ?? idleCompactionSettings();
    this.#now = deps.now ?? Date.now;
  }

  get running(): string | null {
    return this.#running;
  }

  waiting(): string[] {
    return [...this.#waiting.keys()];
  }

  ended(botId: string, threadId: string): void {
    if (this.#settings.off || this.#running === threadId) return;
    this.#waiting.delete(threadId);
    this.#waiting.set(threadId, { botId, due: this.#now() + this.#settings.afterMs });
    while (this.#waiting.size > IDLE_COMPACT_WAITING) this.#waiting.delete(this.#waiting.keys().next().value!);
  }

  started(threadId: string): void {
    if (this.#running !== threadId) this.#waiting.delete(threadId);
  }

  forget(threadId: string): void {
    this.#waiting.delete(threadId);
    this.#done.delete(threadId);
  }

  async tick(): Promise<string | undefined> {
    if (this.#settings.off || this.#running) return undefined;
    const now = this.#now();
    const due = [...this.#waiting].filter(([, entry]) => entry.due <= now).sort((a, b) => a[1].due - b[1].due);
    for (const [threadId, { botId }] of due) {
      if (this.#running) return undefined;
      if (!this.#deps.free(botId, threadId)) {
        this.#waiting.set(threadId, { botId, due: now + this.#settings.afterMs });
        continue;
      }
      const last = this.#done.get(threadId);
      if (last !== undefined && now - last < IDLE_COMPACT_AGAIN_MS) {
        this.#waiting.delete(threadId);
        continue;
      }
      const facts = await this.#deps.facts(botId, threadId).catch(() => undefined);
      if (!this.#waiting.has(threadId) || this.#running) continue;
      if (!nearlyFull(facts, this.#settings.full)) {
        this.#waiting.delete(threadId);
        continue;
      }
      if (!this.#deps.free(botId, threadId)) continue;
      this.#waiting.delete(threadId);
      this.#done.set(threadId, now);
      while (this.#done.size > IDLE_COMPACT_WAITING) this.#done.delete(this.#done.keys().next().value!);
      this.#running = threadId;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.#deps.compact(botId, threadId),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, this.#deps.limitMs ?? IDLE_COMPACT_LIMIT_MS); timer.unref?.(); }),
        ]);
      } catch (error) {
        this.#deps.log?.(`[idle-compaction] ${threadId.slice(0, 8)} could not start: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (timer) clearTimeout(timer);
        this.#running = null;
      }
      return threadId;
    }
    return undefined;
  }

  start(everyMs = this.#settings.tickMs): void {
    if (this.#timer || this.#settings.off) return;
    this.#timer = setInterval(() => { void this.tick(); }, everyMs);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }
}

export interface IdleEngine {
  compactIdle?(threadId: string, signal: AbortSignal): Promise<IdleCompaction>;
}

export async function compactIdleChat(engine: IdleEngine, threadId: string, signal: AbortSignal, now: () => number = Date.now): Promise<{ outcome: IdleCompaction; ms: number }> {
  const started = now();
  if (!engine.compactIdle) return { outcome: { kind: "skipped", why: "this engine has no compaction of its own to call" }, ms: 0 };
  const outcome = await engine.compactIdle(threadId, signal).catch((error: unknown): IdleCompaction =>
    ({ kind: "failed", why: error instanceof Error ? error.message : String(error) }));
  return { outcome, ms: now() - started };
}
