export const HISTORY_READ_MODES = ["local", "compare", "object"] as const;
export type HistoryReadMode = (typeof HISTORY_READ_MODES)[number];

export interface HistoryChatRows {
  rows: ReadonlyArray<{ id: string; json: string }>;
  leaf: string | null;
}

export type HistoryReadOutcome = "local" | "object" | "pending" | "mismatch" | "fallback" | "kept";

export interface HistoryReadsOptions {
  objectChat(threadId: string): Promise<HistoryChatRows>;
  localChat(threadId: string): HistoryChatRows & { unsendable?: number };
  pending(threadId: string): boolean;
  settle(threadId: string): Promise<void>;
  cached(threadId: string): boolean;
  install(threadId: string, chat: HistoryChatRows): void;
  reconcile(threadId: string): void;
  localReady?(): boolean;
  budgetMs?: number;
  localReadyBudgetMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}

export interface HistoryReadsState {
  mode: HistoryReadMode;
  reads: number;
  fromObject: number;
  matched: number;
  mismatched: number;
  pending: number;
  fallbacks: number;
  kept: number;
  lastMismatch: { threadId: string; at: number; detail: string } | null;
  lastError: string | null;
  objectMs: { p50: number; p95: number; max: number; samples: number };
}

const LATENCY_SAMPLES = 500;
export const OBJECT_ONLY_BUDGET_MS = 3_000;
export const LOCAL_READY_BUDGET_MS = 300;

export function firstDifference(local: HistoryChatRows, remote: HistoryChatRows): string | null {
  const length = Math.max(local.rows.length, remote.rows.length);
  for (let index = 0; index < length; index += 1) {
    const mine = local.rows[index];
    const theirs = remote.rows[index];
    if (!mine) return `object has ${remote.rows.length - index} more message(s) from ${theirs!.id}`;
    if (!theirs) return `object is missing ${local.rows.length - index} message(s) from ${mine.id}`;
    if (mine.id !== theirs.id) return `message ${index + 1} is ${mine.id} here and ${theirs.id} in the object`;
    if (mine.json !== theirs.json) return `message ${mine.id} differs`;
  }
  const localLeaf = local.leaf ?? local.rows.at(-1)?.id ?? null;
  const remoteLeaf = remote.leaf ?? remote.rows.at(-1)?.id ?? null;
  return localLeaf === remoteLeaf ? null : `active branch ends at ${localLeaf} here and ${remoteLeaf} in the object`;
}

export class HistoryReads {
  private current: HistoryReadMode = "local";
  private readonly options: HistoryReadsOptions;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly inFlight = new Map<string, Promise<HistoryReadOutcome>>();
  private readonly latencies: number[] = [];
  private readonly counts = { reads: 0, fromObject: 0, matched: 0, mismatched: 0, pending: 0, fallbacks: 0, kept: 0 };
  private lastMismatch: HistoryReadsState["lastMismatch"] = null;
  private lastError: string | null = null;

  constructor(options: HistoryReadsOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
  }

  get mode(): HistoryReadMode {
    return this.current;
  }

  setMode(mode: HistoryReadMode): void {
    this.current = mode;
  }

  state(): HistoryReadsState {
    const sorted = [...this.latencies].sort((a, b) => a - b);
    const at = (q: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]! : 0;
    return {
      mode: this.current,
      ...this.counts,
      lastMismatch: this.lastMismatch,
      lastError: this.lastError,
      objectMs: { p50: at(0.5), p95: at(0.95), max: sorted.at(-1) ?? 0, samples: sorted.length },
    };
  }

  read(threadId: string): Promise<HistoryReadOutcome> {
    if (this.current === "local") return Promise.resolve("local");
    const held = this.inFlight.get(threadId);
    if (held) return held;
    const run = this.readChat(threadId).finally(() => this.inFlight.delete(threadId));
    this.inFlight.set(threadId, run);
    return run;
  }

  private async readChat(threadId: string): Promise<HistoryReadOutcome> {
    this.counts.reads += 1;
    const budget = this.options.localReady?.() === true
      ? this.options.localReadyBudgetMs ?? LOCAL_READY_BUDGET_MS
      : this.options.budgetMs ?? OBJECT_ONLY_BUDGET_MS;
    if (this.options.pending(threadId)) {
      await Promise.race([this.options.settle(threadId).catch(() => {}), new Promise((resolve) => setTimeout(resolve, Math.min(budget, 1_000)).unref?.())]);
      if (this.options.pending(threadId)) {
        this.counts.pending += 1;
        return "pending";
      }
    }
    const started = this.now();
    const fetching = Promise.resolve().then(() => this.options.objectChat(threadId));
    fetching.then(() => this.note(this.now() - started), () => {});
    let remote: HistoryChatRows;
    try {
      remote = await Promise.race([
        fetching,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`chat object took over ${budget} ms`)), budget).unref?.()),
      ]);
    } catch (error) {
      this.counts.fallbacks += 1;
      this.lastError = (error as Error).message;
      this.log(`[history-reads] ${threadId} served from the local copy: ${this.lastError}`);
      return "fallback";
    }
    if (this.current === "compare" && (this.options.localReady?.() ?? true)) {
      const local = this.options.localChat(threadId);
      if (local.unsendable) {
        this.counts.kept += 1;
        return "kept";
      }
      if (this.options.pending(threadId)) {
        this.counts.pending += 1;
        return "pending";
      }
      let difference = firstDifference(local, remote);
      if (difference) {
        if (!this.options.pending(threadId)) await this.options.settle(threadId).catch(() => {});
        if (this.options.pending(threadId)) {
          this.counts.pending += 1;
          return "pending";
        }
        try {
          remote = await this.options.objectChat(threadId);
          difference = firstDifference(this.options.localChat(threadId), remote);
        } catch (error) {
          this.lastError = (error as Error).message;
        }
        if (difference && this.options.pending(threadId)) {
          this.counts.pending += 1;
          return "pending";
        }
      }
      if (difference) {
        this.counts.mismatched += 1;
        this.lastMismatch = { threadId, at: this.now(), detail: difference };
        this.log(`[history-reads] ${threadId} differs from its chat object (${difference}); served from the local copy and copied again`);
        this.options.reconcile(threadId);
        return "mismatch";
      }
      this.counts.matched += 1;
    }
    if (!this.options.cached(threadId)) this.options.install(threadId, remote);
    this.counts.fromObject += 1;
    return "object";
  }

  private note(ms: number): void {
    this.latencies.push(ms);
    if (this.latencies.length > LATENCY_SAMPLES) this.latencies.shift();
  }
}
