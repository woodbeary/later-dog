import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { redactSecretsInText } from "../shared/redact.ts";
import { writeFileAtomic } from "./atomic.ts";
import { markedRead, readText, type ReadTextSource } from "./laterdog/read-text.ts";

export const TOOL_RESULT_PREVIEW_CHARS = 16_000;
export const TOOL_RESULT_MAX_CHARS = 128 * 1024;
export const TOOL_RESULT_TTL_MS = 60 * 60_000;
const MAX_RESULTS = 128;
const MAX_RESULTS_PER_OWNER = 16;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_OWNER_BYTES = 2 * 1024 * 1024;
const MAX_FILE_BYTES = 1024 * 1024;
const SAVED_FILE = /^(r-[0-9a-f-]{36})\.json$/;
const SOURCES: readonly string[] = ["mail", "texts", "phone", "another dog", "your tasks"] satisfies readonly ReadTextSource[];

export function toolResultPrefix(text: string, chars: number): string {
  const prefix = text.slice(0, chars);
  const last = prefix.charCodeAt(prefix.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? prefix.slice(0, -1) : prefix;
}

type Owner = { botId: string; threadId: string };
type SavedResult = Owner & { text: string; bytes: number; expiresAt: number; truncated: boolean; source?: ReadTextSource };

export class ToolResults {
  private readonly results = new Map<string, SavedResult>();
  private readonly now: () => number;
  private readonly dir: string | undefined;

  constructor(now: () => number = Date.now, dir?: string) {
    this.now = now;
    this.dir = dir;
    this.load();
  }

  private path(id: string): string {
    return join(this.dir!, `${id}.json`);
  }

  private load(): void {
    if (!this.dir) return;
    let names: string[];
    try { names = readdirSync(this.dir); } catch { return; }
    const now = this.now();
    const found: Array<[string, SavedResult]> = [];
    for (const name of names) {
      const file = join(this.dir, name);
      const id = SAVED_FILE.exec(name)?.[1];
      const result = id ? readSaved(file) : null;
      if (id && result && result.expiresAt > now && result.expiresAt <= now + TOOL_RESULT_TTL_MS) found.push([id, result]);
      else removeFile(file);
    }
    for (const [id, result] of found.sort(([, a], [, b]) => a.expiresAt - b.expiresAt)) this.results.set(id, result);
    for (const [, result] of found) this.evict(result);
  }

  private persist(id: string, { bytes: _, ...saved }: SavedResult): void {
    if (!this.dir) return;
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writeFileAtomic(this.path(id), JSON.stringify(saved), { mode: 0o600, durable: false });
    } catch (error) {
      console.warn(`[tool-results] a saved result will not survive a restart: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private drop(id: string): void {
    this.results.delete(id);
    if (this.dir) removeFile(this.path(id));
  }

  private expire(): void {
    const now = this.now();
    for (const [id, result] of this.results) {
      if (result.expiresAt <= now) this.drop(id);
    }
  }

  private evict(owner: Owner): void {
    for (const ownOnly of [true, false]) {
      const entries = [...this.results].filter(([, entry]) => !ownOnly ||
        (entry.botId === owner.botId && entry.threadId === owner.threadId));
      let bytes = entries.reduce((sum, [, entry]) => sum + entry.bytes, 0);
      let count = entries.length;
      for (const [oldId, entry] of entries) {
        if (bytes <= (ownOnly ? MAX_OWNER_BYTES : MAX_BYTES) && count <= (ownOnly ? MAX_RESULTS_PER_OWNER : MAX_RESULTS)) break;
        this.drop(oldId);
        bytes -= entry.bytes;
        count--;
      }
    }
  }

  private shaped(owner: Owner, text: string, truncated: boolean): SavedResult {
    const cleaned = redactSecretsInText(text);
    const read = markedRead(cleaned);
    const marked = read && !read.after ? read : null;
    const redacted = marked ? marked.body : cleaned;
    const bounded = toolResultPrefix(redacted, TOOL_RESULT_MAX_CHARS);
    return { botId: owner.botId, threadId: owner.threadId, text: bounded, bytes: Buffer.byteLength(bounded),
      expiresAt: this.now() + TOOL_RESULT_TTL_MS, truncated: truncated || bounded.length < redacted.length,
      ...(marked ? { source: marked.source } : {}) };
  }

  private add(id: string, result: SavedResult) {
    this.results.set(id, result);
    this.persist(id, result);
    this.evict(result);
    return { id, length: result.text.length, truncated: result.truncated, expiresAt: result.expiresAt };
  }

  save(owner: Owner, text: string, truncated = false) {
    this.expire();
    return this.add(`r-${randomUUID()}`, this.shaped(owner, text, truncated));
  }

  keep(owner: Owner, text: string) {
    this.expire();
    const result = this.shaped(owner, text, false);
    const same = [...this.results].find(([, entry]) => entry.botId === owner.botId && entry.threadId === owner.threadId
      && entry.source === result.source && entry.text === result.text);
    if (!same) return this.add(`r-${randomUUID()}`, result);
    this.results.delete(same[0]);
    return this.add(same[0], result);
  }

  forget(threadIds: readonly string[]): void {
    for (const [id, result] of this.results) {
      if (threadIds.includes(result.threadId)) this.drop(id);
    }
  }

  read(owner: Owner, id: string, offset: number) {
    this.expire();
    const result = this.results.get(id);
    if (!result || result.botId !== owner.botId || result.threadId !== owner.threadId) return null;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > result.text.length) return null;
    const char = result.text.charCodeAt(offset);
    const start = char >= 0xdc00 && char <= 0xdfff ? Math.max(0, offset - 1) : offset;
    const slice = toolResultPrefix(result.text.slice(start), TOOL_RESULT_PREVIEW_CHARS);
    const text = result.source ? readText(result.source, slice) : slice;
    return { id, text, offset: start, nextOffset: start + slice.length, length: result.text.length,
      truncated: result.truncated, expiresAt: result.expiresAt };
  }
}

function removeFile(path: string): void {
  try { rmSync(path, { force: true }); } catch {}
}

function readSaved(path: string): SavedResult | null {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    const { botId, threadId, text, expiresAt, truncated, source } = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (typeof botId !== "string" || typeof threadId !== "string" || typeof text !== "string" || text.length > TOOL_RESULT_MAX_CHARS
      || typeof expiresAt !== "number" || typeof truncated !== "boolean"
      || (source !== undefined && !(typeof source === "string" && SOURCES.includes(source)))) return null;
    return { botId, threadId, text, bytes: Buffer.byteLength(text), expiresAt, truncated,
      ...(source ? { source: source as ReadTextSource } : {}) };
  } catch {
    return null;
  }
}
