import { noteDiagnostic, type DiagnosticDetails, type DiagnosticFields } from "./diagnostics-journal.ts";

export const SNAPSHOT_WAIT_MS = 30_000;

export interface EarlySnapshot<T> {
  claim(signal?: AbortSignal): Promise<T | null>;
  abandon(): void;
}

export function earlySnapshot<T>(take: () => Promise<T | null>, release: (value: T) => void): EarlySnapshot<T> {
  const pending = take().catch(() => null);
  let settled = false;
  let released = false;
  const drop = () => {
    if (released) return;
    released = true;
    void pending.then((value) => { if (value) release(value); });
  };
  return {
    claim(signal?: AbortSignal) {
      if (signal?.aborted) {
        settled = true;
        drop();
        return Promise.resolve(null);
      }
      if (!signal) {
        settled = true;
        return pending;
      }
      return new Promise<T | null>((resolve) => {
        let done = false;
        const onAbort = () => {
          if (done) return;
          done = true;
          settled = true;
          drop();
          resolve(null);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        void pending.then((value) => {
          signal.removeEventListener("abort", onAbort);
          if (done) return;
          done = true;
          settled = true;
          resolve(value);
        });
      });
    },
    abandon() {
      if (settled) return;
      settled = true;
      drop();
    },
  };
}

export async function waitForSnapshot<T>(
  snapshot: EarlySnapshot<T>,
  signal: AbortSignal | undefined,
  timeoutMs = SNAPSHOT_WAIT_MS,
): Promise<T | null> {
  if (signal?.aborted) {
    snapshot.abandon();
    return null;
  }
  const wait = new AbortController();
  const onAbort = () => wait.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = timeoutMs > 0 ? setTimeout(() => wait.abort(), timeoutMs) : undefined;
  timer?.unref?.();
  try {
    return await snapshot.claim(wait.signal);
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export type SetupCancellationAction = "ignore" | "stopped" | "error";

export function classifySetupCancellation(input: {
  ownsLatestGeneration: boolean;
  explicitlyStopped: boolean;
  reloading: boolean;
}): SetupCancellationAction {
  if (!input.ownsLatestGeneration || input.reloading) return "ignore";
  return input.explicitlyStopped ? "stopped" : "error";
}

const PHASE_FIELDS = 23;

export function phaseField(phase: string): string {
  const name = phase.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return (/^[A-Za-z]/.test(name) ? name : `p_${name}`).slice(0, 32);
}

export function phasesKind(name: string): string {
  return `timing.${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`;
}

export function createTurnPhases(options: { log: (line: string) => void; now?: () => number; name?: string; note?: (kind: string, details: DiagnosticDetails) => void }) {
  const now = options.now ?? Date.now;
  const note = options.note ?? noteDiagnostic;
  const kind = phasesKind(options.name ?? "turn start");
  const turns = new Map<string, { token?: string; began: number; last: number; parts: string[]; seconds: Map<string, number> }>();
  return {
    begin(threadId: string, token?: string): void {
      const at = now();
      turns.set(threadId, { token, began: at, last: at, parts: [], seconds: new Map() });
      if (turns.size > 200) turns.delete(turns.keys().next().value!);
    },
    mark(threadId: string, phase: string, token?: string): void {
      const turn = turns.get(threadId);
      if (!turn || (token !== undefined && turn.token !== token)) return;
      const at = now();
      turn.parts.push(`${phase} ${((at - turn.last) / 1000).toFixed(1)} s`);
      const field = phaseField(phase);
      if (turn.seconds.has(field) || turn.seconds.size < PHASE_FIELDS) turn.seconds.set(field, (turn.seconds.get(field) ?? 0) + (at - turn.last) / 1000);
      turn.last = at;
    },
    drop(threadId: string, token?: string): void {
      const turn = turns.get(threadId);
      if (!turn || (token !== undefined && turn.token !== token)) return;
      turns.delete(threadId);
    },
    current(): string {
      return [...turns].map(([threadId, turn]) => `${threadId.slice(0, 8)} after ${turn.parts.at(-1)?.replace(/ [0-9.]+ s$/, "") ?? "start"}`).join(", ") || "no turn starting";
    },
    end(threadId: string, phase: string, token?: string): void {
      const turn = turns.get(threadId);
      if (!turn || (token !== undefined && turn.token !== token)) return;
      this.mark(threadId, phase, token);
      turns.delete(threadId);
      options.log(`${options.name ?? "turn phases"} ${threadId.slice(0, 8)}: ${turn.parts.join(", ")}`);
      const fields: DiagnosticFields = Object.fromEntries([...turn.seconds].map(([field, seconds]) => [field, Math.round(seconds * 10) / 10]));
      note(kind, { threadId, fields: { ...fields, total: Math.round((turn.last - turn.began) / 100) / 10 } });
    },
  };
}
