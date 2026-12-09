import type { WireMessage } from "../../shared/wire.ts";
import type { StoreChange } from "../store.ts";
import type { LinkPreviews } from "./link-preview.ts";

type Row = Pick<WireMessage, "kind" | "role" | "text" | "peerAsk">;

export function withLinkPreviews<M extends Row>(message: M, previews: Pick<LinkPreviews, "answers">): M {
  if (message.kind !== "text" || !message.text) return message;
  const linkPreviews = previews.answers(message.text);
  return linkPreviews ? { ...message, linkPreviews } : message;
}

export function warmsPreviews(message: Row): boolean {
  return message.kind === "text" && Boolean(message.text) && (message.role === "bot" || Boolean(message.peerAsk));
}

export function warmLinkPreviews(
  store: { onChange(listener: (change: StoreChange) => void): () => void },
  previews: Pick<LinkPreviews, "warm">,
  resend: (threadId: string, messageId: string) => void,
): () => void {
  return store.onChange((change) => {
    if (change.type !== "message" && change.type !== "message.patch") return;
    const { threadId, message } = change;
    if (!warmsPreviews(message)) return;
    void previews.warm(message.text!).then((landed) => { if (landed) resend(threadId, message.id); }, () => undefined);
  });
}
