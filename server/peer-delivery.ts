
import { clip } from "./peer-roster.ts";

export type PeerDeliveryOutcome = "queued" | "started" | "injected" | "failed";

export interface PeerDeliveryReceipt {
  botId: string;
  botName?: string;
  outcome: PeerDeliveryOutcome;
  detail: string;
  taskId?: string;
  requestId?: string;
  threadId?: string;
}

const DETAIL_MAX = 200;

export function peerDeliveryReceipt(receipt: PeerDeliveryReceipt): PeerDeliveryReceipt {
  return {
    botId: receipt.botId,
    ...(receipt.botName ? { botName: receipt.botName } : {}),
    outcome: receipt.outcome,
    detail: clip(receipt.detail, DETAIL_MAX) || "no detail recorded",
    ...(receipt.taskId ? { taskId: receipt.taskId } : {}),
    ...(receipt.requestId ? { requestId: receipt.requestId } : {}),
    ...(receipt.threadId ? { threadId: receipt.threadId } : {}),
  };
}

export function startedReceipts(receipts: readonly PeerDeliveryReceipt[], started: (requestId: string) => boolean): PeerDeliveryReceipt[] {
  return receipts.map((receipt) => receipt.outcome !== "queued" || !receipt.requestId || !started(receipt.requestId) ? receipt
    : peerDeliveryReceipt({ ...receipt, outcome: "started", detail: `${receipt.botName ?? "The teammate"} started on it now` }));
}

export function joinedDetail(name: string, wantsReply: boolean): string {
  return `${name} got this in the turn it is running now${wantsReply ? "; its reply comes back to you" : ""}`;
}

export function waitingOnPersonDetail(name: string, wantsReply: boolean): string {
  return `${name} is waiting on the person in its chat; it gets this as soon as that is answered${wantsReply ? ", and its reply comes back to you" : ""}`;
}

export function busyDetail(name: string, wantsReply: boolean): string {
  return `${name} is busy; it gets this as soon as it can${wantsReply ? ", and its reply comes back to you" : ""}`;
}
