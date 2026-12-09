import { api } from "@/state/store";
import { previewTarget } from "../../shared/link-preview-target";

export interface LinkPreview {
  url: string;
  title: string;
  description?: string;
  image?: string;
  site?: string;
}

export type PreviewSlot = { kind: "loading" } | { kind: "found"; preview: LinkPreview } | { kind: "none" };

export const LINK_PREVIEW_WAIT_MS = 8_000;

const CODE = /```[\s\S]*?```|`[^`\n]*`/g;
const LINK = /(!?)\[[^\]]*\]\((https:\/\/[^\s)]+)\)|(https:\/\/[^\s<>()[\]"'`]+)/g;
const NOT_A_PAGE = /\.(?:png|jpe?g|gif|webp|svg|avif|heic|pdf|zip|mp4|mov|mp3)(?:[?#]|$)/i;
const asked = new Map<string, Promise<PreviewSlot>>();
const answered = new Map<string, LinkPreview | null>();

export function previewLinks(text: string, max = 2): string[] {
  const found: string[] = [];
  for (const match of text.replace(CODE, " ").matchAll(LINK)) {
    if (match[1]) continue;
    const url = (match[2] ?? match[3] ?? "").replace(/[.,;:!?]+$/, "");
    if (!url || NOT_A_PAGE.test(url) || !previewTarget(url) || found.includes(url)) continue;
    found.push(url);
    if (found.length >= max) break;
  }
  return found;
}

export function linkHost(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; }
}

function slotOf(preview: LinkPreview | null | undefined): PreviewSlot {
  return preview?.title ? { kind: "found", preview } : { kind: "none" };
}

export function previewSlot(url: string): PreviewSlot {
  return answered.has(url) ? slotOf(answered.get(url)) : { kind: "loading" };
}

export function askLinkPreview(url: string, request: typeof api = api): Promise<PreviewSlot> {
  if (answered.has(url)) return Promise.resolve(previewSlot(url));
  let pending = asked.get(url);
  if (!pending) {
    pending = request<{ preview: LinkPreview | null }>(`/api/link-preview?url=${encodeURIComponent(url)}`, { timeoutMs: LINK_PREVIEW_WAIT_MS })
      .then((answer) => {
        answered.set(url, answer.preview ?? null);
        return slotOf(answer.preview);
      })
      .catch((): PreviewSlot => ({ kind: "none" }))
      .finally(() => asked.delete(url));
    asked.set(url, pending);
  }
  return pending;
}
