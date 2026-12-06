import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { isSharedHost } from "../../shared/secure-form.ts";

export type SiteIconKind = "full" | "mark";

export interface SiteIcon {
  src: string;
  kind: SiteIconKind;
  size: number;
}

export interface SiteIconDeps {
  fetch(url: URL, init: RequestInit): Promise<Response>;
  addresses(host: string): Promise<readonly string[]>;
  now(): number;
  cacheDir?: string;
}

export interface SiteIconResolver {
  forHost(host: string): Promise<SiteIcon | null>;
  forImage(url: string): Promise<SiteIcon | null>;
}

interface Candidate {
  url: URL;
  kind: SiteIconKind;
  declared: number;
}

interface Budget {
  left: number;
  failed: boolean;
}

interface Fetched {
  url: URL;
  type: string;
  body: Buffer;
  hops: readonly string[];
}

interface Picture {
  mime: string;
  body: Buffer;
  size: number;
}

interface Kept {
  icon: SiteIcon | null;
  until: number;
}

const KEEP_FOUND_MS = 14 * 24 * 60 * 60 * 1000;
const KEEP_MISSING_MS = 24 * 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000;
const MEMORY_LIMIT = 500;
const PAGE_BYTES = 512 * 1024;
const ICON_BYTES = 256 * 1024;
const SVG_BYTES = 64 * 1024;
const REQUEST_MS = 5000;
const MAX_HOPS = 4;
const FETCHES_PER_SITE = 12;
const FETCHES_PER_PARENT = 5;
const GOOD_FULL_PX = 120;
const GOOD_MARK_PX = 96;
const SMALLEST_PX = 16;
const VECTOR_PX = 512;
const TOUCH_DEFAULT_PX = 180;
const BROWSER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const RESERVED_NAME = /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|home|corp|private|home\.arpa|test|example|invalid|onion|alt)$/;
const HOST_SHAPE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const NOT_A_HOST = /\.(?:png|jpe?g|gif|svg|webp|pdf|txt|md|json|js|mjs|ts|tsx|html?|zip|csv|xml|yml|yaml|sh|py|log)$/;
const PRIVATE_V4: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 8], [0x0a000000, 8], [0x64400000, 10], [0x7f000000, 8], [0xa9fe0000, 16], [0xac100000, 12],
  [0xc0000000, 24], [0xc0000200, 24], [0xc0586300, 24], [0xc0a80000, 16], [0xc6120000, 15], [0xc6336400, 24],
  [0xcb007100, 24], [0xe0000000, 4], [0xf0000000, 4],
];

export function siteIconHost(input: string | null | undefined): string | null {
  if (typeof input !== "string") return null;
  const text = input.trim().toLowerCase();
  if (!text || text.length > 2048) return null;
  let host: string;
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(text) ? text : `https://${text}`).hostname;
  } catch {
    return null;
  }
  host = host.replace(/\.+$/, "");
  if (host.startsWith("www.")) host = host.slice(4);
  if (!host || host.length > 253 || isIP(host) !== 0 || !HOST_SHAPE.test(host)) return null;
  return RESERVED_NAME.test(host) ? null : host;
}

export function siteNamedIn(text: string | null | undefined): string | null {
  if (typeof text !== "string") return null;
  for (const match of text.toLowerCase().matchAll(/(?<![\w@.-])(?:https?:\/\/)?((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24})(?![a-z0-9-])/g)) {
    const named = match[1]!;
    if (NOT_A_HOST.test(named)) continue;
    const host = siteIconHost(named);
    if (host) return host;
  }
  return null;
}

function ipv4Number(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    const byte = Number(part);
    if (!/^\d{1,3}$/.test(part) || byte > 255) return null;
    value = value * 256 + byte;
  }
  return value;
}

function publicV4(ip: string): boolean {
  const value = ipv4Number(ip);
  if (value === null) return false;
  return !PRIVATE_V4.some(([base, bits]) => Math.floor(value / 2 ** (32 - bits)) === Math.floor(base / 2 ** (32 - bits)));
}

