import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { previewTarget } from "../../shared/link-preview-target.ts";
import { previewLinks, type LinkPreview, type LinkPreviewAnswers } from "../../shared/link-previews.ts";
import { writeFileAtomic } from "../atomic.ts";
import { isPublicDomainAddress } from "../custom-domain.ts";
import { readOwnedJson } from "./owned-file.ts";

export type { LinkPreview, LinkPreviewAnswers };

export interface FetchedPage {
  status: number;
  location?: string;
  contentType?: string;
  body: string;
}

export interface LinkPreviewDependencies {
  lookup?: (hostname: string) => Promise<LookupAddress[]>;
  fetchPage?: (url: URL, address: LookupAddress, signal: AbortSignal) => Promise<FetchedPage>;
  now?: () => number;
  file?: string;
  saveDelayMs?: number;
}

interface Answer {
  preview: LinkPreview | null;
  sure: boolean;
}

interface Kept extends Answer {
  staleAt: number;
  used: number;
}

const MAX_BYTES = 512 * 1024;
const TIMEOUT_MS = 6_000;
const MAX_REDIRECTS = 3;
export const FOUND_FRESH_MS = 30 * 24 * 60 * 60 * 1000;
export const MISSED_FRESH_MS = 24 * 60 * 60 * 1000;
export const FAILED_FRESH_MS = 2 * 60 * 1000;
export const KEPT_MAX = 1000;
const SAVE_DELAY_MS = 2_000;
const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", "#39": "'", "#x27": "'", "#x2F": "/", "#47": "/" };

function decode(text: string): string {
  return text
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
      const known = ENTITIES[name] ?? ENTITIES[name.toLowerCase()];
      if (known) return known;
      const code = name.startsWith("#x") || name.startsWith("#X") ? Number.parseInt(name.slice(2), 16) : name.startsWith("#") ? Number(name.slice(1)) : NaN;
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
    })
    .replace(/\s+/g, " ")
    .trim();
}

function attribute(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(tag);
  return match ? match[2] ?? match[3] ?? match[4] : undefined;
}

export function pageMeta(html: string, base: URL): Omit<LinkPreview, "url"> | null {
  const head = html.slice(0, MAX_BYTES).split(/<\/head\s*>/i)[0] ?? "";
  const meta = new Map<string, string>();
  for (const tag of head.match(/<meta\b[^>]*>/gi) ?? []) {
    const key = (attribute(tag, "property") ?? attribute(tag, "name"))?.toLowerCase();
    const content = attribute(tag, "content");
    if (key && content !== undefined && !meta.has(key)) meta.set(key, decode(content));
  }
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1];
  const title = (meta.get("og:title") || meta.get("twitter:title") || (titleTag ? decode(titleTag) : ""))?.slice(0, 200);
  if (!title) return null;
  const description = (meta.get("og:description") || meta.get("twitter:description") || meta.get("description"))?.slice(0, 300);
  const site = meta.get("og:site_name")?.slice(0, 80);
  let image: string | undefined;
  const rawImage = meta.get("og:image") || meta.get("og:image:url") || meta.get("twitter:image");
  if (rawImage) {
    try {
      const resolved = new URL(rawImage, base);
      if (resolved.protocol === "https:") image = resolved.toString();
    } catch {}
  }
  return { title, ...(description ? { description } : {}), ...(image ? { image } : {}), ...(site ? { site } : {}) };
}

async function publicAddress(hostname: string, lookup: (hostname: string) => Promise<LookupAddress[]>): Promise<LookupAddress | null> {
  const addresses = await lookup(hostname);
  if (!addresses.length || !addresses.every((address) => isPublicDomainAddress(address.address))) return null;
  return addresses[0]!;
}

function fetchPinned(url: URL, address: LookupAddress, signal: AbortSignal): Promise<FetchedPage> {
  return new Promise((resolve, reject) => {
    const lookup: LookupFunction = (_hostname, options, callback) => {
      if (options.all) callback(null, [address]);
      else callback(null, address.address, address.family);
    };
    const request = httpsRequest(url, {
      method: "GET", agent: false, lookup, signal, rejectUnauthorized: true,
      headers: { Accept: "text/html,application/xhtml+xml", "User-Agent": "Mozilla/5.0 (compatible; later.dog link preview)", "Accept-Encoding": "identity" },
    }, (response: IncomingMessage) => {
      const status = response.statusCode ?? 0;
      const contentType = String(response.headers["content-type"] ?? "");
      if (status >= 300 && status < 400 || !/text\/html|application\/xhtml/i.test(contentType)) {
        response.destroy();
        resolve({ status, ...(response.headers.location ? { location: String(response.headers.location) } : {}), contentType, body: "" });
        return;
      }
      let body = "";
      let size = 0;
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        size += Buffer.byteLength(chunk);
        body += chunk;
        if (size >= MAX_BYTES || /<\/head\s*>/i.test(body)) response.destroy();
      });
      response.on("close", () => resolve({ status, contentType, body }));
      response.on("error", () => resolve({ status, contentType, body }));
    });
    request.on("error", reject);
    request.end();
  });
}

function freshFor(answer: Answer): number {
  return !answer.sure ? FAILED_FRESH_MS : answer.preview ? FOUND_FRESH_MS : MISSED_FRESH_MS;
}

function keptPreview(value: unknown): LinkPreview | null | undefined {
  if (value === null) return null;
  if (typeof value !== "object" || !value) return undefined;
  const { url, title, description, image, site } = value as Record<string, unknown>;
  if (typeof url !== "string" || typeof title !== "string" || !title) return undefined;
  return {
    url, title,
    ...(typeof description === "string" ? { description } : {}),
    ...(typeof image === "string" ? { image } : {}),
    ...(typeof site === "string" ? { site } : {}),
  };
}

