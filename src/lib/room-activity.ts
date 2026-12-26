import type { Message } from "@/state/store";
import { isStatusActivity } from "@/lib/activity-runs";
import { isAnsweredWithout } from "../../shared/answered-without";
import { failedTurnCause } from "../../shared/failed-turn";
import { isRoutinePrompt } from "../../shared/routine-prompt";
import { isReceipt } from "@/lib/receipts";

export function roomActivityVisible(message: Message, showToolCalls: boolean): boolean {
  const tool = message.tool;
  if (message.kind !== "activity" || !tool) return false;
  if (message.comm || message.threadRef || message.cloudTask || isStatusActivity(message)) return true;
  return tool.ok === false || failedTurnCause(tool.name) !== null || showToolCalls;
}

export function transcriptRowShown(message: Message, showToolCalls: boolean): boolean {
  if (isRoutinePrompt(message)) return false;
  if (message.kind === "digest") return showToolCalls;
  if (message.kind !== "activity") return true;
  return roomActivityVisible(message, showToolCalls);
}

export function lastShownRow(messages: readonly Message[], showToolCalls: boolean): Message | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (!isReceipt(message) && !isAnsweredWithout(message) && transcriptRowShown(message, showToolCalls)) return message;
  }
  return undefined;
}
