import type { WireMessage as Message } from "../../shared/wire.ts";

export interface TurnReadStore {
  messagesFor(threadId: string): readonly Message[];
  patchMessage(threadId: string, messageId: string, patch: Partial<Message>): Message | null;
}

type Expected = { generation: string; messageIds: readonly string[] };

export class TurnReads {
  private readonly expected = new Map<string, Expected>();
  private readonly store: TurnReadStore;
  private readonly now: () => number;

  constructor(store: TurnReadStore, now: () => number = Date.now) {
    this.store = store;
    this.now = now;
  }

  dispatched(threadId: string, generation: string, messageIds: readonly string[]): void {
    if (messageIds.length === 0) this.expected.delete(threadId);
    else this.expected.set(threadId, { generation, messageIds });
  }

  started(threadId: string, generation: string | undefined): string[] {
    const expected = this.expected.get(threadId);
    if (!expected || expected.generation !== generation) return [];
    this.expected.delete(threadId);
    const unread = new Set(expected.messageIds);
    const readAt = this.now();
    const marked: string[] = [];
    for (const message of this.store.messagesFor(threadId)) {
      if (!unread.has(message.id) || message.role !== "user" || message.readAt !== undefined) continue;
      if (this.store.patchMessage(threadId, message.id, { readAt })) marked.push(message.id);
    }
    return marked;
  }
}

export function unreadUserTail(messages: readonly Message[]): string[] {
  const unread: string[] = [];
  for (let at = messages.length - 1; at >= 0; at -= 1) {
    const message = messages[at]!;
    if (message.role !== "user") {
      if (message.kind === "text") break;
      continue;
    }
    if (message.readAt !== undefined) break;
    unread.unshift(message.id);
  }
  return unread;
}
