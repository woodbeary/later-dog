import type { CompactionEvent } from "../../shared/runtime-events.ts";
import type { IdleCompaction } from "./idle-compaction.ts";
import { codexCompactionEvent } from "./native-compaction.ts";

export const CODEX_IDLE_COMPACT_LIMIT_MS = 10 * 60_000;
export const CODEX_IDLE_COMPACT_STOP_MS = 5_000;

export interface CodexTokenTotal {
  input: number;
  output: number;
  cachedInput: number;
}

export interface CodexRestingSession {
  session: string;
  total?: CodexTokenTotal;
  contextTokens?: number;
  request(method: string, params: unknown, timeoutMs: number): Promise<unknown>;
  refused(error: unknown): boolean;
  report(event: CompactionEvent): void;
}

export interface CodexIdleResult {
  outcome: IdleCompaction;
  engineFree: boolean;
  nativeTurnId?: string;
  total?: CodexTokenTotal;
  contextTokens?: number;
}

export interface CodexIdleRun {
  receive(message: { method?: unknown; params?: any }): void;
  engineClosed(): void;
  stop(why: string): void;
  done: Promise<CodexIdleResult>;
}

export function codexIdleCompactionLimits(env: Record<string, string | undefined> = process.env): { limitMs: number; stopMs: number } {
  const read = (raw: string | undefined, fallback: number) => Number(raw) > 0 ? Number(raw) : fallback;
  return {
    limitMs: read(env.LATERDOG_CODEX_IDLE_COMPACT_LIMIT_MS, CODEX_IDLE_COMPACT_LIMIT_MS),
    stopMs: read(env.FAKE_CODEX_INTERRUPT_GRACE_MS, CODEX_IDLE_COMPACT_STOP_MS),
  };
}

const count = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

export function startCodexIdleCompaction(
  resting: CodexRestingSession,
  signal: AbortSignal,
  { limitMs, stopMs } = codexIdleCompactionLimits(),
): CodexIdleRun {
  let turnId: string | undefined;
  let started = false;
  let compacted = false;
  let finished = false;
  let stopping: string | undefined;
  let askedToStop = false;
  let interrupted = false;
  let failure: string | undefined;
  let total: CodexTokenTotal | undefined;
  let contextTokens: number | undefined;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  let resolve!: (result: CodexIdleResult) => void;
  const done = new Promise<CodexIdleResult>((settle) => { resolve = settle; });

  const spent = () => {
    if (!total || !resting.total) return undefined;
    const used = {
      input: Math.max(0, total.input - resting.total.input),
      output: Math.max(0, total.output - resting.total.output),
      cachedInput: Math.max(0, total.cachedInput - resting.total.cachedInput),
    };
    return used.input || used.output ? used : undefined;
  };

  const outcome = (why: string | undefined): IdleCompaction => {
    const usage = spent();
    const paid = usage ? { usage } : {};
    if (compacted) return { kind: "compacted", preTokens: resting.contextTokens, postTokens: contextTokens, costUsd: null, ...paid };
    const reason = stopping ?? why;
    return reason ? { kind: "failed", why: reason, ...paid } : { kind: "skipped", why: "the engine found nothing to compact", ...paid };
  };

  const finish = (engineFree: boolean, why?: string) => {
    if (finished) return;
    finished = true;
    clearTimeout(limit);
    clearTimeout(stopTimer);
    signal.removeEventListener("abort", aborted);
    const result = outcome(why);
    if (started && !compacted) {
      resting.report(askedToStop
        ? { type: "session.compacted", ok: true, skipped: true, trigger: "auto" }
        : { type: "session.compacted", ok: false, trigger: "auto", error: result.kind === "failed" ? result.why : "the engine did not compact the chat" });
    }
    resolve({ outcome: result, engineFree, nativeTurnId: turnId, total, contextTokens });
  };

  const interrupt = () => {
    if (!stopping || !turnId || interrupted || compacted || finished) return;
    interrupted = true;
    void resting.request("turn/interrupt", { threadId: resting.session, turnId }, stopMs).catch(() => {});
  };

  const stop = (why: string, asked = true) => {
    if (finished || stopping) return;
    stopping = why;
    askedToStop = asked;
    stopTimer = setTimeout(() => finish(false), stopMs);
    interrupt();
  };

  const aborted = () => stop("stopped");
  const limit = setTimeout(() => stop(`the engine did not finish within ${Math.round(limitMs / 1000)} s`, false), limitMs);
  limit.unref?.();
  signal.addEventListener("abort", aborted, { once: true });

  void resting.request("thread/compact/start", { threadId: resting.session }, limitMs).catch((error: unknown) => {
    if (!turnId) finish(resting.refused(error), error instanceof Error ? error.message : String(error));
  });

  return {
    done,
    stop,
    engineClosed: () => finish(false, "the engine closed"),
    receive(message) {
      const params = message.params ?? {};
      if (finished || params.threadId !== resting.session) return;
      if (message.method === "turn/started") {
        turnId ??= params.turn?.id;
        interrupt();
        return;
      }
      if (!turnId) return;
      if (message.method === "turn/completed") {
        if (params.turn?.id !== turnId) return;
        const status = params.turn.status;
        finish(true, status === "completed" ? undefined : failure ?? params.turn.error?.message ?? "the engine could not compact the chat");
        return;
      }
      if (params.turnId !== turnId) return;
      if (message.method === "error") {
        if (params.willRetry !== true) failure = params.error?.message ?? params.message;
      } else if (message.method === "thread/tokenUsage/updated") {
        const all = params.tokenUsage?.total;
        if (all) total = { input: count(all.inputTokens), output: count(all.outputTokens), cachedInput: count(all.cachedInputTokens) };
        const last = params.tokenUsage?.last;
        contextTokens = count(last?.inputTokens) || count(last?.totalTokens) || contextTokens;
      } else if (message.method === "item/started") {
        const event = codexCompactionEvent("started", params.item);
        if (!event) return;
        started = true;
        resting.report(event);
      } else if (message.method === "item/completed") {
        const event = codexCompactionEvent("completed", params.item);
        if (!event || event.type !== "session.compacted") return;
        compacted = true;
        resting.report({ ...event, preTokens: resting.contextTokens, postTokens: contextTokens });
      }
    },
  };
}
