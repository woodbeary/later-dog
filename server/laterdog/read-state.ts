import { foldsAway } from "../../shared/folded-answer.ts";
import type { Message, Store } from "../store.ts";

type ReadStore = Pick<Store, "botByThread" | "taskByThread" | "groupByThread" | "patchTask" | "patchGroup">;

export function isNews(message: Message): boolean {
  if (message.role !== "bot" || message.roomRequest || message.peerPost || foldsAway(message)) return false;
  if (message.kind === "text") return Boolean(message.text?.trim() || message.attachments?.length);
  if (message.kind === "options") return Boolean(message.card) && !message.card?.firstTasks;
  return message.kind === "connector" || message.kind === "secret";
}

export function noteNews(store: ReadStore, threadId: string, message: Message): void {
  if (!isNews(message)) return;
  const bot = store.botByThread(threadId);
  if (bot) {
    const task = store.taskByThread(bot.id, threadId);
    if (task && (!task.unread || task.snoozedUntil === 0)) store.patchTask(bot.id, threadId, { unread: true });
    return;
  }
  const group = store.groupByThread(threadId);
  if (group && !group.unread && !(group.dm && message.kind === "text")) store.patchGroup(group.id, { unread: true });
}

export function markRead(store: ReadStore, threadId: string): void {
  const bot = store.botByThread(threadId);
  if (bot) {
    if (store.taskByThread(bot.id, threadId)?.unread) store.patchTask(bot.id, threadId, { unread: false });
    return;
  }
  const group = store.groupByThread(threadId);
  if (group?.unread) store.patchGroup(group.id, { unread: false });
}
