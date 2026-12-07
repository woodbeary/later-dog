import { readdir, readFile, appendFile, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { pruneMonthFiles } from "../decision-log.ts";
import { redactSecrets } from "../redact.ts";
import { monthKey } from "../usage-ledger.ts";

export const DIAGNOSTICS_DIR = "diagnostics";
export const DIAGNOSTICS_RETENTION_DAYS = 90;
export const DIAGNOSTICS_MONTH_BYTES = 48 * 1024 * 1024;
export const DIAGNOSTICS_DEFAULT_WINDOW_MS = 24 * 60 * 60_000;
export const DIAGNOSTICS_READ_LIMIT = 500;
export const DIAGNOSTICS_DEFAULT_LIMIT = 100;
export const TRACE_EVENTS_MAX = 400;
const MONTH_FILE = /^(\d{4})-(\d{2})\.ndjson$/;
const PRUNE_EVERY_MS = 60 * 60_000;
const SPAN = /^(\d+(?:\.\d+)?)(m|h|d)$/;
const SPAN_MS: Record<string, number> = { m: 60_000, h: 60 * 60_000, d: 24 * 60 * 60_000 };

export type DiagnosticValue = string | number | boolean | null;
export type DiagnosticFields = Record<string, DiagnosticValue>;
export type DiagnosticSource = "home" | "phone" | "desktop";

export interface TraceEvent {
  t: number;
  e: string;
  f?: DiagnosticFields;
}

export interface DiagnosticEntry {
  at: string;
  source: DiagnosticSource;
  kind: string;
  threadId?: string;
  botId?: string;
  app?: string;
  note?: string;
  fields?: DiagnosticFields;
  events?: TraceEvent[];
}

export type DiagnosticDetails = Omit<DiagnosticEntry, "at" | "source" | "kind">;

const diagnosticName = z.string().max(64).regex(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+){0,4}$/);
const diagnosticValue = z.union([z.string().max(160), z.number().finite(), z.boolean(), z.null()]);
const diagnosticFields = z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/), diagnosticValue)
  .refine((fields) => Object.keys(fields).length <= 24, "at most 24 fields");

export const clientDiagnostic = z.object({
  source: z.enum(["phone", "desktop"]),
  kind: diagnosticName,
  app: z.string().max(80).optional(),
  threadId: z.string().max(80).optional(),
  botId: z.string().max(80).optional(),
  note: z.string().max(240).optional(),
  fields: diagnosticFields.optional(),
  events: z.array(z.object({ t: z.number().finite().min(0).max(86_400_000), e: diagnosticName, f: diagnosticFields.optional() }).strict()).max(TRACE_EVENTS_MAX).optional(),
}).strict();

export type ClientDiagnostic = z.infer<typeof clientDiagnostic>;

export interface DiagnosticsQuery {
  since: number;
  until?: number;
  kind?: string;
  skip?: string;
  source?: DiagnosticSource;
  threadId?: string;
  limit: number;
}

export interface JournalLimits {
  monthBytes?: number;
}

const queues = new Map<string, Promise<void>>();
const lastPrune = new Map<string, number>();
let boundDir: string | null = null;
let droppedEntries = 0;

export function bindDiagnostics(dataDir: string | null): void {
  boundDir = dataDir;
}

export function diagnosticsDropped(): number {
  return droppedEntries;
}

export function noteDiagnostic(kind: string, details: DiagnosticDetails = {}): void {
  if (!boundDir) return;
  void recordDiagnostic(boundDir, { source: "home", kind, ...details });
}

export function recordDiagnostic(dataDir: string, entry: Omit<DiagnosticEntry, "at"> & { at?: string }, limits: JournalLimits = {}): Promise<void> {
  const { at, source, kind, ...rest } = entry;
  const record = redactSecrets({ at: at ?? new Date().toISOString(), source, kind, ...rest }) as DiagnosticEntry;
  const previous = queues.get(dataDir) ?? Promise.resolve();
  const queued = previous.then(() => writeEntry(dataDir, record, limits.monthBytes ?? DIAGNOSTICS_MONTH_BYTES)).catch(() => {});
  queues.set(dataDir, queued);
  void queued.finally(() => {
    if (queues.get(dataDir) === queued) queues.delete(dataDir);
  });
  return queued;
}

export async function flushDiagnostics(dataDir: string): Promise<void> {
  await queues.get(dataDir);
}

export const TIMING_KIND_PREFIX = "timing.";
export const TIMING_SHARE_OF_MONTH = 2 / 3;

export function monthRoomFor(kind: string, monthBytes: number): number {
  return kind.startsWith(TIMING_KIND_PREFIX) ? Math.floor(monthBytes * TIMING_SHARE_OF_MONTH) : monthBytes;
}

