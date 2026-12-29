import type { WireMessage } from "./wire.ts";

export function foldsAway(message: Pick<WireMessage, "role" | "kind" | "answeringDogs" | "attachments" | "results">): boolean {
  return message.role === "bot" && message.kind === "text" && Boolean(message.answeringDogs?.length) && !message.attachments?.length && !message.results;
}
