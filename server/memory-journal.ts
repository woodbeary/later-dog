import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { appendFile, open, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { DATA_DIR } from "./config.ts";
import {
  MEMORY_INDEX,
  MemoryStoreError,
  type MemoryDoc,
  deleteMemoryDoc,
  hashMemoryText,
  writeMemoryDoc,
} from "./memory-store.ts";
import { MountDown, untilFolderAnswers } from "./laterdog/mount-guard.ts";
import { mountGuard } from "./laterdog/dog-mounts.ts";
import { PARKED_DIFF_MS, parkUntilAnswer } from "./laterdog/parked-memory-diff.ts";
import { redactSecretsInText } from "./redact.ts";
import { cachedMemoryFiles, memoryFilesReady, type MemoryFileRead } from "./workspace.ts";

export type MemoryActor = "bot" | "person" | "import" | "upkeep";
export type MemoryChangeKind = "created" | "edited" | "deleted";

export interface MemoryJournalEntry {
  id: string;
  at: number;
  botId: string;
  path: string;
  actor: MemoryActor;
  via: string;
  threadId?: string;
  kind: MemoryChangeKind;
  beforeHash: string | null;
  afterHash: string | null;
  before: string | null;
  diff: string;
  added: number;
  removed: number;
  canRevert: boolean;
  revertUnavailableReason?: string;
}

export const JOURNAL_DIR = join(DATA_DIR, "memory-journal");
export const DIFF_CAP = 8_000;
export const BEFORE_CAP = 512 * 1024;
const MAX_JOURNAL_READ_BYTES = 8 * 1024 * 1024;
const MAX_ROWS = 500;
export const JOURNAL_MAX_BYTES = 2 * 1024 * 1024;
export const JOURNAL_KEEP_BYTES = 1024 * 1024;
export const MAX_BASELINE_BOTS = 256;
export const MAX_BASELINE_BYTES = 32 * 1024 * 1024;
export const TURN_FORGET_MS = 12 * 60 * 60_000;
export const END_PATIENCE_MS = 90_000;
export const END_ANSWER_MS = 10_000;
export const END_RETRY_MS = [30_000, 60_000, 120_000, 240_000] as const;
const LCS_CELL_CAP = 4_000_000;
const CONTEXT = 2;

export function journalFile(botId: string): string {
  return join(JOURNAL_DIR, `${botId}.ndjson`);
}

type Op = { tag: " " | "-" | "+"; line: string };

function editScript(a: string[], b: string[]): Op[] {
  if (a.length * b.length > LCS_CELL_CAP) {
    return [...a.map((line) => ({ tag: "-" as const, line })), ...b.map((line) => ({ tag: "+" as const, line }))];
  }
  const rows = a.length + 1;
  const cols = b.length + 1;
  const table = new Uint32Array(rows * cols);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * cols + j] = a[i] === b[j]
        ? table[(i + 1) * cols + j + 1] + 1
        : Math.max(table[(i + 1) * cols + j], table[i * cols + j + 1]);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ tag: " ", line: a[i] });
      i++;
      j++;
    } else if (table[(i + 1) * cols + j] >= table[i * cols + j + 1]) {
      ops.push({ tag: "-", line: a[i++] });
    } else {
      ops.push({ tag: "+", line: b[j++] });
    }
  }
  while (i < a.length) ops.push({ tag: "-", line: a[i++] });
  while (j < b.length) ops.push({ tag: "+", line: b[j++] });
  return ops;
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export interface UnifiedDiff {
  text: string;
  added: number;
  removed: number;
  truncated: boolean;
}

