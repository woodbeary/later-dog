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
export const KEPT_PREVIEWS_KEY = "laterdog-link-previews";
export const KEPT_FOUND_MS = 7 * 24 * 60 * 60 * 1000;
export const KEPT_MISSED_MS = 24 * 60 * 60 * 1000;
const KEPT_MAX = 200;

const CODE = /```[\s\S]*?```|`[^`\n]*`/g;
const LINK = /(!?)\[[^\]]*\]\((https:\/\/[^\s)]+)\)|(https:\/\/[^\s<>()[\]"'`]+)/g;
const NOT_A_PAGE = /\.(?:png|jpe?g|gif|webp|svg|avif|heic|pdf|zip|mp4|mov|mp3)(?:[?#]|$)/i;
const asked = new Map<string, Promise<PreviewSlot>>();

interface Kept {
  at: number;
  preview: LinkPreview | null;
}

let answered: Map<string, Kept> | null = null;

function keptStorage(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

const fresh = (kept: Kept, now: number) => now - kept.at < (kept.preview ? KEPT_FOUND_MS : KEPT_MISSED_MS);

function keptPreview(value: unknown): LinkPreview | null | undefined {
  if (value === null) return null;
  if (typeof value !== "object" || !value) return undefined;
  const { url, title, description, image, site } = value as Record<string, unknown>;
  if (typeof url !== "string" || typeof title !== "string") return undefined;
  return {
    url, title,
    ...(typeof description === "string" ? { description } : {}),
    ...(typeof image === "string" ? { image } : {}),
    ...(typeof site === "string" ? { site } : {}),
  };
}

function readKept(now: number): Map<string, Kept> {
  const kept = new Map<string, Kept>();
  let entries: unknown;
  try {
    entries = JSON.parse(keptStorage()?.getItem(KEPT_PREVIEWS_KEY) ?? "[]");
  } catch {
    return kept;
  }
  if (!Array.isArray(entries)) return kept;
  for (const entry of entries) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "number") continue;
    const preview = keptPreview(entry[2]);
    const answer = preview === undefined ? null : { at: entry[1], preview };
    if (answer && fresh(answer, now)) kept.set(entry[0], answer);
  }
  return kept;
}

function answers(): Map<string, Kept> {
  answered ??= readKept(Date.now());
  return answered;
}

function keep(url: string, preview: LinkPreview | null) {
  const all = answers();
  all.delete(url);
  all.set(url, { at: Date.now(), preview });
  for (const oldest of all.keys()) {
    if (all.size <= KEPT_MAX) break;
    all.delete(oldest);
  }
  try {
    keptStorage()?.setItem(KEPT_PREVIEWS_KEY, JSON.stringify([...all].map(([key, kept]) => [key, kept.at, kept.preview])));
  } catch {
    return;
  }
}

export function forgetLinkPreviews() {
  answered = null;
}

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
  const kept = answers().get(url);
  return kept && fresh(kept, Date.now()) ? slotOf(kept.preview) : { kind: "loading" };
}

export function askLinkPreview(url: string, request: typeof api = api): Promise<PreviewSlot> {
  const known = previewSlot(url);
  if (known.kind !== "loading") return Promise.resolve(known);
  let pending = asked.get(url);
  if (!pending) {
    pending = request<{ preview: LinkPreview | null }>(`/api/link-preview?url=${encodeURIComponent(url)}`, { timeoutMs: LINK_PREVIEW_WAIT_MS })
      .then((answer) => {
        keep(url, answer.preview ?? null);
        return slotOf(answer.preview);
      })
      .catch((): PreviewSlot => ({ kind: "none" }))
      .finally(() => asked.delete(url));
    asked.set(url, pending);
  }
  return pending;
}
