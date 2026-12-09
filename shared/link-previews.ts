import { previewTarget } from "./link-preview-target.ts";

export interface LinkPreview {
  url: string;
  title: string;
  description?: string;
  image?: string;
  site?: string;
}

export type LinkPreviewAnswers = Record<string, LinkPreview | null>;

export const PREVIEW_LINKS_MAX = 2;

const CODE = /```[\s\S]*?```|`[^`\n]*`/g;
const LINK = /(!?)\[[^\]]*\]\((https:\/\/[^\s)]+)\)|(https:\/\/[^\s<>()[\]"'`]+)/g;
const NOT_A_PAGE = /\.(?:png|jpe?g|gif|webp|svg|avif|heic|pdf|zip|mp4|mov|mp3)(?:[?#]|$)/i;

export function previewLinks(text: string, max = PREVIEW_LINKS_MAX): string[] {
  const found: string[] = [];
  if (!text.includes("https://")) return found;
  for (const match of text.replace(CODE, " ").matchAll(LINK)) {
    if (match[1]) continue;
    const url = (match[2] ?? match[3] ?? "").replace(/[.,;:!?]+$/, "");
    if (!url || NOT_A_PAGE.test(url) || !previewTarget(url) || found.includes(url)) continue;
    found.push(url);
    if (found.length >= max) break;
  }
  return found;
}
