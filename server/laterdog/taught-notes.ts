import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "../atomic.ts";
import { factIdentity, lineFactIdentity, parseMemoryEntries } from "../memory-entries.ts";
import { journalMemoryDelete, journalMemoryWrite, unifiedDiff, type MemoryJournalEntry } from "../memory-journal.ts";
import { MemoryStoreError, hashMemoryText } from "../memory-store.ts";
import { topicBody } from "../memory-topics.ts";
import type { Message } from "../store.ts";
import { memoryFilesReady, syncMemoryIndexFrom, withMemoryLogLock } from "../workspace.ts";
import { isPersonText } from "./rewind.ts";

export type TaughtVia = "capture" | "log" | "turn";

export interface TaughtBlock {
  path: string;
  added: string[];
  removed: string[];
  after: string | null;
}

export interface TaughtEntry {
  id: string;
  threadId: string;
  asks: string[];
  via: TaughtVia;
  at: number;
  blocks: TaughtBlock[];
  created: string[];
}

export interface TextChange {
  path: string;
  before: string | null;
  after: string | null;
}

export interface TaughtFiles {
  read(botId: string): Promise<Map<string, string>>;
  write(botId: string, path: string, text: string, opts: { basedOn: string; threadId: string }): Promise<boolean>;
  remove(botId: string, path: string, opts: { threadId: string }): Promise<void>;
  refresh(botId: string): Promise<void>;
}

export interface TaughtNotesDeps {
  dir: string;
  dropped: (threadId: string, messageId: string) => boolean;
  files: TaughtFiles;
  recapture?: (botId: string, threadId: string, asks: readonly string[]) => void;
  log?: (line: string) => void;
  now?: () => number;
  retryMs?: readonly number[];
}

export const TAUGHT_KEEP_MS = 14 * 24 * 60 * 60_000;
export const TAUGHT_PER_DOG = 1_500;
const SAVE_DELAY_MS = 2_000;
const WRITE_TRIES = 3;
const RETRY_MS = [30_000, 120_000, 480_000] as const;
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

const isLog = (path: string) => path.startsWith("memory/log/");

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function joinLines(lines: readonly string[], like: string): string {
  if (!lines.length) return "";
  return `${lines.join("\n")}${like === "" || like.endsWith("\n") ? "\n" : ""}`;
}

export function blocksFromDiff(path: string, diff: string): TaughtBlock[] {
  const lines = diff.split("\n");
  const blocks: TaughtBlock[] = [];
  let index = lines.findIndex((line) => HUNK.test(line));
  while (index >= 0) {
    const hunk = HUNK.exec(lines[index]!)!;
    let oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
    let newLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
    const found: TaughtBlock[] = [];
    let open: TaughtBlock | null = null;
    let previous: string | null = null;
    for (index += 1; index < lines.length && (oldLeft > 0 || newLeft > 0); index += 1) {
      const line = lines[index]!;
      const text = line.slice(1);
      if (line.startsWith(" ")) {
        open = null;
        previous = text;
        oldLeft -= 1;
        newLeft -= 1;
      } else if (line.startsWith("-") || line.startsWith("+")) {
        if (!open) {
          open = { path, added: [], removed: [], after: previous };
          found.push(open);
        }
        if (line.startsWith("-")) {
          open.removed.push(text);
          oldLeft -= 1;
        } else {
          open.added.push(text);
          newLeft -= 1;
        }
      } else break;
    }
    if (oldLeft > 0 || newLeft > 0) break;
    blocks.push(...found);
    const next = lines.slice(index).findIndex((line) => HUNK.test(line));
    index = next < 0 ? -1 : index + next;
  }
  return blocks;
}

export function blocksFromTexts(path: string, before: string | null, after: string | null): TaughtBlock[] {
  return blocksFromDiff(path, unifiedDiff(before ?? "", after ?? "", path, Number.MAX_SAFE_INTEGER).text);
}

