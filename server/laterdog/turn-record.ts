import type { RuntimeEvent } from "../contracts.ts";
import { errorClass } from "./account-journal.ts";
import { noteDiagnostic, type DiagnosticDetails } from "./diagnostics-journal.ts";

export type TurnOutcome = "done" | "error" | "stopped";

export const TURN_FAILED_KIND = "turn.failed";

export interface TurnContext {
  botId?: string;
  model?: string | null;
}

interface OpenTurn {
  startedAt: number;
  firstOutputAt?: number;
  toolCalls: number;
  errorClass?: string;
}

const MAX_OPEN_TURNS = 2_000;

export function turnOutcome(ok: boolean, stopReason: string | null | undefined): TurnOutcome {
  if (ok) return "done";
  return stopReason === "interrupted" ? "stopped" : "error";
}

const ENGINE_EXIT = /\bexited (-?\d+|null)\b[^:]*?\bbefore\b/;

function runtimeErrorClass(event: Extract<RuntimeEvent, { type: "runtime.error" }>): string {
  if (event.quota) return "usage-limit";
  if (event.claudeUpdate) return "update-required";
  if (event.setup) return typeof event.cause === "string" && event.cause ? event.cause.slice(0, 40) : "sign-in";
  const known = errorClass(event.message);
  if (known !== "unknown") return known;
  const exit = ENGINE_EXIT.exec(event.message ?? "");
  return exit ? `exit_${exit[1]}` : known;
}

export class TurnRecords {
  private readonly open = new Map<string, OpenTurn>();
  private readonly note: (kind: string, details: DiagnosticDetails) => void;
  private readonly now: () => number;

  constructor(note: (kind: string, details: DiagnosticDetails) => void = noteDiagnostic, now: () => number = Date.now) {
    this.note = note;
    this.now = now;
  }

  observe(event: RuntimeEvent, context: () => TurnContext): void {
    if (!event.turnId) return;
    const key = `${event.threadId}\u0000${event.turnId}`;
    if (event.type === "turn.completed") {
      const turn = this.open.get(key);
      this.open.delete(key);
      this.finish(event, turn, context());
      return;
    }
    const turn = this.turnFor(key);
    if (event.type === "turn.started") return;
    if (event.type === "content.delta" || event.type === "item.completed" || event.type === "item.started") turn.firstOutputAt ??= this.now();
    if (event.type === "item.started" && event.itemType === "tool") turn.toolCalls += 1;
    if (event.type === "runtime.error") turn.errorClass = runtimeErrorClass(event);
  }

  openTurns(): number {
    return this.open.size;
  }

  private turnFor(key: string): OpenTurn {
    const existing = this.open.get(key);
    if (existing) return existing;
    const turn: OpenTurn = { startedAt: this.now(), toolCalls: 0 };
    this.open.set(key, turn);
    if (this.open.size > MAX_OPEN_TURNS) this.open.delete(this.open.keys().next().value!);
    return turn;
  }

  private finish(event: Extract<RuntimeEvent, { type: "turn.completed" }>, turn: OpenTurn | undefined, context: TurnContext): void {
    if (turnOutcome(event.ok, event.stopReason) !== "error") return;
    const at = this.now();
    this.note(TURN_FAILED_KIND, {
      threadId: event.threadId,
      ...(context.botId ? { botId: context.botId } : {}),
      fields: {
        account: event.providerInstanceId ?? null,
        model: context.model ? context.model.slice(0, 80) : null,
        stopReason: event.stopReason ? event.stopReason.slice(0, 60) : null,
        totalMs: turn ? at - turn.startedAt : null,
        firstOutputMs: turn?.firstOutputAt !== undefined ? turn.firstOutputAt - turn.startedAt : null,
        toolCalls: turn?.toolCalls ?? 0,
        errorClass: turn?.errorClass ?? "none",
      },
    });
  }
}