export function unifiedDiff(before: string, after: string, path: string, cap = DIFF_CAP): UnifiedDiff {
  if (before === after) return { text: "", added: 0, removed: 0, truncated: false };
  const ops = editScript(splitLines(before), splitLines(after));
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.tag === "+") added++;
    else if (op.tag === "-") removed++;
  }
  const changes: number[] = [];
  ops.forEach((op, k) => {
    if (op.tag !== " ") changes.push(k);
  });
  const hunks: Array<{ start: number; end: number }> = [];
  let index = 0;
  while (index < changes.length) {
    let lastChange = changes[index];
    let next = index + 1;
    while (next < changes.length && changes[next] - lastChange <= CONTEXT * 2 + 1) lastChange = changes[next++];
    hunks.push({ start: Math.max(0, changes[index] - CONTEXT), end: Math.min(ops.length - 1, lastChange + CONTEXT) });
    index = next;
  }
  const lines: string[] = [`--- a/${path}`, `+++ b/${path}`];
  let oldLine = 1;
  let newLine = 1;
  let cursor = 0;
  for (const hunk of hunks) {
    for (; cursor < hunk.start; cursor++) {
      if (ops[cursor].tag !== "+") oldLine++;
      if (ops[cursor].tag !== "-") newLine++;
    }
    const slice = ops.slice(hunk.start, hunk.end + 1);
    const oldCount = slice.filter((op) => op.tag !== "+").length;
    const newCount = slice.filter((op) => op.tag !== "-").length;
    lines.push(`@@ -${oldCount ? oldLine : oldLine - 1},${oldCount} +${newCount ? newLine : newLine - 1},${newCount} @@`);
    for (const op of slice) lines.push(`${op.tag}${op.line}`);
    for (; cursor <= hunk.end; cursor++) {
      if (ops[cursor].tag !== "+") oldLine++;
      if (ops[cursor].tag !== "-") newLine++;
    }
  }
  let text = lines.join("\n");
  let truncated = false;
  if (text.length > cap) {
    text = `${text.slice(0, cap)}\n… (diff cut here)`;
    truncated = true;
  }
  return { text, added, removed, truncated };
}

const writeQueues = new Map<string, Promise<void>>();