function runAt(lines: readonly string[], run: readonly string[], after: string | null): number {
  let found = -1;
  for (let at = 0; at + run.length <= lines.length; at += 1) {
    if (!run.every((line, offset) => lines[at + offset] === line)) continue;
    if ((at === 0 ? null : lines[at - 1]) === after) return at;
    found = at;
  }
  return found;
}

export function takeBack(text: string, block: TaughtBlock, claimed: (line: string) => boolean = () => false): { text: string; unfound: string[]; changed: number } {
  const lines = splitLines(text);
  const unfound: string[] = [];
  let changed = 0;
  let at = block.added.length ? runAt(lines, block.added, block.after) : -1;
  if (at >= 0) {
    const keep = block.added.filter(claimed);
    lines.splice(at, block.added.length, ...keep);
    changed += block.added.length - keep.length;
    at += keep.length;
  } else {
    for (const line of block.added) {
      if (claimed(line)) continue;
      const index = lines.lastIndexOf(line);
      if (index < 0) {
        unfound.push(line);
        continue;
      }
      lines.splice(index, 1);
      changed += 1;
      if (at < 0 || index < at) at = index;
    }
  }
  const missing = block.removed.filter((line) => line.trim() && !lines.includes(line));
  if (missing.length) {
    const anchor = at >= 0 ? at : block.after === null ? 0 : lines.lastIndexOf(block.after) + 1 || lines.length;
    lines.splice(anchor, 0, ...missing);
    changed += missing.length;
  }
  return { text: changed ? joinLines(lines, text) : text, unfound, changed };
}

function takeBackElsewhere(files: Map<string, string>, from: string, line: string, keptFacts: ReadonlySet<string>, keptLines: ReadonlySet<string>): boolean {
  if (keptLines.has(line)) return false;
  for (const [path, text] of files) {
    if (path === from || isLog(path)) continue;
    const lines = splitLines(text);
    const index = lines.lastIndexOf(line);
    if (index < 0) continue;
    lines.splice(index, 1);
    files.set(path, joinLines(lines, text));
    return true;
  }
  const wanted = parseMemoryEntries(line)[0];
  if (!wanted || wanted.struck) return false;
  const identity = factIdentity(wanted.body);
  if (!identity || keptFacts.has(identity)) return false;
  for (const [path, text] of files) {
    if (isLog(path)) continue;
    const entry = parseMemoryEntries(text).find((candidate) => candidate.date === wanted.date && factIdentity(candidate.body) === identity);
    if (!entry) continue;
    const lines = text.split("\n");
    lines.splice(entry.line, entry.end - entry.line);
    files.set(path, lines.join("\n"));
    return true;
  }
  return false;
}

export function takeBackEntries(files: Map<string, string>, gone: readonly TaughtEntry[], kept: readonly TaughtEntry[]): number {
  const keptLines = new Set(kept.flatMap((entry) => entry.blocks.flatMap((block) => block.added)));
  const keptFacts = new Set([...keptLines].map(lineFactIdentity).filter(Boolean));
  let taken = 0;
  for (const entry of gone) {
    for (const block of entry.blocks) {
      const current = files.get(block.path);
      if (current === undefined && isLog(block.path)) continue;
      const result = takeBack(current ?? "", block, (line) => keptLines.has(line));
      if (result.changed && (current !== undefined || result.text)) files.set(block.path, result.text);
      taken += result.changed;
      if (isLog(block.path)) continue;
      for (const line of result.unfound) if (takeBackElsewhere(files, block.path, line, keptFacts, keptLines)) taken += 1;
    }
  }
  return taken;
}

function emptied(path: string, text: string, created: ReadonlySet<string>): boolean {
  if (path === "MEMORY.md") return false;
  if (isLog(path)) return !text.trim();
  return created.has(path) && !topicBody(text);
}

