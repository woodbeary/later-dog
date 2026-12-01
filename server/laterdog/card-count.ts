import type { DecisionRow } from "../decision-log.ts";

export type CardKind =
  | "question"
  | "engine-permission"
  | "owner-guard"
  | "send-for-you"
  | "review"
  | "mac"
  | `always-ask:${string}`;

const REVIEWS = new Set(["profile", "routine", "skill", "model"]);

export const KEPT_UNDER_FULL: ReadonlySet<string> = new Set([
  "send-for-you",
  "always-ask:pays",
  "always-ask:sends-for-you",
]);

export function cardKind(row: Pick<DecisionRow, "source" | "rule">): CardKind {
  if (row.source === "question") return "question";
  if (row.source === "always-asks") return `always-ask:${row.rule ?? "unknown"}`;
  if (row.source === "owner-guard") return "owner-guard";
  if (row.source === "outbound") return "send-for-you";
  if (row.source === "mac") return "mac";
  if (REVIEWS.has(row.source)) return "review";
  return "engine-permission";
}

export interface DogCount {
  dog: string;
  cards: number;
  mode?: string;
}

export interface CardDay {
  day: string;
  cards: number;
  keptUnderFull: number;
  byKind: Record<string, number>;
  byDog: Record<string, number>;
}

export interface CardReport {
  from: string | null;
  to: string | null;
  rows: number;
  cards: number;
  keptUnderFull: number;
  days: CardDay[];
  byKind: Record<string, number>;
  byDog: DogCount[];
}

const bump = (counts: Record<string, number>, key: string) => {
  counts[key] = (counts[key] ?? 0) + 1;
};

export function countCards(
  rows: readonly DecisionRow[],
  options: { timeZone?: string; modes?: ReadonlyMap<string, string> } = {},
): CardReport {
  const dayOf = new Intl.DateTimeFormat("en-CA", { timeZone: options.timeZone ?? "UTC", year: "numeric", month: "2-digit", day: "2-digit" });
  const days = new Map<string, CardDay>();
  const byKind: Record<string, number> = {};
  const byDog = new Map<string, DogCount>();
  let cards = 0;
  let kept = 0;
  const times = rows.map((row) => Date.parse(row.at)).filter(Number.isFinite).sort((a, b) => a - b);
  for (const row of rows) {
    if (row.decision !== "card-shown") continue;
    const at = Date.parse(row.at);
    if (!Number.isFinite(at)) continue;
    const day = dayOf.format(at);
    const kind = cardKind(row);
    const dog = row.botName || row.botId || "unknown";
    const keptHere = KEPT_UNDER_FULL.has(kind) ? 1 : 0;
    const entry = days.get(day) ?? { day, cards: 0, keptUnderFull: 0, byKind: {}, byDog: {} };
    entry.cards += 1;
    entry.keptUnderFull += keptHere;
    bump(entry.byKind, kind);
    bump(entry.byDog, dog);
    days.set(day, entry);
    bump(byKind, kind);
    const counted = byDog.get(dog) ?? { dog, cards: 0, ...(row.botId && options.modes?.has(row.botId) ? { mode: options.modes.get(row.botId) } : {}) };
    counted.cards += 1;
    byDog.set(dog, counted);
    cards += 1;
    kept += keptHere;
  }
  return {
    from: times.length ? new Date(times[0]!).toISOString() : null,
    to: times.length ? new Date(times.at(-1)!).toISOString() : null,
    rows: rows.length,
    cards,
    keptUnderFull: kept,
    days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
    byKind,
    byDog: [...byDog.values()].sort((a, b) => b.cards - a.cards || a.dog.localeCompare(b.dog)),
  };
}

export function cardReportText(report: CardReport): string {
  const lines = [
    `Decision rows ${report.rows}, from ${report.from ?? "-"} to ${report.to ?? "-"}`,
    `Cards shown ${report.cards}; ${report.keptUnderFull} of a kind Full access keeps (money, messages sent in your name)`,
    "",
    "Per day",
  ];
  for (const day of report.days) {
    const kinds = Object.entries(day.byKind).sort((a, b) => b[1] - a[1]).map(([kind, count]) => `${kind} ${count}`).join(", ");
    lines.push(`  ${day.day}  ${String(day.cards).padStart(4)}  ${kinds}`);
  }
  lines.push("", "By kind");
  for (const [kind, count] of Object.entries(report.byKind).sort((a, b) => b[1] - a[1])) lines.push(`  ${String(count).padStart(5)}  ${kind}`);
  lines.push("", "By dog");
  for (const dog of report.byDog) lines.push(`  ${String(dog.cards).padStart(5)}  ${dog.dog}${dog.mode ? ` (now ${dog.mode})` : ""}`);
  return lines.join("\n") + "\n";
}
