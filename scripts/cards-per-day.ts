#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { readDecisions, type DecisionRow } from "../server/decision-log.ts";
import { cardReportText, countCards } from "../server/laterdog/card-count.ts";

const { values } = parseArgs({
  options: {
    url: { type: "string" },
    data: { type: "string" },
    tz: { type: "string", default: "America/Los_Angeles" },
    json: { type: "string" },
  },
});

async function get<T>(base: string, path: string): Promise<T> {
  const token = process.env.LATERDOG_TOKEN;
  const response = await fetch(new URL(path, base), { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!response.ok) throw new Error(`${path} answered ${response.status}`);
  return await response.json() as T;
}

let rows: DecisionRow[];
const modes = new Map<string, string>();
if (values.data) {
  rows = readDecisions(values.data, Number.MAX_SAFE_INTEGER);
} else {
  const base = values.url ?? "http://127.0.0.1:8999";
  rows = (await get<{ decisions: DecisionRow[] }>(base, "/api/decisions?limit=10000000")).decisions;
  const bots = (await get<{ bots: Array<{ id: string; approvalMode?: string }> }>(base, "/api/bots?messages=0")).bots;
  for (const bot of bots) modes.set(bot.id, bot.approvalMode ?? "ask");
}

const report = countCards(rows, { timeZone: values.tz, modes });
if (values.json) writeFileSync(values.json, JSON.stringify(report, null, 2) + "\n");
process.stdout.write(cardReportText(report));
