import type { DogDoing } from "@/components/dog-motion";
import type { WorkLine, WorkLineFace } from "./work-line";

export const STEADY_LINE = { holdMs: 3_000, windowMs: 12_000, quickAfter: 3, pauseMs: 2_000, replyMs: 2_000 } as const;

export interface SteadyRules<T> {
  says(item: T): string;
  words(item: T): string;
  urgent(item: T): boolean;
  same(a: T, b: T): boolean;
  pausing(item: T): boolean;
  replying(item: T): boolean;
}

export interface Steady<T> {
  shown: T;
  shownAt: number;
  latest: T;
  pausedAt: number | null;
  saying: string;
  sayingSince: number;
  changes: readonly number[];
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
    && next.pausedAt === before.pausedAt && next.saying === before.saying && next.sayingSince === before.sayingSince;
  return same ? before : { ...next, shown, latest, changes };
}

export function steadyItem<T>(rules: SteadyRules<T>, before: Steady<T> | null, raw: T | null, working: T | null, now: number): SteadyTurn<T> {
  if (raw === null) return { steady: null, recheckAt: null };
  const pausing = rules.pausing(raw);
  if (!before) return { steady: { shown: raw, shownAt: now, latest: raw, pausedAt: pausing ? now : null, saying: rules.words(raw), sayingSince: now, changes: [] }, recheckAt: null };
  const pausedAt = pausing ? before.pausedAt ?? now : null;
  const pauseWaits = pausedAt !== null && !rules.pausing(before.latest) && !rules.urgent(before.latest) && now < pausedAt + STEADY_LINE.pauseMs;
  const pauseShowsAt = pauseWaits ? pausedAt + STEADY_LINE.pauseMs : null;
  const latest = pauseShowsAt === null ? raw : before.latest;
  const saying = rules.words(latest);
  const changed = saying !== before.saying;
  const sayingSince = changed ? now : before.sayingSince;
  const changes = (changed ? [...before.changes, now] : before.changes).filter(at => now - at < STEADY_LINE.windowMs);
  const kept = { latest, pausedAt, saying, sayingSince, changes };
  const shownSays = rules.says(before.shown);
  if (rules.urgent(latest) || rules.urgent(before.shown)) {
    return { steady: settle(rules, before, { ...kept, shown: latest, shownAt: rules.says(latest) === shownSays ? before.shownAt : now }), recheckAt: pauseShowsAt };
  }
  const quickUntil = changes.length >= STEADY_LINE.quickAfter ? changes.at(-STEADY_LINE.quickAfter)! + STEADY_LINE.windowMs : null;
  const replyShowsAt = rules.replying(latest) ? sayingSince + STEADY_LINE.replyMs : null;
  const brief = quickUntil !== null && working !== null && (replyShowsAt === null || now < replyShowsAt);
  const want = brief ? working : latest;
  const recheckAt = soonest(pauseShowsAt, brief ? quickUntil : null, brief ? replyShowsAt : null);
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
  pausing: ({ line, look }) => line.kind === "step" && look.doing === "thinking",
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
  pausing: ({ doing }) => doing === "thinking",
  replying: ({ doing }) => doing === "replying",
};
