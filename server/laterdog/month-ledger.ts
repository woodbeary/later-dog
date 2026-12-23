import { appendFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { boundRetentionDays, pruneMonthFiles } from "../decision-log.ts";
import { monthKey } from "../usage-ledger.ts";

const PRUNE_EVERY_MS = 60 * 60_000;
const MONTH_FILE = /^\d{4}-\d{2}\.ndjson$/;

export interface MonthLedger<Row> {
  append(row: Row): void;
  read(): Row[];
}

export function readMonthRows<Row>(dir: string): Row[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => MONTH_FILE.test(name)).sort();
  } catch {
    return [];
  }
  const rows: Row[] = [];
  for (const name of names) {
    let text: string;
    try {
      text = readFileSync(join(dir, name), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line) as Row);
      } catch {
        continue;
      }
    }
  }
  return rows;
}

export function monthLedger<Row>(dir: string, now: () => number = Date.now): MonthLedger<Row> {
  let prunedAt = 0;
  return {
    append(row) {
      const at = new Date(now());
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        appendFileSync(join(dir, `${monthKey(at)}.ndjson`), `${JSON.stringify(row)}\n`, { mode: 0o600 });
      } catch (error) {
        console.error(`[ledger] could not write to ${dir}: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      if (at.getTime() - prunedAt < PRUNE_EVERY_MS) return;
      prunedAt = at.getTime();
      void pruneMonthFiles(dir, boundRetentionDays(), at).catch(() => {});
    },
    read: () => readMonthRows<Row>(dir),
  };
}