function keptList(raw: unknown): Array<[string, Kept]> | undefined {
  if (typeof raw !== "object" || !raw || (raw as { version?: unknown }).version !== 1) return undefined;
  const entries = (raw as { answers?: unknown }).answers;
  if (!Array.isArray(entries)) return undefined;
  const kept: Array<[string, Kept]> = [];
  for (const entry of entries) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "number" || typeof entry[2] !== "number") continue;
    const preview = keptPreview(entry[3]);
    if (preview === undefined || !previewTarget(entry[0])) continue;
    kept.push([entry[0], { staleAt: entry[1], used: entry[2], preview, sure: true }]);
  }
  return kept;
}

export class LinkPreviews {
  private kept: Map<string, Kept> | null = null;
  private readonly reading = new Map<string, Promise<Answer>>();
  private readonly lookup: (hostname: string) => Promise<LookupAddress[]>;
  private readonly fetchPage: (url: URL, address: LookupAddress, signal: AbortSignal) => Promise<FetchedPage>;
  private readonly now: () => number;
  private readonly file: string | undefined;
  private readonly saveDelayMs: number;
  private saving: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: LinkPreviewDependencies = {}) {
    this.lookup = deps.lookup ?? ((hostname) => dnsLookup(hostname, { all: true, verbatim: true }));
    this.fetchPage = deps.fetchPage ?? fetchPinned;
    this.now = deps.now ?? Date.now;
    this.file = deps.file;
    this.saveDelayMs = deps.saveDelayMs ?? SAVE_DELAY_MS;
  }

  async preview(raw: string): Promise<LinkPreview | null> {
    const target = previewTarget(raw);
    if (!target) return null;
    return (await this.answer(target)).preview;
  }

  answers(text: string): LinkPreviewAnswers | undefined {
    let found: LinkPreviewAnswers | undefined;
    for (const url of previewLinks(text)) {
      const key = previewTarget(url)?.toString();
      const kept = key ? this.store().get(key) : undefined;
      if (!kept?.sure) continue;
      kept.used = this.now();
      (found ??= {})[url] = kept.preview;
    }
    return found;
  }

  async warm(text: string): Promise<boolean> {
    const landed = await Promise.all(previewLinks(text).map(async (url) => {
      const target = previewTarget(url);
      const kept = target ? this.store().get(target.toString()) : undefined;
      if (!target || (kept && this.fresh(kept))) return false;
      return (await this.answer(target)).sure;
    }));
    return landed.includes(true);
  }

  private fresh(kept: Kept): boolean {
    return this.now() < kept.staleAt;
  }

  private answer(target: URL): Promise<Answer> {
    const key = target.toString();
    const kept = this.store().get(key);
    if (kept && this.fresh(kept)) {
      kept.used = this.now();
      return Promise.resolve(kept);
    }
    let pending = this.reading.get(key);
    if (!pending) {
      pending = this.read(target)
        .catch((): Answer => ({ preview: null, sure: false }))
        .then((answer) => this.keep(key, kept, answer))
        .finally(() => this.reading.delete(key));
      this.reading.set(key, pending);
    }
    return pending;
  }

  private keep(key: string, before: Kept | undefined, answer: Answer): Answer {
    const store = this.store();
    const at = this.now();
    if (!answer.sure && before?.sure) {
      store.set(key, { ...before, staleAt: at + FAILED_FRESH_MS, used: at });
      return before;
    }
    store.delete(key);
    store.set(key, { ...answer, staleAt: at + freshFor(answer), used: at });
    while (store.size > KEPT_MAX) {
      let oldest: string | null = null;
      let oldestUse = Infinity;
      for (const [candidate, kept] of store) if (kept.used < oldestUse) { oldest = candidate; oldestUse = kept.used; }
      store.delete(oldest!);
    }
    if (answer.sure) this.saveSoon();
    return answer;
  }

  private store(): Map<string, Kept> {
    if (this.kept) return this.kept;
    this.kept = new Map();
    if (this.file) {
      const read = readOwnedJson(this.file, keptList);
      if (read.state === "ok") for (const [key, kept] of read.value) this.kept.set(key, kept);
    }
    return this.kept;
  }

  private saveSoon(): void {
    if (!this.file || this.saving) return;
    this.saving = setTimeout(() => { this.saving = null; this.save(); }, this.saveDelayMs);
    this.saving.unref?.();
  }

  private save(): void {
    if (!this.file || !this.kept) return;
    const answers = [...this.kept].filter(([, kept]) => kept.sure).map(([key, kept]) => [key, kept.staleAt, kept.used, kept.preview]);
    try {
      writeFileAtomic(this.file, `${JSON.stringify({ version: 1, answers })}\n`, { mode: 0o600 });
    } catch (error) {
      console.warn(`[link-preview] could not keep previews: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async read(start: URL): Promise<Answer> {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    let url = start;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const address = await publicAddress(url.hostname, this.lookup);
      if (!address) return { preview: null, sure: true };
      const page = await this.fetchPage(url, address, signal);
      if (page.status >= 300 && page.status < 400 && page.location) {
        let next: URL | null;
        try { next = previewTarget(new URL(page.location, url).toString()); } catch { next = null; }
        if (!next) return { preview: null, sure: true };
        url = next;
        continue;
      }
      if (page.status === 429 || page.status >= 500) return { preview: null, sure: false };
      if (page.status !== 200 || !page.body) return { preview: null, sure: true };
      const meta = pageMeta(page.body, url);
      return { preview: meta ? { url: start.toString(), ...meta } : null, sure: true };
    }
    return { preview: null, sure: true };
  }
}
