import type { DogDoing } from "@/components/dog-motion";
import type { WorkLine, WorkLineFace } from "./work-line";

export const STEADY_LINE = { holdMs: 3_000, windowMs: 12_000, quickAfter: 3, longStepMs: 15_000 } as const;

export interface SteadyRules<T> {
  says(item: T): string;
  urgent(item: T): boolean;
  same(a: T, b: T): boolean;
}

export interface Steady<T> {
  shown: T;
  shownAt: number;
  saying: string;
  sayingSince: number;
  changes: readonly number[];
  quick: boolean;
}

export interface SteadyTurn<T> {
  steady: Steady<T> | null;
  recheckAt: number | null;
}

function sameTimes(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((at, index) => at === b[index]);
}

function settle<T>(rules: SteadyRules<T>, before: Steady<T>, next: Steady<T>): Steady<T> {
  const shown = rules.same(before.shown, next.shown) ? before.shown : next.shown;
  const changes = sameTimes(before.changes, next.changes) ? before.changes : next.changes;
  const same = shown === before.shown && changes === before.changes && next.shownAt === before.shownAt
    && next.saying === before.saying && next.sayingSince === before.sayingSince && next.quick === before.quick;
  return same ? before : { ...next, shown, changes };
}

export function steadyItem<T>(rules: SteadyRules<T>, before: Steady<T> | null, raw: T | null, working: T | null, now: number): SteadyTurn<T> {
  if (raw === null) return { steady: null, recheckAt: null };
  const saying = rules.says(raw);
  if (!before) return { steady: { shown: raw, shownAt: now, saying, sayingSince: now, changes: [], quick: false }, recheckAt: null };
  const changed = saying !== before.saying;
  const sayingSince = changed ? now : before.sayingSince;
  const changes = (changed ? [...before.changes, now] : before.changes).filter(at => now - at < STEADY_LINE.windowMs);
  const quick = before.quick || changes.length >= STEADY_LINE.quickAfter;
  const kept = { saying, sayingSince, changes, quick };
  const shownSays = rules.says(before.shown);
  if (rules.urgent(raw) || rules.urgent(before.shown)) {
    return { steady: settle(rules, before, { ...kept, shown: raw, shownAt: saying === shownSays ? before.shownAt : now }), recheckAt: null };
  }
  const longStepAt = sayingSince + STEADY_LINE.longStepMs;
  const brief = quick && working !== null && now < longStepAt;
  const want = brief ? working : raw;
  const recheckAt = brief ? longStepAt : null;
  if (rules.says(want) === shownSays) {
    return { steady: settle(rules, before, { ...kept, shown: want, shownAt: before.shownAt }), recheckAt };
  }
  const heldUntil = before.shownAt + STEADY_LINE.holdMs;
  if (now < heldUntil) return { steady: settle(rules, before, { ...before, ...kept }), recheckAt: heldUntil };
  return { steady: settle(rules, before, { ...kept, shown: want, shownAt: now }), recheckAt };
}

export interface ShownWork {
  line: WorkLine;
  look: WorkLineFace;
}

function lineWords(line: WorkLine): string {
  if (line.kind === "step") return line.phrase;
  if (line.kind === "helpers") return [line.text, line.needsYou ? "asks" : "", line.open ?? ""].join("\n");
  return line.text;
}

export const WORK_RULES: SteadyRules<ShownWork> = {
  says: ({ line, look }) => [line.kind, lineWords(line), look.state, look.doing ?? ""].join("\n"),
  urgent: ({ line, look }) => line.kind !== "step" || look.doing === "retrying",
  same: (a, b) => JSON.stringify(a) === JSON.stringify(b),
};

export interface RowStep {
  step: string | null;
  doing: DogDoing | null;
}

export const ROW_RULES: SteadyRules<RowStep> = {
  says: ({ step, doing }) => `${step ?? ""}\n${doing ?? ""}`,
  urgent: ({ doing }) => doing === "retrying",
  same: (a, b) => a.step === b.step && a.doing === b.doing,
};
