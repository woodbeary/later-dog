import type { BotQueuedMessages } from "../../shared/wire.ts";

export function saidAsUpdating(queues: BotQueuedMessages, updating: boolean): BotQueuedMessages {
  if (!updating) return queues;
  return Object.fromEntries(Object.entries(queues).map(([threadId, items]) =>
    [threadId, items.map((item) => (item.reason === "capacity" ? { ...item, reason: "updating" as const } : item))]));
}
