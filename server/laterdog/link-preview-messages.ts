import type { LinkPreviewAnswers } from "../../shared/link-previews.ts";
import type { WireMessage } from "../../shared/wire.ts";
import type { StoreChange } from "../store.ts";
import type { LinkPreviews } from "./link-preview.ts";

type Row = Pick<WireMessage, "kind" | "role" | "text" | "peerAsk">;

export function withLinkPreviews<M extends Row>(message: M, previews: Pick<LinkPreviews, "answers">): M {
  if (message.kind !== "text" || !message.text) return message;
  const linkPreviews = previews.answers(message.text);
  return linkPreviews ? { ...message, linkPreviews } : message;
}

export function previewedText(message: Row): string | null {
  return message.kind === "text" && message.text && (message.role === "bot" || message.peerAsk) ? message.text : null;
}

export function warmLinkPreviews(
  store: { onChange(listener: (change: StoreChange) => void): () => void },
  previews: Pick<LinkPreviews, "warm" | "answers">,
  learned: (threadId: string, messageId: string, linkPreviews: LinkPreviewAnswers) => void,
): () => void {
  return store.onChange((change) => {
    if (change.type !== "message" && change.type !== "message.patch") return;
    const { threadId, message } = change;
    const text = previewedText(message);
    if (!text) return;
    void previews.warm(text).then((landed) => {
      const linkPreviews = landed ? previews.answers(text) : undefined;
      if (linkPreviews) learned(threadId, message.id, linkPreviews);
    }, () => undefined);
  });
}
