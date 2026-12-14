import type { Message, StoreChange } from "../store.ts";

export interface BranchShape {
  messages: readonly Pick<Message, "id" | "parentId">[];
  activeLeafId: string | null;
}

const THREADS_KEPT = 2_000;

export function droppedMessages(shape: BranchShape): Set<string> {
  const byId = new Map(shape.messages.map((message) => [message.id, message]));
  const kept = new Set<string>();
  for (let at = shape.activeLeafId ? byId.get(shape.activeLeafId) : undefined; at && !kept.has(at.id); at = at.parentId ? byId.get(at.parentId) : undefined) {
    kept.add(at.id);
  }
  return new Set(shape.messages.filter((message) => !kept.has(message.id)).map((message) => message.id));
}

export class OffPath {
  private readonly dropped = new Map<string, Set<string>>();
  private readonly shapeOf: (threadId: string) => BranchShape;

  constructor(shapeOf: (threadId: string) => BranchShape) {
    this.shapeOf = shapeOf;
  }

  shows(threadId: string, messageId: string): boolean {
    return !this.droppedIn(threadId).has(messageId);
  }

  droppedIn(threadId: string): ReadonlySet<string> {
    const known = this.dropped.get(threadId);
    if (known) return known;
    const dropped = droppedMessages(this.shapeOf(threadId));
    this.dropped.set(threadId, dropped);
    while (this.dropped.size > THREADS_KEPT) this.dropped.delete(this.dropped.keys().next().value!);
    return dropped;
  }

  noteChange(change: StoreChange): void {
    if (change.type === "thread" || change.type === "thread.deleted") {
      this.dropped.delete(change.threadId);
      return;
    }
    if (change.type !== "message") return;
    const dropped = this.dropped.get(change.threadId);
    if (dropped?.size && change.message.parentId && dropped.has(change.message.parentId)) dropped.add(change.message.id);
  }
}
