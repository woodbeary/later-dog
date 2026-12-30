import { failedTurnCause } from "../../shared/failed-turn.ts";
import { settledCard, speaks } from "../../shared/said.ts";
import type { WireSaid } from "../../shared/wire.ts";
import type { Message } from "../store.ts";
import { sentFiles } from "./done-ping.ts";

export const SAID_MAX = 200;

function words(message: Message): string {
  switch (message.kind) {
    case "text": return message.text?.trim() || sentFiles(message.attachments ?? []);
    case "options": return message.card?.title ?? "";
    case "activity": return failedTurnCause(message.tool?.name ?? "") ?? "";
    default: return message.text ?? "";
  }
}

export function saidOf(message: Message): WireSaid | undefined {
  if (!speaks(message) || settledCard(message)) return undefined;
  const text = Array.from(words(message).trim().slice(0, SAID_MAX * 2)).slice(0, SAID_MAX).join("").trimEnd();
  return text ? { at: message.at, role: message.role, text } : undefined;
}
