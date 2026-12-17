import type { DogDoing } from "@/components/dog-motion";
import type { WorkLine, WorkLineFace } from "./work-line";

export const STEADY_LINE = { holdMs: 3_000, windowMs: 12_000, quickAfter: 3, calmMs: 30_000, longStepMs: 15_000, pauseMs: 2_000 } as const;

export interface SteadyRules<T> {
  says(item: T): string;
  words(item: T): string;
  urgent(item: T): boolean;
  same(a: T, b: T): boolean;
  waits(item: T): boolean;
  replying(item: T): boolean;
}

export interface Waiting {
  saying: string;
  since: number;
}

export interface Steady<T> {
  shown: T;
  shownAt: number;
  latest: T;
  waiting: Waiting | null;
  saying: string;
  sayingSince: number;
  changes: readonly number[];
  quickUntil: number | null;
}

export interface SteadyTurn<T> {
  steady: Steady<T> | null;
  recheckAt: number | null;
}

function sameTimes(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((at, index) => at === b[index]);
}

function soonest(...times: Array<number | null>): number | null {
  const set = times.filter((at): at is number => at !== null);
  return set.length ? Math.min(...set) : null;
}

function settle<T>(rules: SteadyRules<T>, before: Steady<T>, next: Steady<T>): Steady<T> {
  const shown = rules.same(before.shown, next.shown) ? before.shown : next.shown;
  const latest = rules.same(before.latest, next.latest) ? before.latest : next.latest;
  const changes = sameTimes(before.changes, next.changes) ? before.changes : next.changes;
  const same = shown === before.shown && latest === before.latest && changes === before.changes && next.shownAt === before.shownAt
    && next.waiting === before.waiting && next.saying === before.saying && next.sayingSince === before.sayingSince && next.quickUntil === before.quickUntil;
  return same ? before : { ...next, shown, latest, changes };
}

export function steadyItem<T>(rules: SteadyRules<T>, before: Steady<T> | null, raw: T | null, working: T | null, now: number): SteadyTurn<T> {
  if (raw === null) return { steady: null, recheckAt: null };
  const rawSays = rules.words(raw);
  const waits = rules.waits(raw);
  if (!before) return { steady: { shown: raw, shownAt: now, latest: raw, waiting: waits ? { saying: rawSays, since: now } : null, saying: rawSays, sayingSince: now, changes: [], quickUntil: null }, recheckAt: null };
  const waiting = !waits ? null : before.waiting?.saying === rawSays ? before.waiting : { saying: rawSays, since: now };
  const stillWaits = waiting !== null && rawSays !== before.saying && !rules.urgent(before.latest) && now < waiting.since + STEADY_LINE.pauseMs;
  const pauseShowsAt = stillWaits ? waiting.since + STEADY_LINE.pauseMs : null;
  const latest = pauseShowsAt === null ? raw : before.latest;
  const saying = rules.words(latest);
  const changed = saying !== before.saying;
  const sayingSince = changed ? now : before.sayingSince;
  const changes = (changed ? [...before.changes, now] : before.changes).filter(at => now - at < STEADY_LINE.windowMs);
  const burst = changed && changes.length >= STEADY_LINE.quickAfter;
  const quickUntil = burst ? now + STEADY_LINE.calmMs : before.quickUntil !== null && now < before.quickUntil ? before.quickUntil : null;
  const kept = { latest, waiting, saying, sayingSince, changes, quickUntil };
  const shownSays = rules.says(before.shown);
  if (rules.urgent(latest) || rules.urgent(before.shown)) {
    return { steady: settle(rules, before, { ...kept, shown: latest, shownAt: rules.says(latest) === shownSays ? before.shownAt : now }), recheckAt: pauseShowsAt };
  }
  const namedAt = rules.replying(latest) ? sayingSince : Math.min(sayingSince + STEADY_LINE.longStepMs, quickUntil ?? now);
  const brief = working !== null && now < namedAt;
  const want = brief ? working : latest;
  const recheckAt = soonest(pauseShowsAt, brief ? namedAt : null);
  if (rules.says(want) === shownSays) {
    return { steady: settle(rules, before, { ...kept, shown: want, shownAt: before.shownAt }), recheckAt };
  }
  const heldUntil = before.shownAt + STEADY_LINE.holdMs;
  if (now < heldUntil) return { steady: settle(rules, before, { ...before, ...kept }), recheckAt: soonest(heldUntil, pauseShowsAt) };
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
  words: ({ line }) => lineWords(line),
  urgent: ({ line, look }) => line.kind !== "step" || look.doing === "retrying",
  same: (a, b) => JSON.stringify(a) === JSON.stringify(b),
  waits: ({ line, look }) => line.kind === "step" && (look.doing === "thinking" || look.doing === "replying"),
  replying: ({ look }) => look.doing === "replying",
};

export interface RowStep {
  step: string | null;
  doing: DogDoing | null;
}

export const ROW_RULES: SteadyRules<RowStep> = {
  says: ({ step, doing }) => `${step ?? ""}\n${doing ?? ""}`,
  words: ({ step }) => step ?? "",
  urgent: ({ doing }) => doing === "retrying",
  same: (a, b) => a.step === b.step && a.doing === b.doing,
  waits: ({ doing }) => doing === "thinking" || doing === "replying",
  replying: ({ doing }) => doing === "replying",
};
