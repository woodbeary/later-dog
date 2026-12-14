import { QUICK_LOOK_KINDS } from "@/lib/quick-look";
import { TABLE_FILE_MAX_BYTES, tableDelimiter } from "@/lib/table-data";

export type FilePreviewKind = "pdf" | "image" | "video" | "audio" | "table" | "markdown" | "html" | "code" | "text" | "quicklook" | "unknown";

export interface FilePreviewType {
  kind: FilePreviewKind;
  mime?: string;
  lang?: string;
  delimiter?: "," | "\t";
}

export interface PreviewFolderListing {
  name: string;
  entries: { name: string; bytes: number; mime: string }[];
  truncated: boolean;
}

export type LoadedPreview =
  | { kind: "folder"; listing: PreviewFolderListing }
  | { kind: "large"; bytes: number }
  | { kind: "none"; bytes: number }
  | { kind: "quicklook"; bytes: number }
  | { kind: "pdf" | "image" | "video" | "audio"; blob: Blob; bytes: number }
  | { kind: "table"; text: string; delimiter: "," | "\t"; bytes: number }
  | { kind: "markdown" | "html" | "code" | "text"; text: string; lang?: string; truncated: boolean; bytes: number };

export const FILE_PREVIEW_MAX_BYTES = 50 * 1024 * 1024;
export const TEXT_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
export const HIGHLIGHT_MAX_CHARS = 256 * 1024;
export const MARKDOWN_RENDER_MAX_CHARS = 512 * 1024;
const SNIFF_BYTES = 8 * 1024;

const MEDIA_TYPES: Record<string, { kind: "image" | "video" | "audio"; mime: string }> = {
  png: { kind: "image", mime: "image/png" },
  jpg: { kind: "image", mime: "image/jpeg" },
  jpeg: { kind: "image", mime: "image/jpeg" },
  gif: { kind: "image", mime: "image/gif" },
  webp: { kind: "image", mime: "image/webp" },
  avif: { kind: "image", mime: "image/avif" },
  bmp: { kind: "image", mime: "image/bmp" },
  ico: { kind: "image", mime: "image/x-icon" },
  svg: { kind: "image", mime: "image/svg+xml" },
  mp4: { kind: "video", mime: "video/mp4" },
  m4v: { kind: "video", mime: "video/mp4" },
  mov: { kind: "video", mime: "video/quicktime" },
  webm: { kind: "video", mime: "video/webm" },
  ogv: { kind: "video", mime: "video/ogg" },
  mp3: { kind: "audio", mime: "audio/mpeg" },
  m4a: { kind: "audio", mime: "audio/mp4" },
  aac: { kind: "audio", mime: "audio/aac" },
  wav: { kind: "audio", mime: "audio/wav" },
  ogg: { kind: "audio", mime: "audio/ogg" },
  oga: { kind: "audio", mime: "audio/ogg" },
  opus: { kind: "audio", mime: "audio/ogg" },
  flac: { kind: "audio", mime: "audio/flac" },
};

const CODE_LANGS: Record<string, string> = {
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx",
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx",
  json: "json", jsonc: "jsonc", json5: "json5",
  sh: "bash", bash: "bash", zsh: "bash", ps1: "powershell", fish: "fish",
  py: "python", css: "css", scss: "scss", sass: "sass", less: "less",
  yaml: "yaml", yml: "yaml", toml: "toml", xml: "xml", plist: "xml",
  c: "c", h: "c", cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp",
  cs: "csharp", rs: "rust", go: "go", rb: "ruby", php: "php", java: "java",
  kt: "kotlin", kts: "kotlin", swift: "swift", dart: "dart", r: "r", lua: "lua",
  sql: "sql", graphql: "graphql", gql: "graphql", proto: "proto",
  diff: "diff", patch: "diff", mdx: "mdx",
};
const NAMED_LANGS: Record<string, string> = { dockerfile: "dockerfile", makefile: "makefile" };
const TEXT_EXTENSIONS = new Set(["txt", "text", "log", "ini", "cfg", "conf", "env", "properties", "srt", "vtt", "jsonl", "ndjson", "rst", "adoc", "tex"]);
const MARKDOWN_EXTENSIONS = new Set(["md", "markdown", "mdown", "mkd"]);
const HTML_EXTENSIONS = new Set(["html", "htm", "xhtml"]);
const IN_APP_QUICK_LOOK = new Set(["pdf", "csv", "tsv"]);

export function fileBaseName(name: string): string {
  return name.split(/[\\/]/).at(-1) ?? name;
}

