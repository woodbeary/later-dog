import type { RuntimeEvent } from "../../shared/runtime-events.ts";

const ENDS_A_REPLY: ReadonlySet<RuntimeEvent["type"]> = new Set([
  "item.started", "item.completed", "request.opened", "turn.started", "turn.completed", "turn.retrying", "session.exited",
]);

export class ReplyTyping {
  readonly #since = new Map<string, number>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  since(threadId: string): number | undefined {
    return this.#since.get(threadId);
  }

  forget(threadId: string): void {
    this.#since.delete(threadId);
  }

  observe(event: RuntimeEvent): boolean {
    if (event.type === "content.delta" && event.streamKind === "assistant_text") {
      if (this.#since.has(event.threadId) || event.synthetic || !event.delta.trim()) return false;
      const at = Date.parse(event.createdAt);
      this.#since.set(event.threadId, Number.isFinite(at) ? at : this.#now());
      return true;
    }
    if (event.type === "content.delta" || ENDS_A_REPLY.has(event.type)) return this.#since.delete(event.threadId);
    return false;
  }
}