async function writeEntry(dataDir: string, entry: DiagnosticEntry, monthBytes: number): Promise<void> {
  const at = new Date(entry.at);
  const dir = join(dataDir, DIAGNOSTICS_DIR);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${monthKey(at)}.ndjson`);
  const line = `${JSON.stringify(entry)}\n`;
  const size = await stat(file).then((info) => info.size, () => 0);
  if (size + Buffer.byteLength(line) > monthRoomFor(entry.kind, monthBytes)) {
    droppedEntries += 1;
    return;
  }
  await appendFile(file, line, { mode: 0o600 });
  if (at.getTime() - (lastPrune.get(dataDir) ?? 0) >= PRUNE_EVERY_MS) {
    lastPrune.set(dataDir, at.getTime());
    await pruneMonthFiles(dir, DIAGNOSTICS_RETENTION_DAYS, at);
  }
}

export function parseDiagnosticsQuery(params: URLSearchParams, now = Date.now()): DiagnosticsQuery | string {
  const since = params.get("since");
  let from = now - DIAGNOSTICS_DEFAULT_WINDOW_MS;
  if (since) {
    const span = SPAN.exec(since);
    const parsed = span ? now - Number(span[1]) * SPAN_MS[span[2]!]! : Date.parse(since);
    if (!Number.isFinite(parsed)) return "since is a span like 30m, 2h or 3d, or a date";
    from = parsed;
  }
  const untilText = params.get("until");
  const until = untilText === null ? undefined : Date.parse(untilText);
  if (until !== undefined && !Number.isFinite(until)) return "until is a date, like the time of the oldest entry already read";
  const limitText = params.get("limit");
  const limit = limitText === null ? DIAGNOSTICS_DEFAULT_LIMIT : Number(limitText);
  if (!Number.isInteger(limit) || limit < 1 || limit > DIAGNOSTICS_READ_LIMIT) return `limit is a whole number from 1 to ${DIAGNOSTICS_READ_LIMIT}`;
  const source = params.get("source");
  if (source !== null && source !== "home" && source !== "phone" && source !== "desktop") return "source is home, phone or desktop";
  const kind = params.get("kind") ?? undefined;
  if (kind !== undefined && !/^[a-z0-9.-]{1,64}$/.test(kind)) return "kind is a name or the start of one, like account. or folder.busy";
  const skip = params.get("skip") ?? undefined;
  if (skip !== undefined && !/^[a-z0-9.-]{1,64}$/.test(skip)) return "skip is a name or the start of one, like timing.";
  const threadId = params.get("thread") ?? undefined;
  return { since: from, limit, ...(until !== undefined ? { until } : {}), ...(kind ? { kind } : {}), ...(skip ? { skip } : {}), ...(source ? { source } : {}), ...(threadId ? { threadId } : {}) };
}

function matches(entry: DiagnosticEntry, query: DiagnosticsQuery): boolean {
  if (query.kind && !entry.kind.startsWith(query.kind)) return false;
  if (query.skip && entry.kind.startsWith(query.skip)) return false;
  if (query.source && entry.source !== query.source) return false;
  if (query.threadId && entry.threadId !== query.threadId) return false;
  return true;
}

export async function readDiagnostics(dataDir: string, query: DiagnosticsQuery): Promise<DiagnosticEntry[]> {
  const dir = join(dataDir, DIAGNOSTICS_DIR);
  const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => MONTH_FILE.test(name)).sort().reverse();
  const found: DiagnosticEntry[] = [];
  for (const name of names) {
    const match = MONTH_FILE.exec(name)!;
    if (Date.UTC(Number(match[1]), Number(match[2]), 1) <= query.since) break;
    const lines = (await readFile(join(dir, name), "utf8").catch(() => "")).split("\n");
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index];
      if (!line) continue;
      let entry: DiagnosticEntry;
      try {
        entry = JSON.parse(line) as DiagnosticEntry;
      } catch {
        continue;
      }
      const at = Date.parse(entry.at);
      if (at < query.since) return found;
      if (query.until !== undefined && at > query.until) continue;
      if (!matches(entry, query)) continue;
      found.push(entry);
      if (found.length >= query.limit) return found;
    }
  }
  return found;
}

export function diagnosticLine(entry: Pick<DiagnosticEntry, "source" | "kind" | "note" | "events" | "threadId">): string {
  const parts = [`diagnostics: ${entry.source} ${entry.kind}`];
  if (entry.threadId) parts.push(`thread ${entry.threadId.slice(0, 8)}`);
  if (entry.events?.length) parts.push(`${entry.events.length} trace events`);
  if (entry.note) parts.push(entry.note);
  return parts.join("; ");
}