export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return publicV4(ip);
  if (family !== 6) return false;
  const lower = ip.toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (mapped) return publicV4(mapped[1]!);
  const head = Number.parseInt(lower.split(":")[0] || "0", 16);
  if (!Number.isFinite(head) || (head & 0xe000) !== 0x2000) return false;
  return !lower.startsWith("2001:db8:") && !lower.startsWith("2001:0db8:") && !lower.startsWith("2002:");
}

function decodeEntities(value: string): string {
  return value.replace(/&amp;/g, "&").replace(/&#x2f;/gi, "/").replace(/&#47;/g, "/").replace(/&quot;/g, "\"");
}

function tagAttributes(tag: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const match of tag.matchAll(/([a-zA-Z:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    found[match[1]!.toLowerCase()] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return found;
}

export function declaredIcons(html: string, page: URL): Candidate[] {
  const found: Candidate[] = [];
  for (const match of html.slice(0, PAGE_BYTES).matchAll(/<link\b[^>]*>/gi)) {
    const attrs = tagAttributes(match[0]);
    const rel = (attrs.rel ?? "").toLowerCase().split(/\s+/);
    const touch = rel.includes("apple-touch-icon") || rel.includes("apple-touch-icon-precomposed");
    if (!touch && !rel.includes("icon")) continue;
    const href = attrs.href?.trim();
    if (!href || href === "data:,") continue;
    let url: URL;
    try {
      url = new URL(href, page);
    } catch {
      continue;
    }
    if (url.protocol !== "https:" && url.protocol !== "data:") continue;
    const vector = (attrs.type ?? "").includes("svg") || /\.svg$/i.test(url.pathname) || /^data:image\/svg/i.test(href);
    const sizes = (attrs.sizes ?? "").toLowerCase();
    const largest = Math.max(0, ...sizes.split(/\s+/).map((size) => Number.parseInt(size, 10) || 0));
    const declared = vector || sizes === "any" ? VECTOR_PX : largest || (touch ? TOUCH_DEFAULT_PX : 0);
    found.push({ url, kind: touch ? "full" : "mark", declared });
  }
  const rank = (candidate: Candidate) =>
    candidate.kind === "full" && candidate.declared >= GOOD_FULL_PX ? 4
      : candidate.kind === "mark" && candidate.declared >= GOOD_MARK_PX ? 3
        : candidate.kind === "full" ? 2 : 1;
  return found.sort((a, b) => rank(b) - rank(a) || b.declared - a.declared);
}

function pngWidth(body: Buffer): number {
  return body.length >= 24 && body.subarray(0, 8).equals(PNG_SIGNATURE) ? body.readUInt32BE(16) : 0;
}

function jpegWidth(body: Buffer): number {
  if (body.length < 4 || body[0] !== 0xff || body[1] !== 0xd8) return 0;
  let at = 2;
  while (at + 9 < body.length) {
    if (body[at] !== 0xff) return 0;
    const marker = body[at + 1]!;
    const length = body.readUInt16BE(at + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return body.readUInt16BE(at + 7);
    at += 2 + length;
  }
  return 0;
}

function webpWidth(body: Buffer): number {
  if (body.length < 30 || body.toString("ascii", 0, 4) !== "RIFF" || body.toString("ascii", 8, 12) !== "WEBP") return 0;
  const chunk = body.toString("ascii", 12, 16);
  if (chunk === "VP8 ") return body.readUInt16LE(26) & 0x3fff;
  if (chunk === "VP8L") return 1 + (((body[22]! & 0x3f) << 8) | body[21]!);
  if (chunk === "VP8X") return 1 + body.readUIntLE(24, 3);
  return 0;
}

function encodePng(width: number, height: number, rgba: Buffer): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const check = Buffer.alloc(4);
    check.writeUInt32BE(crc32(typed) >>> 0);
    return Buffer.concat([length, typed, check]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) rgba.copy(rows, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  return Buffer.concat([PNG_SIGNATURE, chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

function bitmapToPng(dib: Buffer): Picture | null {
  if (dib.length < 40) return null;
  const headerSize = dib.readUInt32LE(0);
  const width = dib.readInt32LE(4);
  const height = Math.abs(dib.readInt32LE(8)) / 2;
  if (headerSize < 40 || dib.readUInt16LE(14) !== 32 || width < 1 || width > 256 || height !== width) return null;
  const stride = width * 4;
  const maskStride = Math.ceil(width / 32) * 4;
  const maskAt = headerSize + stride * height;
  if (dib.length < maskAt) return null;
  let usesAlpha = false;
  for (let at = headerSize + 3; at < maskAt; at += 4) if (dib[at] !== 0) usesAlpha = true;
  const rgba = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const row = headerSize + (height - 1 - y) * stride;
    const maskRow = maskAt + (height - 1 - y) * maskStride;
    for (let x = 0; x < width; x += 1) {
      const from = row + x * 4;
      const to = (y * width + x) * 4;
      rgba[to] = dib[from + 2]!;
      rgba[to + 1] = dib[from + 1]!;
      rgba[to + 2] = dib[from]!;
      const masked = ((dib[maskRow + (x >> 3)] ?? 0) >> (7 - (x & 7))) & 1;
      rgba[to + 3] = usesAlpha ? dib[from + 3]! : masked ? 0 : 255;
    }
  }
  return { mime: "image/png", body: encodePng(width, height, rgba), size: width };
}

function largestIcoPicture(body: Buffer): Picture | null {
  if (body.length < 6 || body.readUInt16LE(0) !== 0 || body.readUInt16LE(2) !== 1) return null;
  const entries: Array<{ size: number; data: Buffer }> = [];
  for (let index = 0; index < body.readUInt16LE(4); index += 1) {
    const at = 6 + index * 16;
    if (at + 16 > body.length) break;
    const length = body.readUInt32LE(at + 8);
    const offset = body.readUInt32LE(at + 12);
    if (offset + length > body.length) continue;
    entries.push({ size: body[at] || 256, data: body.subarray(offset, offset + length) });
  }
  for (const entry of entries.sort((a, b) => b.size - a.size)) {
    const width = pngWidth(entry.data);
    if (width) return { mime: "image/png", body: Buffer.from(entry.data), size: width };
    const converted = bitmapToPng(entry.data);
    if (converted) return converted;
  }
  return null;
}

export function lightSvg(text: string): string | null {
  const start = text.search(/<svg[\s>]/i);
  if (start < 0 || /<script|<foreignobject|javascript:|<iframe|<!entity/i.test(text)) return null;
  return text.slice(start).replace(/@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)\s*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/gi, "");
}

export function iconPicture(body: Buffer): Picture | null {
  const png = pngWidth(body);
  if (png) return { mime: "image/png", body, size: png };
  const ico = largestIcoPicture(body);
  if (ico) return ico;
  const jpeg = jpegWidth(body);
  if (jpeg) return { mime: "image/jpeg", body, size: jpeg };
  const webp = webpWidth(body);
  if (webp) return { mime: "image/webp", body, size: webp };
  if (body.length >= 10 && body.toString("ascii", 0, 3) === "GIF") return { mime: "image/gif", body, size: body.readUInt16LE(6) };
  if (body.length <= SVG_BYTES) {
    const svg = lightSvg(body.toString("utf8"));
    if (svg) return { mime: "image/svg+xml", body: Buffer.from(svg, "utf8"), size: VECTOR_PX };
  }
  return null;
}

function inlinePicture(url: URL): Picture | null {
  const match = /^data:([^;,]+)(;base64)?,(.*)$/is.exec(url.href);
  if (!match) return null;
  try {
    const body = match[2] ? Buffer.from(match[3]!, "base64") : Buffer.from(decodeURIComponent(match[3]!), "utf8");
    return body.length <= ICON_BYTES ? iconPicture(body) : null;
  } catch {
    return null;
  }
}

async function readCapped(response: Response, limit: number, keepHead: boolean): Promise<Buffer | null> {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      if (!keepHead) return null;
      chunks.push(Buffer.from(value.subarray(0, value.byteLength - (total - limit))));
      break;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

function sameSite(a: string, b: string): boolean {
  return a.replace(/^www\./, "") === b.replace(/^www\./, "");
}

function parentHost(host: string): string | null {
  const labels = host.split(".");
  if (labels.length < 3) return null;
  const parent = labels.slice(1).join(".");
  return isSharedHost(parent) ? null : siteIconHost(parent);
}

function keyFile(dir: string, key: string): string {
  return join(dir, `${createHash("sha256").update(key).digest("hex").slice(0, 40)}.json`);
}

export function defaultSiteIconDeps(cacheDir?: string): SiteIconDeps {
  return {
    fetch: (url, init) => fetch(url, init),
    addresses: async (host) => (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address),
    now: () => Date.now(),
    ...(cacheDir ? { cacheDir } : {}),
  };
}

export function createSiteIconResolver(deps: SiteIconDeps): SiteIconResolver {
  const memory = new Map<string, Kept>();
  const pending = new Map<string, Promise<SiteIcon | null>>();

  async function allowed(url: URL): Promise<boolean> {
    if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return false;
    const host = url.hostname.toLowerCase();
    if (isIP(host.replace(/^\[|\]$/g, "")) !== 0 || !HOST_SHAPE.test(host) || RESERVED_NAME.test(host)) return false;
    const found = await deps.addresses(host).catch(() => [] as readonly string[]);
    return found.length > 0 && found.every(isPublicAddress);
  }

  async function get(url: URL, accept: string, limit: number, keepHead: boolean, budget: Budget): Promise<Fetched | null> {
    let current = url;
    const hops: string[] = [];
    for (let hop = 0; hop < MAX_HOPS; hop += 1) {
      if (budget.left <= 0 || !(await allowed(current))) return null;
      hops.push(current.hostname.toLowerCase());
      budget.left -= 1;
      let response: Response;
      try {
        response = await deps.fetch(current, {
          redirect: "manual",
          headers: { accept, "user-agent": BROWSER_AGENT },
          signal: AbortSignal.timeout(REQUEST_MS),
        });
      } catch {
        budget.failed = true;
        return null;
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => undefined);
        if (!location) return null;
        try {
          current = new URL(location, current);
        } catch {
          return null;
        }
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status >= 500) budget.failed = true;
        return null;
      }
      const body = await readCapped(response, limit, keepHead).catch(() => null);
      if (!body) return null;
      return { url: current, type: (response.headers.get("content-type") ?? "").toLowerCase(), body, hops };
    }
    return null;
  }

  async function picture(candidate: Candidate, budget: Budget): Promise<Picture | null> {
    if (candidate.url.protocol === "data:") return inlinePicture(candidate.url);
    const fetched = await get(candidate.url, "image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5", ICON_BYTES, false, budget);
    if (!fetched || fetched.type.includes("text/html")) return null;
    return iconPicture(fetched.body);
  }

  function toIcon(found: Picture, kind: SiteIconKind): SiteIcon {
    return { src: `data:${found.mime};base64,${found.body.toString("base64")}`, kind, size: found.size };
  }

  async function bestFor(host: string, budget: Budget): Promise<SiteIcon | null> {
    const site = new URL(`https://${host}/`);
    if (!(await allowed(site))) return null;
    const page = await get(site, "text/html,application/xhtml+xml", PAGE_BYTES, true, budget);
    const landedHome = page !== null && sameSite(page.url.hostname, host);
    const touch: Candidate = { url: new URL("/apple-touch-icon.png", site), kind: "full", declared: TOUCH_DEFAULT_PX };
    const favicon: Candidate = { url: new URL("/favicon.ico", site), kind: "mark", declared: 32 };
    const passedThrough = page && !landedHome
      ? [...new Set(page.hops)].filter((hop) => !sameSite(hop, host) && !sameSite(hop, page.url.hostname))
      : [];
    const candidates: Candidate[] = landedHome && /html|xml/.test(page.type)
      ? [...declaredIcons(page.body.toString("utf8"), page.url), touch, favicon]
      : [...passedThrough.map((hop): Candidate => ({ url: new URL(`https://${hop}/favicon.ico`), kind: "mark", declared: 32 })), favicon, touch];
    candidates.push({ url: new URL(`https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=128`), kind: "mark", declared: 128 });
    let best: { icon: SiteIcon; score: number } | null = null;
    const tried = new Set<string>();
    for (const candidate of candidates) {
      if (tried.has(candidate.url.href) || (budget.left <= 0 && candidate.url.protocol !== "data:")) continue;
      tried.add(candidate.url.href);
      const found = await picture(candidate, budget);
      if (!found || found.size < SMALLEST_PX) continue;
      const kind: SiteIconKind = candidate.kind === "full" && found.mime !== "image/svg+xml" ? "full" : "mark";
      const score = kind === "full" ? found.size * 1.25 : found.size;
      if (!best || score > best.score) best = { icon: toIcon(found, kind), score };
      if ((kind === "full" && found.size >= GOOD_FULL_PX) || (kind === "mark" && found.size >= GOOD_MARK_PX)) break;
    }
    return best?.icon ?? null;
  }

  async function kept(key: string): Promise<Kept | undefined> {
    const now = deps.now();
    const inMemory = memory.get(key);
    if (inMemory && inMemory.until > now) return inMemory;
    if (!deps.cacheDir) return undefined;
    try {
      const stored = JSON.parse(await readFile(keyFile(deps.cacheDir, key), "utf8")) as { key?: unknown; until?: unknown; icon?: unknown };
      if (stored.key !== key || typeof stored.until !== "number" || stored.until <= now) return undefined;
      const icon = stored.icon as SiteIcon | null;
      const entry = { icon: icon && typeof icon.src === "string" ? icon : null, until: stored.until };
      remember(key, entry);
      return entry;
    } catch {
      return undefined;
    }
  }

  function remember(key: string, entry: Kept): void {
    memory.delete(key);
    memory.set(key, entry);
    while (memory.size > MEMORY_LIMIT) memory.delete(memory.keys().next().value!);
  }

  async function store(key: string, icon: SiteIcon | null, failed: boolean): Promise<void> {
    const until = deps.now() + (icon ? KEEP_FOUND_MS : failed ? RETRY_AFTER_FAILURE_MS : KEEP_MISSING_MS);
    remember(key, { icon, until });
    if (!deps.cacheDir || (!icon && failed)) return;
    const file = keyFile(deps.cacheDir, key);
    try {
      await mkdir(deps.cacheDir, { recursive: true });
      await writeFile(`${file}.tmp`, JSON.stringify({ key, until, icon }));
      await rename(`${file}.tmp`, file);
    } catch {
      return;
    }
  }

  function once(key: string, work: () => Promise<{ icon: SiteIcon | null; failed: boolean }>): Promise<SiteIcon | null> {
    const running = pending.get(key);
    if (running) return running;
    const task = (async () => {
      const cached = await kept(key);
      if (cached) return cached.icon;
      const { icon, failed } = await work();
      await store(key, icon, failed);
      return icon;
    })().finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }

  return {
    forHost(input) {
      const host = siteIconHost(input);
      if (!host) return Promise.resolve(null);
      return once(`host:${host}`, async () => {
        const budget: Budget = { left: FETCHES_PER_SITE, failed: false };
        const own = await bestFor(host, budget);
        if (own) return { icon: own, failed: false };
        const parent = parentHost(host);
        if (!parent) return { icon: null, failed: budget.failed };
        const parentBudget: Budget = { left: FETCHES_PER_PARENT, failed: false };
        const inherited = await bestFor(parent, parentBudget);
        return { icon: inherited, failed: budget.failed || parentBudget.failed };
      });
    },
    forImage(input) {
      let url: URL;
      try {
        url = new URL(input);
      } catch {
        return Promise.resolve(null);
      }
      if (url.protocol !== "https:") return Promise.resolve(null);
      return once(`image:${url.href}`, async () => {
        const budget: Budget = { left: MAX_HOPS, failed: false };
        const found = await picture({ url, kind: "mark", declared: 0 }, budget);
        return { icon: found && found.size >= SMALLEST_PX ? toIcon(found, "mark") : null, failed: budget.failed };
      });
    },
  };
}
