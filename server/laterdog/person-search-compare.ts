import { createHash } from "node:crypto";
import type { SearchHit } from "../message-search-query.ts";

export type SearchVerdict = "same" | "ties" | "differed" | "unavailable";

export interface SearchCompareDeps {
  local(query: string, limit: number): Promise<SearchHit[]>;
  index(query: string, limit: number): Promise<SearchHit[] | null>;
  sample(count: number): Promise<string[]>;
}

export interface SearchCompareAsk {
  queries?: string[];
  sample?: number;
  limits?: number[];
}

export interface SearchCompareReport {
  compared: number;
  same: number;
  ties: number;
  differed: number;
  unavailable: number;
  hits: { local: number; index: number };
  ms: { local: { p50: number | null; p95: number | null }; index: { p50: number | null; p95: number | null } };
  differences: Array<{ query: string; length: number; limit: number; local: number; index: number; firstDifference: number; field: string }>;
}

const FIELDS = ["threadId", "messageId", "at", "role", "kind", "snippet", "matchStart", "matchLength", "from"] as const;
const KEPT_DIFFERENCES = 40;

function hidden(query: string): string {
  return createHash("sha256").update(query).digest("hex").slice(0, 10);
}

function differingField(left: SearchHit | undefined, right: SearchHit | undefined): string | null {
  if (!left || !right) return "missing";
  for (const field of FIELDS) if (left[field] !== right[field]) return field;
  return null;
}

const ordered = (hits: readonly SearchHit[]) => [...hits].sort((left, right) => right.at - left.at || left.threadId.localeCompare(right.threadId) || left.messageId.localeCompare(right.messageId));

export function judgeSearch(local: readonly SearchHit[], index: readonly SearchHit[], limit: number): { verdict: Exclude<SearchVerdict, "unavailable">; at: number; field: string } {
  const length = Math.max(local.length, index.length);
  let at = -1;
  for (let position = 0; position < length && at < 0; position += 1) if (differingField(local[position], index[position])) at = position;
  if (at < 0) return { verdict: "same", at: -1, field: "" };
  const field = differingField(local[at], index[at]) ?? "";
  const cut = local.length >= limit && index.length >= limit && local.length && index.length ? Math.max(local.at(-1)!.at, index.at(-1)!.at) : Number.NEGATIVE_INFINITY;
  const left = ordered(local.filter((hit) => hit.at > cut));
  const right = ordered(index.filter((hit) => hit.at > cut));
  const tiesOnly = local.length === index.length && left.length === right.length && left.every((hit, position) => differingField(hit, right[position]) === null);
  return { verdict: tiesOnly ? "ties" : "differed", at, field };
}

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!);
}

export async function compareSearches(deps: SearchCompareDeps, ask: SearchCompareAsk): Promise<SearchCompareReport> {
  const queries = [...new Set([...(ask.queries ?? []), ...(ask.sample ? await deps.sample(ask.sample) : [])].filter((query) => query.trim()))];
  const limits = ask.limits?.length ? ask.limits : [40];
  const report: SearchCompareReport = { compared: 0, same: 0, ties: 0, differed: 0, unavailable: 0, hits: { local: 0, index: 0 }, ms: { local: { p50: null, p95: null }, index: { p50: null, p95: null } }, differences: [] };
  const localMs: number[] = [];
  const indexMs: number[] = [];
  for (const query of queries) {
    for (const limit of limits) {
      const localStarted = performance.now();
      const local = await deps.local(query, limit);
      localMs.push(performance.now() - localStarted);
      const indexStarted = performance.now();
      const index = await deps.index(query, limit);
      indexMs.push(performance.now() - indexStarted);
      report.compared += 1;
      if (!index) {
        report.unavailable += 1;
        continue;
      }
      report.hits.local += local.length;
      report.hits.index += index.length;
      const judged = judgeSearch(local, index, limit);
      report[judged.verdict] += 1;
      if (judged.verdict === "differed" && report.differences.length < KEPT_DIFFERENCES) {
        report.differences.push({ query: hidden(query), length: [...query].length, limit, local: local.length, index: index.length, firstDifference: judged.at, field: judged.field });
      }
    }
  }
  report.ms = { local: { p50: percentile(localMs, 0.5), p95: percentile(localMs, 0.95) }, index: { p50: percentile(indexMs, 0.5), p95: percentile(indexMs, 0.95) } };
  return report;
}

const NEEDLE_LENGTHS = [1, 2, 3, 3, 4, 5, 6, 8, 12, 20];

export function needlesFrom(rows: ReadonlyArray<{ text: string | null; tool: string | null }>, pick: () => number = Math.random): string[] {
  const out: string[] = [];
  for (const row of rows) {
    const source = row.tool && pick() < 0.3 ? row.tool : row.text ?? row.tool ?? "";
    const chars = [...source];
    if (!chars.length) continue;
    const length = NEEDLE_LENGTHS[Math.floor(pick() * NEEDLE_LENGTHS.length)]!;
    const start = Math.floor(pick() * Math.max(1, chars.length - length));
    const needle = chars.slice(start, start + length).join("").trim();
    if (needle) out.push(needle);
    const words = source.split(/\s+/).filter((word) => word.length > 2);
    if (words.length) out.push(words[Math.floor(pick() * words.length)]!);
  }
  return out;
}

export const PERSON_SEARCH_MAX_CHARS = 500;

type Read = (reads: Array<{ sql: string; params: Array<string | number> }>) => Promise<unknown[][]>;

export async function sampleNeedles(read: Read, count: number, pick: () => number = Math.random): Promise<string[]> {
  if (count <= 0) return [];
  const [[top]] = await read([{ sql: "SELECT max(rowid) AS top FROM messages", params: [] }]) as [[{ top: number | null }]];
  const highest = Number(top?.top ?? 0);
  if (!highest) return [];
  const ids = Array.from({ length: count * 4 }, () => 1 + Math.floor(pick() * highest));
  const [rows] = await read([{
    sql: "SELECT text, json_extract(json, '$.tool.name') AS tool FROM messages WHERE rowid IN (SELECT value FROM json_each(?)) AND kind IN ('text', 'activity')",
    params: [JSON.stringify(ids)],
  }]) as [Array<{ text: string | null; tool: string | null }>];
  return needlesFrom(rows, pick).slice(0, count);
}