function entryOf(value: unknown): TaughtEntry | null {
  if (!value || typeof value !== "object") return null;
  const { id, threadId, asks, via, at, blocks, created } = value as Record<string, unknown>;
  if (typeof id !== "string" || typeof threadId !== "string" || typeof at !== "number" || !Array.isArray(asks) || !Array.isArray(blocks)) return null;
  if (via !== "capture" && via !== "log" && via !== "turn") return null;
  const strings = (list: unknown) => Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : [];
  const kept = blocks.flatMap((block): TaughtBlock[] => {
    if (!block || typeof block !== "object") return [];
    const { path, added, removed, after } = block as Record<string, unknown>;
    return typeof path === "string" ? [{ path, added: strings(added), removed: strings(removed), after: typeof after === "string" ? after : null }] : [];
  });
  return { id, threadId, asks: strings(asks), via, at, blocks: kept, created: strings(created) };
}

export function turnAsk(messages: readonly Message[], turnId: string, proven?: string): string | undefined {
  const said = messages.findLast((message) => message.turnId === turnId && message.role === "bot");
  if (said?.requestMessageId) return said.requestMessageId;
  if (proven) return proven;
  const byId = new Map(messages.map((message) => [message.id, message]));
  const seen = new Set<string>();
  for (let at = said; at && !seen.has(at.id); at = at.parentId ? byId.get(at.parentId) : undefined) {
    seen.add(at.id);
    if (isPersonText(at)) return at.id;
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
}

export class TaughtNotes {
  private readonly dogs = new Map<string, TaughtEntry[]>();
  private readonly saving = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly forgetting = new Map<string, Promise<unknown>>();
  private readonly retries = new Map<string, number>();
  private readonly deps: TaughtNotesDeps;

  constructor(deps: TaughtNotesDeps) {
    this.deps = deps;
  }

  entries(botId: string): readonly TaughtEntry[] {
    return this.entriesOf(botId);
  }

  taught(botId: string, entry: { threadId: string; asks: readonly (string | undefined)[]; via: TaughtVia; blocks: readonly TaughtBlock[]; created?: readonly string[] }): void {
    try {
      this.record(botId, entry);
    } catch (error) {
      this.deps.log?.(`rewind: could not record what a turn wrote to ${botId}'s notes: ${(error as Error).message}`);
    }
  }

  private record(botId: string, entry: { threadId: string; asks: readonly (string | undefined)[]; via: TaughtVia; blocks: readonly TaughtBlock[]; created?: readonly string[] }): void {
    const asks = [...new Set(entry.asks.filter((ask): ask is string => Boolean(ask)))];
    const blocks = entry.blocks.filter((block) => block.added.length || block.removed.length);
    if (!asks.length || !blocks.length) return;
    const now = this.now();
    const entries = this.entriesOf(botId).filter((known) => now - known.at < TAUGHT_KEEP_MS);
    entries.push({ id: randomUUID(), threadId: entry.threadId, asks, via: entry.via, at: now, blocks: [...blocks], created: [...(entry.created ?? [])] });
    this.dogs.set(botId, entries.slice(-TAUGHT_PER_DOG));
    this.save(botId);
    if (asks.some((ask) => this.deps.dropped(entry.threadId, ask))) void this.forgetDropped(entry.threadId, [botId]);
  }

  taughtChanges(botId: string, entry: { threadId: string; asks: readonly (string | undefined)[]; via: TaughtVia; changes: readonly TextChange[] }): void {
    try {
      this.record(botId, {
        threadId: entry.threadId,
        asks: entry.asks,
        via: entry.via,
        blocks: entry.changes.flatMap((change) => blocksFromTexts(change.path, change.before, change.after)),
        created: entry.changes.filter((change) => change.before === null && change.after !== null).map((change) => change.path),
      });
    } catch (error) {
      this.deps.log?.(`rewind: could not record what note capture wrote to ${botId}'s notes: ${(error as Error).message}`);
    }
  }

  taughtRows(threadId: string, ask: string | undefined, rows: readonly MemoryJournalEntry[]): void {
    const byDog = new Map<string, MemoryJournalEntry[]>();
    for (const row of rows) byDog.set(row.botId, [...byDog.get(row.botId) ?? [], row]);
    for (const [botId, own] of byDog) {
      try {
        this.record(botId, {
          threadId,
          asks: [ask],
          via: "turn",
          blocks: own.flatMap((row) => blocksFromDiff(row.path, row.diff)),
          created: own.filter((row) => row.kind === "created").map((row) => row.path),
        });
      } catch (error) {
        this.deps.log?.(`rewind: could not record what a turn wrote to ${botId}'s notes: ${(error as Error).message}`);
      }
    }
  }

  forgetDropped(threadId: string, botIds: readonly string[]): Promise<number> {
    return Promise.all([...new Set(botIds)].map((botId) => this.queue(botId, () => this.forgetNow(botId, threadId)).catch((error: unknown) => {
      this.deps.log?.(`rewind: taking back notes failed for ${botId} in ${threadId}: ${(error as Error).message}`);
      return 0;
    }))).then((counts) => counts.reduce((sum, count) => sum + count, 0));
  }

  settled(botId: string, waitMs: number): Promise<void> {
    const running = this.forgetting.get(botId);
    if (!running) return Promise.resolve();
    let late = true;
    return Promise.race([
      running.then(() => { late = false; }, () => { late = false; }),
      sleep(waitMs).then(() => {
        if (late) this.deps.log?.(`rewind: ${botId}'s notes were still being taken back when its next turn began`);
      }),
    ]);
  }

  private async forgetNow(botId: string, threadId: string): Promise<number> {
    const entries = this.entriesOf(botId);
    const gone = entries.filter((entry) => entry.threadId === threadId && entry.asks.some((ask) => this.deps.dropped(threadId, ask)));
    if (!gone.length) return 0;
    const kept = entries.filter((entry) => !gone.includes(entry));
    const created = new Set(gone.flatMap((entry) => entry.created));
    let taken = 0;
    try {
      for (let tries = 1; ; tries += 1) {
        const files = await this.deps.files.read(botId);
        const next = new Map(files);
        taken = takeBackEntries(next, gone, kept);
        let raced = false;
        for (const [path, text] of next) {
          const before = files.get(path);
          if (text === before) continue;
          if (before !== undefined && emptied(path, text, created)) {
            await this.deps.files.remove(botId, path, { threadId });
            continue;
          }
          if (!await this.deps.files.write(botId, path, text, { basedOn: before ?? "", threadId })) {
            raced = true;
            break;
          }
        }
        if (!raced) break;
        if (tries >= WRITE_TRIES) throw new Error("the notes kept changing while they were being taken back");
      }
    } catch (error) {
      this.retryLater(botId, threadId, error);
      return 0;
    }
    this.retries.delete(`${botId}:${threadId}`);
    const goneIds = new Set(gone.map((entry) => entry.id));
    this.dogs.set(botId, this.entriesOf(botId).filter((entry) => !goneIds.has(entry.id)));
    this.save(botId);
    await this.deps.files.refresh(botId).catch((error: unknown) => this.deps.log?.(`rewind: could not refresh ${botId}'s notes after taking lines back: ${(error as Error).message}`));
    const recaptured = [...new Set(gone.filter((entry) => entry.via === "capture").flatMap((entry) => entry.asks))]
      .filter((ask) => !this.deps.dropped(threadId, ask));
    try {
      if (recaptured.length) this.deps.recapture?.(botId, threadId, recaptured);
    } catch (error) {
      this.deps.log?.(`rewind: could not send kept turns back to note capture for ${botId}: ${(error as Error).message}`);
    }
    this.deps.log?.(`rewind: took back ${taken} note line(s) that ${gone.length} dropped turn record(s) wrote for ${botId} in ${threadId}${recaptured.length ? `; ${recaptured.length} kept turn(s) go back to note capture` : ""}`);
    return taken;
  }

  private retryLater(botId: string, threadId: string, error: unknown): void {
    const key = `${botId}:${threadId}`;
    const attempt = this.retries.get(key) ?? 0;
    const delay = (this.deps.retryMs ?? RETRY_MS)[attempt];
    if (delay === undefined) {
      this.retries.delete(key);
      this.deps.log?.(`rewind: gave up taking back notes for ${botId} in ${threadId}: ${(error as Error).message}`);
      return;
    }
    this.retries.set(key, attempt + 1);
    this.deps.log?.(`rewind: could not take back notes for ${botId} in ${threadId} yet (${(error as Error).message}); trying again in ${Math.round(delay / 1000)} s`);
    setTimeout(() => void this.forgetDropped(threadId, [botId]), delay).unref?.();
  }

  private queue<T>(botId: string, work: () => Promise<T>): Promise<T> {
    const run = (this.forgetting.get(botId) ?? Promise.resolve()).then(work, work);
    const settled = run.catch(() => undefined);
    this.forgetting.set(botId, settled);
    void settled.then(() => {
      if (this.forgetting.get(botId) === settled) this.forgetting.delete(botId);
    });
    return run;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private file(botId: string): string {
    return join(this.deps.dir, `${botId.replace(/[^\w-]/g, "_")}.json`);
  }

  private entriesOf(botId: string): TaughtEntry[] {
    const known = this.dogs.get(botId);
    if (known) return known;
    let loaded: TaughtEntry[] = [];
    try {
      const file = this.file(botId);
      if (existsSync(file)) {
        const raw = JSON.parse(readFileSync(file, "utf8")) as { entries?: unknown };
        loaded = Array.isArray(raw?.entries) ? raw.entries.map(entryOf).filter((entry): entry is TaughtEntry => entry !== null) : [];
      }
    } catch {}
    this.dogs.set(botId, loaded);
    return loaded;
  }

  private save(botId: string): void {
    if (this.saving.has(botId)) return;
    const timer = setTimeout(() => this.flush(botId), SAVE_DELAY_MS);
    timer.unref?.();
    this.saving.set(botId, timer);
  }

  flush(botId?: string): void {
    for (const id of botId ? [botId] : [...this.saving.keys()]) {
      const timer = this.saving.get(id);
      if (timer) clearTimeout(timer);
      this.saving.delete(id);
      try {
        mkdirSync(this.deps.dir, { recursive: true, mode: 0o700 });
        writeFileAtomic(this.file(id), `${JSON.stringify({ entries: this.entriesOf(id) })}\n`, { mode: 0o600 });
      } catch (error) {
        this.deps.log?.(`rewind: could not save the record of what ${id}'s turns wrote to its notes: ${(error as Error).message}`);
      }
    }
  }
}

export const journaledTaughtFiles: TaughtFiles = {
  async read(botId) {
    return new Map([...await memoryFilesReady(botId)].map(([path, file]) => [path, file.text]));
  },
  async write(botId, path, text, { basedOn, threadId }) {
    const write = () => journalMemoryWrite(botId, path, text, { actor: "upkeep", via: "rewind", threadId, expectedHash: hashMemoryText(basedOn) });
    try {
      await (isLog(path) ? withMemoryLogLock(botId, write) : write());
      return true;
    } catch (error) {
      if (error instanceof MemoryStoreError && error.code === "conflict") return false;
      throw error;
    }
  },
  async remove(botId, path, { threadId }) {
    await journalMemoryDelete(botId, path, { actor: "upkeep", via: "rewind", threadId });
  },
  async refresh(botId) {
    syncMemoryIndexFrom(botId, await memoryFilesReady(botId));
  },
};
