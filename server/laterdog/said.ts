import { foldsAway } from "../../shared/folded-answer.ts";
import { isRoutinePrompt } from "../../shared/routine-prompt.ts";
import type { WireSaid } from "../../shared/wire.ts";
import type { Message } from "../store.ts";
import { sentFiles } from "./done-ping.ts";

export const SAID_MAX = 200;

const SENT_BY_A_MACHINE = /^(?:laterdog_[0-9a-f]{32}_\d+|inbox-.*)$/;

function words(message: Message): string {
  switch (message.kind) {
    case "text": return message.text?.trim() || sentFiles(message.attachments ?? []);
    case "options": return message.card?.title ?? "";
    case "connector":
    case "secret":
    case "routine.run": return message.text ?? "";
    default: return "";
  }
}

export function saidOf(message: Message): WireSaid | undefined {
  if (message.roomRequest || message.peerAsk || message.peerPost || isRoutinePrompt(message) || foldsAway(message)) return undefined;
  if (message.sendId && SENT_BY_A_MACHINE.test(message.sendId)) return undefined;
  const text = Array.from(words(message).trim().slice(0, SAID_MAX * 2)).slice(0, SAID_MAX).join("").trimEnd();
  return text ? { at: message.at, role: message.role, text } : undefined;
}
