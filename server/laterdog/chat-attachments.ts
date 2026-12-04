import { basename, join } from "node:path";

import { isAttachmentName } from "./engine-attachments.ts";
import { messageAttachmentName } from "../message-file.ts";

export interface ChatAttachmentMessage {
  role: string;
  text?: string;
  attachments?: ReadonlyArray<{ path: string }>;
}

export function chatAttachmentPath(asked: unknown, dir: string, messages: Iterable<ChatAttachmentMessage>): string | null {
  if (typeof asked !== "string" || asked.includes("\0")) return null;
  const name = basename(asked);
  if (!isAttachmentName(name)) return null;
  const owned = join(dir, name);
  if (asked !== owned && !asked.endsWith(owned)) return null;
  for (const message of messages) {
    if (message.attachments?.some((attachment) => attachment.path === owned)) return owned;
    if (message.role === "user" && message.text?.includes(name) && messageAttachmentName(message.text, owned) !== null) return owned;
  }
  return null;
}
