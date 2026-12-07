import { noteDiagnostic, type DiagnosticDetails, type DiagnosticFields } from "./diagnostics-journal.ts";

export interface EarlySnapshot<T> {
  claim(): Promise<T | null>;
  abandon(): void;
}

export function earlySnapshot<T>(take: () => Promise<T | null>, release: (value: T) => void): EarlySnapshot<T> {
  const pending = take().catch(() => null);
  let settled = false;
  return {
    claim() {
      settled = true;
      return pending;
    },
    abandon() {
      if (settled) return;
      settled = true;
      void pending.then((value) => { if (value) release(value); });
    },
  };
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
  const turns = new Map<string, { began: number; last: number; parts: string[]; seconds: Map<string, number> }>();
  return {
    begin(threadId: string): void {
      const at = now();
      turns.set(threadId, { began: at, last: at, parts: [], seconds: new Map() });
      if (turns.size > 200) turns.delete(turns.keys().next().value!);
    },
    mark(threadId: string, phase: string): void {
      const turn = turns.get(threadId);
      if (!turn) return;
      const at = now();
      turn.parts.push(`${phase} ${((at - turn.last) / 1000).toFixed(1)} s`);
      const field = phaseField(phase);
      if (turn.seconds.has(field) || turn.seconds.size < PHASE_FIELDS) turn.seconds.set(field, (turn.seconds.get(field) ?? 0) + (at - turn.last) / 1000);
      turn.last = at;
    },
    current(): string {
      return [...turns].map(([threadId, turn]) => `${threadId.slice(0, 8)} after ${turn.parts.at(-1)?.replace(/ [0-9.]+ s$/, "") ?? "start"}`).join(", ") || "no turn starting";
    },
    end(threadId: string, phase: string): void {
      this.mark(threadId, phase);
      const turn = turns.get(threadId);
      turns.delete(threadId);
      if (!turn) return;
      options.log(`${options.name ?? "turn phases"} ${threadId.slice(0, 8)}: ${turn.parts.join(", ")}`);
      const fields: DiagnosticFields = Object.fromEntries([...turn.seconds].map(([field, seconds]) => [field, Math.round(seconds * 10) / 10]));
      note(kind, { threadId, fields: { ...fields, total: Math.round((turn.last - turn.began) / 100) / 10 } });
    },
  };
}
