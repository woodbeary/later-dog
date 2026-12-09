import { api } from "@/state/store";
import { previewLinks, type LinkPreview, type LinkPreviewAnswers } from "../../shared/link-previews";

export { previewLinks, type LinkPreview, type LinkPreviewAnswers };

export type PreviewSlot = { kind: "loading" } | { kind: "found"; preview: LinkPreview } | { kind: "none" };

export const LINK_PREVIEW_WAIT_MS = 8_000;
const LEARNED_MAX = 500;

const asked = new Map<string, Promise<PreviewSlot>>();
const learned = new Map<string, LinkPreview | null>();

export function forgetLinkPreviews() {
  learned.clear();
}

export function linkHost(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; }
}

export function slotOf(preview: LinkPreview | null | undefined): PreviewSlot {
  return preview?.title ? { kind: "found", preview } : { kind: "none" };
}

export function previewSlot(url: string, told?: LinkPreview | null): PreviewSlot {
  if (told !== undefined) return slotOf(told);
  return learned.has(url) ? slotOf(learned.get(url)) : { kind: "loading" };
}

export function askLinkPreview(url: string, request: typeof api = api): Promise<PreviewSlot> {
  const known = previewSlot(url);
  if (known.kind !== "loading") return Promise.resolve(known);
  let pending = asked.get(url);
  if (!pending) {
    pending = request<{ preview: LinkPreview | null }>(`/api/link-preview?url=${encodeURIComponent(url)}`, { timeoutMs: LINK_PREVIEW_WAIT_MS })
      .then((answer) => {
        learned.delete(url);
        learned.set(url, answer.preview ?? null);
        if (learned.size > LEARNED_MAX) learned.delete(learned.keys().next().value!);
        return slotOf(answer.preview);
      })
      .catch((): PreviewSlot => ({ kind: "none" }))
      .finally(() => asked.delete(url));
    asked.set(url, pending);
  }
  return pending;
}