export async function trimJournal(file: string, maxBytes = JOURNAL_MAX_BYTES, keepBytes = JOURNAL_KEEP_BYTES): Promise<boolean> {
  const size = (await stat(file)).size;
  if (size <= maxBytes) return false;
  const handle = await open(file, "r");
  let tail: Buffer;
  try {
    const length = Math.min(keepBytes, size);
    tail = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const { bytesRead } = await handle.read(tail, read, length - read, size - length + read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    tail = tail.subarray(0, read);
  } finally {
    await handle.close();
  }
  const firstLine = tail.indexOf(0x0a);
  const kept = firstLine === -1 ? Buffer.alloc(0) : tail.subarray(firstLine + 1);
  const temporary = `${file}.${process.pid}.trim`;
  await writeFile(temporary, kept, { mode: 0o600 });
  await rename(temporary, file);
  return true;
}

function enqueue(botId: string, entry: MemoryJournalEntry): void {
  const previous = writeQueues.get(botId) ?? Promise.resolve();
  const queued = previous
    .then(async () => {
      mkdirSync(JOURNAL_DIR, { recursive: true, mode: 0o700 });
      await appendFile(journalFile(botId), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      await trimJournal(journalFile(botId));
    })
    .catch((error: unknown) => {
      console.error(`memory-journal: could not append for ${botId}:`, error instanceof Error ? error.message : error);
    });
  writeQueues.set(botId, queued);
  void queued.finally(() => {
    if (writeQueues.get(botId) === queued) writeQueues.delete(botId);
  });
}

export async function flushMemoryJournal(botId: string): Promise<void> {
  await writeQueues.get(botId);
}

export async function flushAllMemoryJournals(): Promise<void> {
  await Promise.allSettled(writeQueues.values());
}

function isEntry(value: unknown): value is MemoryJournalEntry {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === "string" && typeof row.at === "number" && typeof row.path === "string" && typeof row.kind === "string";
}

export function readMemoryJournal(botId: string, limit = 50): MemoryJournalEntry[] {
  let text: string;
  let offset: number;
  try {
    const fd = openSync(journalFile(botId), "r");
    try {
      const size = fstatSync(fd).size;
      offset = Math.max(0, size - MAX_JOURNAL_READ_BYTES);
      const buffer = Buffer.alloc(size - offset);
      let length = 0;
      while (length < buffer.length) {
        const count = readSync(fd, buffer, length, buffer.length - length, offset + length);
        if (!count) break;
        length += count;
      }
      text = buffer.subarray(0, length).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
  const rows: MemoryJournalEntry[] = [];
  const lines = text.split("\n");
  const maxRows = Math.min(MAX_ROWS, Math.max(1, limit));
  for (let index = lines.length - 1; index >= (offset > 0 ? 1 : 0) && rows.length < maxRows; index--) {
    const line = lines[index];
    if (!line) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (isEntry(value)) rows.push(value);
    } catch {}
  }
  return rows;
}

export interface MemoryChangeInput {
  path: string;
  actor: MemoryActor;
  via: string;
  threadId?: string;
  before: string | null;
  after: string | null;
}

const baselines = new Map<string, Map<string, string>>();
const baselineBytes = new Map<string, number>();
let baselineTotal = 0;

function openTurnBots(): Set<string> {
  const open = new Set<string>();
  for (const turn of turnBots.values()) for (const botId of turn.bots) open.add(botId);
  for (const botId of pendingEnds.keys()) open.add(botId);
  return open;
}

function weigh(botId: string, baseline: Map<string, string>): void {
  let bytes = 0;
  for (const [path, text] of baseline) bytes += path.length + text.length;
  baselineTotal += bytes - (baselineBytes.get(botId) ?? 0);
  baselineBytes.set(botId, bytes);
}

function forgetBaseline(botId: string): void {
  baselineTotal -= baselineBytes.get(botId) ?? 0;
  baselineBytes.delete(botId);
  baselines.delete(botId);
}

function keepBaselinesBounded(): void {
  if (baselines.size <= MAX_BASELINE_BOTS && baselineTotal <= MAX_BASELINE_BYTES) return;
  const open = openTurnBots();
  for (const botId of Array.from(baselines.keys())) {
    if (baselines.size <= MAX_BASELINE_BOTS && baselineTotal <= MAX_BASELINE_BYTES) return;
    if (!open.has(botId)) forgetBaseline(botId);
  }
}

export function baselineUse(): { bots: number; bytes: number } {
  return { bots: baselines.size, bytes: baselineTotal };
}

function baselineFor(botId: string): Map<string, string> {
  let baseline = baselines.get(botId);
  if (baseline) {
    baselines.delete(botId);
    baselines.set(botId, baseline);
    return baseline;
  }
  baseline = new Map();
  baselines.set(botId, baseline);
  return baseline;
}

function advanceBaseline(botId: string, path: string, after: string | null): void {
  const baseline = baselineFor(botId);
  if (after === null) baseline.delete(path);
  else baseline.set(path, after);
  weigh(botId, baseline);
  keepBaselinesBounded();
}

export function recordMemoryChange(botId: string, change: MemoryChangeInput): MemoryJournalEntry | null {
  const { before, after } = change;
  if (before === after) return null;
  advanceBaseline(botId, change.path, after);
  const kind: MemoryChangeKind = before === null ? "created" : after === null ? "deleted" : "edited";
  const diff = unifiedDiff(before ?? "", after ?? "", change.path);
  let keptBefore: string | null = null;
  let canRevert = true;
  let revertUnavailableReason: string | undefined;
  if (before !== null) {
    if (Buffer.byteLength(before, "utf8") > BEFORE_CAP) {
      canRevert = false;
      revertUnavailableReason = "The earlier version was too large to keep, so this change cannot be reverted.";
    } else {
      keptBefore = redactSecretsInText(before);
      if (keptBefore !== before) {
        canRevert = false;
        revertUnavailableReason = "The earlier version contained sensitive text that was hidden, so it cannot be restored exactly.";
      }
    }
  }
  const entry: MemoryJournalEntry = {
    id: randomUUID(),
    at: Date.now(),
    botId,
    path: change.path,
    actor: change.actor,
    via: change.via,
    kind,
    beforeHash: before === null ? null : hashMemoryText(before),
    afterHash: after === null ? null : hashMemoryText(after),
    before: keptBefore,
    diff: redactSecretsInText(diff.text),
    added: diff.added,
    removed: diff.removed,
    canRevert,
  };
  if (change.threadId) entry.threadId = change.threadId;
  if (revertUnavailableReason) entry.revertUnavailableReason = revertUnavailableReason;
  enqueue(botId, entry);
  return entry;
}

export interface JournaledWriteOptions {
  actor: MemoryActor;
  via: string;
  threadId?: string;
  expectedHash?: string;
}

export async function journalMemoryWrite(
  botId: string,
  path: string,
  text: string,
  opts: JournaledWriteOptions,
): Promise<{ doc: MemoryDoc; entry: MemoryJournalEntry | null }> {
  const result = await writeMemoryDoc(botId, path, text, { expectedHash: opts.expectedHash });
  const entry = recordMemoryChange(botId, {
    path,
    actor: opts.actor,
    via: opts.via,
    threadId: opts.threadId,
    before: result.before,
    after: result.after,
  });
  return { doc: { path, text: result.after, hash: result.hash, exists: true }, entry };
}

export async function journalMemoryDelete(botId: string, path: string, opts: Omit<JournaledWriteOptions, "expectedHash">): Promise<MemoryJournalEntry | null> {
  const result = await deleteMemoryDoc(botId, path);
  return recordMemoryChange(botId, { path, actor: opts.actor, via: opts.via, threadId: opts.threadId, before: result.before, after: null });
}

export type RevertResult =
  | { ok: true; entry: MemoryJournalEntry | null; doc: MemoryDoc }
  | { ok: false; status: number; error: string };

export async function revertMemoryChange(botId: string, entryId: string, opts: { threadId?: string } = {}): Promise<RevertResult> {
  const entry = readMemoryJournal(botId, MAX_ROWS).find((row) => row.id === entryId);
  if (!entry) return { ok: false, status: 404, error: "no such memory change" };
  if (!entry.canRevert) return { ok: false, status: 400, error: entry.revertUnavailableReason ?? "this change cannot be reverted" };
  try {
    if (entry.kind === "created") {
      if (entry.path === MEMORY_INDEX) {
        const written = await journalMemoryWrite(botId, entry.path, "", { actor: "person", via: "revert", threadId: opts.threadId });
        return { ok: true, entry: written.entry, doc: written.doc };
      }
      const removed = await journalMemoryDelete(botId, entry.path, { actor: "person", via: "revert", threadId: opts.threadId });
      return { ok: true, entry: removed, doc: { path: entry.path, text: "", hash: hashMemoryText(""), exists: false } };
    }
    const written = await journalMemoryWrite(botId, entry.path, entry.before ?? "", { actor: "person", via: "revert", threadId: opts.threadId });
    return { ok: true, entry: written.entry, doc: written.doc };
  } catch (error) {
    if (error instanceof MemoryStoreError) return { ok: false, status: error.status, error: error.message };
    throw error;
  }
}

const turnBots = new Map<string, { bots: Set<string>; at: number }>();
type PendingEnd = { threadId: string; stop: () => void };
const pendingEnds = new Map<string, PendingEnd>();

function holdPending(botId: string, entry: PendingEnd): void {
  const earlier = pendingEnds.get(botId);
  if (earlier !== entry) earlier?.stop();
  pendingEnds.set(botId, entry);
}

function dropPending(botId: string): PendingEnd | undefined {
  const pending = pendingEnds.get(botId);
  pending?.stop();
  pendingEnds.delete(botId);
  return pending;
}

async function currentDocs(botId: string, patienceMs = 0): Promise<Map<string, string>> {
  const read = async () => new Map([...await memoryFilesReady(botId)].map(([path, file]) => [path, file.text]));
  return patienceMs > 0 ? untilFolderAnswers(read, patienceMs) : read();
}

function forgetStaleTurns(now: number): void {
  for (const [threadId, turn] of turnBots) if (now - turn.at > TURN_FORGET_MS) turnBots.delete(threadId);
}

export function openTurnCount(): number {
  return turnBots.size;
}

export function pendingTurnDiffs(): string[] {
  return [...pendingEnds.keys()];
}

function deferEnd(botId: string, threadId: string, attempt: number, error: unknown, parkedAt?: number): void {
  const delay = END_RETRY_MS[attempt];
  if (!(error instanceof MountDown) || (parkedAt !== undefined && Date.now() - parkedAt >= PARKED_DIFF_MS)) {
    dropPending(botId);
    console.error(`memory-journal: could not diff ${botId}:`, error instanceof Error ? error.message : error);
    return;
  }
  if (delay === undefined || parkedAt !== undefined) {
    parkEnd(botId, threadId, error.folder, parkedAt ?? Date.now());
    return;
  }
  const entry: PendingEnd = { threadId, stop: () => clearTimeout(timer) };
  const timer = setTimeout(() => retryEnd(botId, entry, `on try ${attempt + 2}`, (retryError) => deferEnd(botId, threadId, attempt + 1, retryError)), delay);
  timer.unref?.();
  holdPending(botId, entry);
}

function retryEnd(botId: string, entry: PendingEnd, how: string, again: (error: unknown) => void): void {
  if (pendingEnds.get(botId) !== entry) return;
  void currentDocs(botId, END_PATIENCE_MS).then((docs) => {
    if (pendingEnds.get(botId) !== entry) return;
    dropPending(botId);
    const rows = reconcile(botId, "bot", "turn", entry.threadId, true, docs);
    console.error(`memory-journal: diffed ${botId} ${how} (${rows.length} change${rows.length === 1 ? "" : "s"})`);
  }, (retryError: unknown) => {
    if (pendingEnds.get(botId) === entry) again(retryError);
  });
}

function parkEnd(botId: string, threadId: string, folder: string, parkedAt: number): void {
  const entry: PendingEnd = { threadId, stop: () => {} };
  const back = () => retryEnd(botId, entry, "after the folder came back", (error) => deferEnd(botId, threadId, END_RETRY_MS.length, error, parkedAt));
  const gaveUp = () => {
    if (pendingEnds.get(botId) !== entry) return;
    pendingEnds.delete(botId);
    console.error(`memory-journal: could not diff ${botId}: its folder did not answer within ${PARKED_DIFF_MS / 3_600_000} h`);
  };
  entry.stop = parkUntilAnswer((path, listener) => mountGuard.onAnswer(path, listener), folder, parkedAt + PARKED_DIFF_MS - Date.now(), back, gaveUp);
  holdPending(botId, entry);
  console.error(`memory-journal: kept ${botId}'s diff until its folder answers again`);
}

export function memorySnapshotFiles(botId: string): Map<string, MemoryFileRead> {
  return cachedMemoryFiles(botId);
}

function reconcile(botId: string, actor: MemoryActor, via: string, threadId: string | undefined, unknownIsNew: boolean, docs: ReadonlyMap<string, string>): MemoryJournalEntry[] {
  const baseline = baselineFor(botId);
  const rows: MemoryJournalEntry[] = [];
  for (const [path, text] of docs) {
    const known = baseline.get(path);
    if (known === text) continue;
    if (known === undefined && !unknownIsNew) {
      baseline.set(path, text);
      continue;
    }
    const row = recordMemoryChange(botId, { path, actor, via, threadId, before: known ?? null, after: text });
    if (row) rows.push(row);
  }
  for (const path of baseline.keys()) {
    if (docs.has(path)) continue;
    const row = recordMemoryChange(botId, { path, actor, via, threadId, before: baseline.get(path) ?? null, after: null });
    if (row) rows.push(row);
  }
  return rows;
}

export function beginMemoryTurnInBackground(botId: string, threadId: string): Promise<ReadonlyMap<string, string> | null> {
  const now = Date.now();
  forgetStaleTurns(now);
  let turn = turnBots.get(threadId);
  if (!turn) {
    turn = { bots: new Set(), at: now };
    turnBots.set(threadId, turn);
  }
  turn.bots.add(botId);
  return currentDocs(botId)
    .then((docs) => {
      const pending = dropPending(botId);
      if (pending) {
        reconcile(botId, "bot", "turn", pending.threadId, true, docs);
      }
      reconcile(botId, "person", "disk", undefined, false, docs);
      return docs;
    })
    .catch((error) => { console.error(`memory-journal: could not snapshot ${botId}:`, error instanceof Error ? error.message : error); return null; });
}

export function memoryTurnShared(threadId: string): boolean {
  const turn = turnBots.get(threadId);
  if (!turn) return false;
  for (const [other, open] of turnBots) {
    if (other !== threadId && [...open.bots].some((botId) => turn.bots.has(botId))) return true;
  }
  return false;
}

export async function endMemoryTurnInBackground(threadId: string, patienceMs = END_PATIENCE_MS, answerMs = END_ANSWER_MS): Promise<MemoryJournalEntry[]> {
  const turn = turnBots.get(threadId);
  if (!turn) return [];
  turnBots.delete(threadId);
  const rows: MemoryJournalEntry[] = [];
  const all = Promise.all([...turn.bots].map(async (botId) => {
    try {
      rows.push(...reconcile(botId, "bot", "turn", threadId, true, await currentDocs(botId, patienceMs)));
    } catch (error) {
      deferEnd(botId, threadId, 0, error);
    }
  })).then(() => rows);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<MemoryJournalEntry[]>((resolve) => { timer = setTimeout(() => resolve([...rows]), answerMs); timer.unref?.(); });
  try {
    return await Promise.race([all, late]);
  } finally {
    clearTimeout(timer);
  }
}

export function resetMemoryJournalState(): void {
  baselines.clear();
  baselineBytes.clear();
  baselineTotal = 0;
  turnBots.clear();
  for (const pending of pendingEnds.values()) pending.stop();
  pendingEnds.clear();
}