export function fileExtension(name: string): string {
  const base = fileBaseName(name);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

export function filePreviewType(name: string): FilePreviewType {
  const extension = fileExtension(name);
  if (extension === "pdf") return { kind: "pdf", mime: "application/pdf" };
  const media = MEDIA_TYPES[extension];
  if (media) return { kind: media.kind, mime: media.mime };
  const delimiter = tableDelimiter(name);
  if (delimiter) return { kind: "table", delimiter };
  if (MARKDOWN_EXTENSIONS.has(extension)) return { kind: "markdown", lang: "markdown" };
  if (HTML_EXTENSIONS.has(extension)) return { kind: "html", lang: "html" };
  const lang = CODE_LANGS[extension] ?? NAMED_LANGS[fileBaseName(name).toLowerCase()];
  if (lang) return { kind: "code", lang };
  if (TEXT_EXTENSIONS.has(extension)) return { kind: "text" };
  if (QUICK_LOOK_KINDS.has(extension) && !IN_APP_QUICK_LOOK.has(extension)) return { kind: "quicklook" };
  return { kind: "unknown" };
}

export function opensInQuickLookFirst(name: string, bridge: Window["laterdog"] | undefined): boolean {
  return filePreviewType(name).kind === "quicklook" && Boolean(bridge?.previewFile);
}

export function looksLikeText(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, SNIFF_BYTES);
  let control = 0;
  for (const byte of sample) {
    if (byte === 0) return false;
    if (byte < 9 || (byte > 13 && byte < 32)) control += 1;
  }
  if (sample.length && control / sample.length > 0.05) return false;
  return decodeText(sample, true) !== null;
}

export function decodeText(bytes: Uint8Array, partial: boolean): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: partial });
  } catch {
    return null;
  }
}

export function previewSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`;
}

export function previewCaption(name: string, bytes: number): string {
  const extension = fileExtension(name).toUpperCase();
  return [extension, bytes > 0 ? previewSize(bytes) : ""].filter(Boolean).join(" · ");
}

export const HTML_PREVIEW_POLICY = "default-src 'none'; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'; font-src data:";

export function htmlPreviewDocument(html: string): string {
  return `<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_POLICY}">${html}`;
}

async function readCapped(response: Response, cap: number, signal: AbortSignal): Promise<{ bytes: Uint8Array; more: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(0), more: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  let more = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const part = await reader.read();
      if (part.done) break;
      const room = cap - size;
      if (part.value.byteLength > room) {
        if (room > 0) chunks.push(part.value.subarray(0, room));
        size += Math.max(room, 0);
        more = true;
        break;
      }
      chunks.push(part.value);
      size += part.value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return { bytes, more };
}

export async function readPreview(response: Response, name: string, signal: AbortSignal): Promise<LoadedPreview> {
  if (response.headers.get("x-laterdog-folder") === "1") {
    return { kind: "folder", listing: await response.json() as PreviewFolderListing };
  }
  const declared = Number(response.headers.get("content-length")) || 0;
  const type = filePreviewType(name);
  if (type.kind === "quicklook") {
    await response.body?.cancel().catch(() => {});
    return { kind: "quicklook", bytes: declared };
  }
  if (type.kind === "pdf" || type.kind === "image" || type.kind === "video" || type.kind === "audio") {
    if (declared > FILE_PREVIEW_MAX_BYTES) {
      await response.body?.cancel().catch(() => {});
      return { kind: "large", bytes: declared };
    }
    const { bytes, more } = await readCapped(response, FILE_PREVIEW_MAX_BYTES, signal);
    if (more) return { kind: "large", bytes: declared || bytes.byteLength };
    if (!bytes.byteLength) return { kind: "none", bytes: 0 };
    return { kind: type.kind, blob: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: type.mime }), bytes: bytes.byteLength };
  }
  if (type.kind === "table") {
    if (declared > TABLE_FILE_MAX_BYTES) {
      await response.body?.cancel().catch(() => {});
      return { kind: "large", bytes: declared };
    }
    const { bytes, more } = await readCapped(response, TABLE_FILE_MAX_BYTES, signal);
    if (more) return { kind: "large", bytes: declared || bytes.byteLength };
    const text = decodeText(bytes, false);
    if (text === null) return { kind: "none", bytes: bytes.byteLength };
    return { kind: "table", text, delimiter: type.delimiter!, bytes: bytes.byteLength };
  }
  const { bytes, more } = await readCapped(response, TEXT_PREVIEW_MAX_BYTES, signal);
  const size = Math.max(declared, bytes.byteLength);
  if (type.kind === "unknown" && !looksLikeText(bytes)) return { kind: "none", bytes: size };
  const text = decodeText(bytes, more);
  if (text === null) return { kind: "none", bytes: size };
  return { kind: type.kind === "unknown" ? "text" : type.kind, text, ...(type.lang ? { lang: type.lang } : {}), truncated: more, bytes: size };
}
