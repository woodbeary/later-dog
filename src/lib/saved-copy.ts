import { newestTip } from "@/lib/leaf-follow";
import type { Message } from "@/state/store";

export interface ChatRows {
  messages: Message[];
  activeLeafId?: string | null;
  hasMore?: boolean;
}

type OwnedRows = ChatRows & { id: string; threadId: string };

export function withSavedCopyRows<Chat extends ChatRows>(held: Chat, copy: ChatRows): Chat {
  if (held.messages.length === 0) return { ...held, messages: copy.messages, activeLeafId: copy.activeLeafId, hasMore: copy.hasMore };
  const heldIds = new Set(held.messages.map((message) => message.id));
  const messages = [...held.messages];
  const added: Message[] = [];
  const passedOver = new Set<string>();
  let leaf = held.activeLeafId;
  for (const row of copy.messages) {
    if (heldIds.has(row.id)) continue;
    const sameSend = row.sendId === undefined ? -1 : messages.findIndex((message) => message.sendId === row.sendId);
    const waiting = messages[sameSend];
    if (waiting ? !waiting.id.startsWith("optimistic-") : row.parentId && passedOver.has(row.parentId)) {
      passedOver.add(row.id);
      continue;
    }
    if (waiting) {
      const landed = { ...row, parentId: waiting.parentId };
      messages[sameSend] = landed;
      added.push(landed);
      if (leaf === waiting.id) leaf = landed.id;
      continue;
    }
    const later = messages.findIndex((message) => message.at > row.at);
    messages.splice(later < 0 ? messages.length : later, 0, row);
    added.push(row);
  }
  const byId = new Map(messages.map((message) => [message.id, message]));
  const carried = new Set(copy.messages.map((message) => message.id));
  const copyTip = byId.get(copy.activeLeafId ?? "");
  const acrossGap = (row: Message): Message => {
    if (!copyTip || copyTip.at >= row.at || carried.has(row.id) || !row.parentId || byId.has(row.parentId)) return row;
    const standIn = byId.get(row.gapParentId ?? "");
    return standIn && standIn.at >= copyTip.at ? row : { ...row, gapParentId: copyTip.id };
  };
  return {
    ...held,
    messages: messages.map(acrossGap),
    hasMore: added.includes(messages[0]!) ? copy.hasMore : held.hasMore,
    ...(leaf ? { activeLeafId: newestTip(added, leaf) } : {}),
  };
}

export function chatsOverSavedCopy<Chat extends OwnedRows>(held: readonly Chat[], copy: readonly Chat[]): Chat[] {
  const copies = new Map(copy.map((chat) => [chat.id, chat]));
  const heldIds = new Set(held.map((chat) => chat.id));
  const kept = held.map((chat) => {
    const saved = copies.get(chat.id);
    return saved?.threadId === chat.threadId ? withSavedCopyRows(chat, saved) : chat;
  });
  return [...kept, ...copy.filter((chat) => !heldIds.has(chat.id))];
}

export function queuesOverSavedCopy<Row extends { queueId: string; sendId?: string }>(
  held: Record<string, Row[]>,
  copy: Record<string, Row[]>,
  consumed: Record<string, true>,
): Record<string, Row[]> {
  const queues = { ...held };
  for (const [threadId, rows] of Object.entries(copy)) {
    const waiting = queues[threadId] ?? [];
    const added = rows.filter((row) =>
      !consumed[row.queueId] &&
      !waiting.some((kept) => kept.queueId === row.queueId || (row.sendId !== undefined && kept.sendId === row.sendId)));
    if (added.length > 0) queues[threadId] = [...waiting, ...added];
  }
  return queues;
}
