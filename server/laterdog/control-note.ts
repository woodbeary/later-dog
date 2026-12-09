import type { HeldSpan } from "../computer-control.ts";

const SENT_KEPT = 500;
const WAITING_KEPT = 200;

export interface ControlNote {
  botId: string;
  threadId: string;
  messageId: string;
  prompt: string;
}

interface Waiting {
  botId: string;
  threadId: string;
}

const holdKey = (controlKey: string, heldSinceMs: number) => `${controlKey}\u0000${heldSinceMs}`;

function minutes(ms: number): string {
  const whole = Math.max(1, Math.round(ms / 60_000));
  return `${whole} minute${whole === 1 ? "" : "s"}`;
}

function clock(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function controlNotePrompt(span: HeldSpan): string {
  return `later.dog computer update: the person used your screen from ${clock(span.fromMs)} to ${clock(span.toMs)} (about ${minutes(span.toMs - span.fromMs)}) and has let go of it. ` +
    "Things on it may have changed. Take a fresh screenshot to see where things stand, then carry on with the task without asking them to repeat anything.";
}

export class ControlNotes {
  private readonly waiting = new Map<string, Map<string, Waiting>>();
  private readonly sent = new Set<string>();

  refused(controlKey: string, heldSinceMs: number | null, botId: string, threadId: string): void {
    if (heldSinceMs === null) return;
    const key = holdKey(controlKey, heldSinceMs);
    const threads = this.waiting.get(key) ?? new Map<string, Waiting>();
    threads.set(threadId, { botId, threadId });
    this.waiting.delete(key);
    this.waiting.set(key, threads);
    if (this.waiting.size > WAITING_KEPT) this.waiting.delete(this.waiting.keys().next().value!);
  }

  drop(threadId: string): void {
    for (const [key, threads] of this.waiting) {
      threads.delete(threadId);
      if (!threads.size) this.waiting.delete(key);
    }
  }

  ended(controlKey: string, span: HeldSpan, covered: (threadId: string) => boolean = () => false): ControlNote[] {
    const key = holdKey(controlKey, span.fromMs);
    const threads = this.waiting.get(key);
    this.waiting.delete(key);
    if (!threads) return [];
    const notes: ControlNote[] = [];
    for (const { botId, threadId } of threads.values()) {
      const messageId = `control-note-${span.fromMs}`;
      const once = `${threadId}\u0000${messageId}`;
      if (covered(threadId) || this.sent.has(once)) continue;
      this.sent.add(once);
      if (this.sent.size > SENT_KEPT) this.sent.delete(this.sent.values().next().value!);
      notes.push({ botId, threadId, messageId, prompt: controlNotePrompt(span) });
    }
    return notes;
  }
}
