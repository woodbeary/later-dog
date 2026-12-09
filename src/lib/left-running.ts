import type { Message } from "@/state/store";

export interface TurnNote {
  id: string;
  title: string;
  text: string;
  at: number;
}

export function isLeftRunning(message: Message): boolean {
  return message.kind === "activity" && Boolean(message.tool?.leftRunning);
}

export function turnNotes(messages: readonly Message[], turnId: string | undefined): TurnNote[] {
  if (!turnId) return [];
  return messages
    .filter((message) => message.turnId === turnId && isLeftRunning(message))
    .map((message) => ({ id: message.id, title: message.tool!.name, text: message.tool!.detail ?? "", at: message.at }));
}
