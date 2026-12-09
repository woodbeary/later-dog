import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import {
  messageFileDisposition,
  messageFileDownloadName,
  openMessageFile,
  openMessageFolderEntry,
  type OpenedMessageFile,
} from "../message-file.ts";

export const FILE_LINK_MS = 2 * 60_000;
export const FILE_LINK_PATH = "/api/files/links/";
const LINK_ID = /^[A-Za-z0-9_-]{32}$/;

export interface FileLinkTarget {
  href: string;
  roots: readonly string[];
  entry?: string;
  downloadName?: string;
}

export class FileLinks {
  readonly #links = new Map<string, { target: FileLinkTarget; ends: number }>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  issue(target: FileLinkTarget): string {
    this.#forgetEnded();
    const id = randomBytes(24).toString("base64url");
    this.#links.set(id, { target, ends: this.#now() + FILE_LINK_MS });
    return `${FILE_LINK_PATH}${id}`;
  }

  target(path: string): FileLinkTarget | null {
    this.#forgetEnded();
    if (!path.startsWith(FILE_LINK_PATH)) return null;
    const id = path.slice(FILE_LINK_PATH.length);
    return LINK_ID.test(id) ? this.#links.get(id)?.target ?? null : null;
  }

  get size(): number {
    return this.#links.size;
  }

  #forgetEnded(): void {
    const now = this.#now();
    for (const [id, link] of this.#links) if (link.ends <= now) this.#links.delete(id);
  }
}

export function openLinkedFile(target: FileLinkTarget): Promise<OpenedMessageFile> {
  return target.entry === undefined
    ? openMessageFile(target.href, target.roots)
    : openMessageFolderEntry(target.href, target.entry, target.roots);
}

export async function sendMessageFile(
  res: ServerResponse,
  file: OpenedMessageFile,
  shown: { preview: true } | { preview: false; downloadName: string | undefined },
): Promise<void> {
  res.writeHead(200, {
    "content-type": file.mime,
    "content-length": String(file.bytes),
    "content-disposition": shown.preview ? "inline" : messageFileDisposition(messageFileDownloadName(shown.downloadName, file.name)),
    "cache-control": shown.preview ? "private, max-age=3600" : "private, no-store",
    "cdn-cache-control": "no-store",
    "cloudflare-cdn-cache-control": "no-store",
    pragma: "no-cache",
    vary: "Authorization",
    "x-content-type-options": "nosniff",
    ...(shown.preview ? { "cross-origin-resource-policy": "same-origin", "referrer-policy": "no-referrer" } : {}),
  });
  if (file.bytes === 0) {
    await file.handle.close();
    res.end();
    return;
  }
  const stream = file.handle.createReadStream({ start: 0, end: file.bytes - 1, autoClose: true });
  stream.on("error", () => res.destroy());
  res.on("error", () => stream.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}
