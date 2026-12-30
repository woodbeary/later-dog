import type { Message } from "../store.ts";
import { foldsAway } from "../../shared/folded-answer.ts";

type Attachment = NonNullable<Message["attachments"]>[number];

export function sentFiles(attachments: readonly Attachment[]): string {
  if (!attachments.length) return "";
  if (attachments.length === 1) {
    const only = attachments[0]!;
    return only.kind === "file" ? `Sent ${only.name}` : only.kind === "image" ? "Sent an image" : "Sent a voice note";
  }
  const noun = attachments.every((attachment) => attachment.kind === "image") ? "images" : "files";
  return `Sent ${attachments.length} ${noun}`;
}

export function postedOnlyFiles(message: Pick<Message, "text" | "attachments">): boolean {
  return !message.text?.trim() && Boolean(message.attachments?.length);
}

export function turnOutput(messages: readonly Message[], turnId: string | undefined, reply: string): string {
  const said = turnId
    ? messages.filter((message) => message.role === "bot" && message.kind === "text" && message.turnId === turnId)
    : [];
  const last = said.findLast((message) => message.text?.trim());
  const own = said.filter((message) => !foldsAway(message)).findLast((message) => message.text?.trim());
  const quoted = last && foldsAway(last) ? "" : reply.trim();
  const text = quoted || own?.text?.trim() || reply.trim() || last?.text?.trim() || "";
  if (text) return text;
  return sentFiles(said.flatMap((message) => message.attachments ?? []));
}
