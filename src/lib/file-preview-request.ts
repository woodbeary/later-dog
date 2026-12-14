import type { MessageAttachmentContext } from "@/lib/message-file";

export type FilePreviewRequest = { path: string; name: string; message: MessageAttachmentContext; returnFocus: HTMLElement | null };

const listeners = new Set<() => void>();
let pending: FilePreviewRequest | null = null;

export function requestFilePreview(request: FilePreviewRequest): void {
  pending = request;
  for (const listener of listeners) listener();
}

export function subscribeFilePreview(open: (request: FilePreviewRequest) => void): () => void {
  const listener = () => {
    if (!pending) return;
    const request = pending;
    pending = null;
    open(request);
  };
  listeners.add(listener);
  listener();
  return () => { listeners.delete(listener); };
}
