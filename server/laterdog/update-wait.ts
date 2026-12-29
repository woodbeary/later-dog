import type { BotQueuedMessages, SteerQueueReason } from "../../shared/wire.ts";

export function reasonSaid(reason: SteerQueueReason | undefined, updating: boolean): SteerQueueReason | undefined {
  return updating && reason === "capacity" ? "updating" : reason;
}

export function saidAsUpdating(queues: BotQueuedMessages, updating: boolean): BotQueuedMessages {
  if (!updating) return queues;
  return Object.fromEntries(Object.entries(queues).map(([threadId, items]) =>
    [threadId, items.map((item) => (item.reason ? { ...item, reason: reasonSaid(item.reason, true) } : item))]));
}
