import type { NativeRun } from "../../shared/native-runs";
import type { WorkState } from "../../shared/work-state";
import type { WireComputerCommand } from "../../shared/wire";
import { ageWords, helpersLine, sideJobsWords, stepNow, type LiveStep } from "../../shared/step-words";
import { BUSY_WORDS, LINE_WORDS, stepLinePhrase } from "./line-words";
import { t } from "./i18n";
import type { LocaleKey } from "@/locales";
import type { DogState } from "./mascot";
import type { DogDoing } from "@/components/dog-motion";

export type WorkLine =
  | { kind: "step"; stepId: string | null; phrase: string; age: string | null; sideJobs: string | null }
  | { kind: "helpers"; text: string; needsYou: boolean; open?: string }
  | { kind: "waiting"; text: string };

export interface WorkLineInput {
  working: boolean;
  sent?: boolean;
  run?: NativeRun;
  step?: LiveStep | null;
  work?: WorkState;
  sideJobs: number;
  helperNote?: string | null;
  turnStartedAt?: number | null;
  now: number;
}

const WAITING: Partial<Record<WorkState["kind"], LocaleKey>> = {
  "waiting-for-usage": "workLine.usage",
  "waiting-for-computer": "workLine.computer",
  "waiting-for-files": "workLine.files",
  retrying: "workLine.retrying",
};

const TURN_SLACK_MS = 5_000;

export function ofThisTurn(startedAt: number, turnStartedAt: number | null | undefined): boolean {
  return turnStartedAt == null || startedAt >= turnStartedAt - TURN_SLACK_MS;
}

export function sideJobCount(run: NativeRun | undefined, commands: readonly WireComputerCommand[] | undefined): number {
  const actors = run?.actors.filter(actor => actor.kind !== "parent" && actor.background && actor.state === "running").length ?? 0;
  return actors + (commands?.length ?? 0);
}

export function sideJobsGoing(runs: readonly NativeRun[], botId: string, commands: readonly WireComputerCommand[] | undefined): number {
  return sideJobCount(runs.find(run => run.botId === botId), commands);
}

export function helperNoteNow(runs: readonly NativeRun[]): string | null {
  let newest: { text: string; at: number } | null = null;
  for (const run of runs) {
    if (run.observation !== "live") continue;
    for (const actor of run.actors) {
      const text = actor.note?.text.trim();
      if (actor.kind === "parent" || !actor.background || actor.state !== "running" || !text || !Number.isFinite(actor.note!.at)) continue;
      if (!newest || actor.note!.at > newest.at) newest = { text, at: actor.note!.at };
    }
  }
  return newest?.text ?? null;
}

function sideJobsLine(helperNote: string | null | undefined, sideJobs: number): WorkLine | null {
  const note = helperNote?.trim();
  if (note) return { kind: "waiting", text: BUSY_WORDS.helper(note) };
  return sideJobs > 0 ? { kind: "waiting", text: t("workLine.sideJobs", { sideJobs: sideJobsWords(sideJobs) }) } : null;
}

function busyLine({ helperNote, sideJobs, turnStartedAt, now }: WorkLineInput): WorkLine {
  return sideJobsLine(helperNote, sideJobs) ?? {
    kind: "step",
    stepId: null,
    phrase: BUSY_WORDS.working,
    age: turnStartedAt == null ? null : ageWords(now - turnStartedAt),
    sideJobs: null,
  };
}

function heldBySideJobs(run: NativeRun | undefined, sideJobs: number): boolean {
  if (!run || sideJobs <= 0 || run.currentActivity) return false;
  return run.actors.find(actor => actor.kind === "parent")?.state === "waiting";
}

export function workingLine({ sideJobs, turnStartedAt, now }: Pick<WorkLineInput, "sideJobs" | "turnStartedAt" | "now">): WorkLine {
  return { kind: "step", stepId: null, phrase: BUSY_WORDS.working, age: turnStartedAt == null ? null : ageWords(now - turnStartedAt), sideJobs: sideJobs > 0 ? sideJobsWords(sideJobs) : null };
}

export const SENT_LINE: WorkLine = { kind: "step", stepId: null, phrase: LINE_WORDS.thinking, age: null, sideJobs: null };

export function workLine(input: WorkLineInput): WorkLine | null {
  const { working, run, step, work, sideJobs, now } = input;
  if (input.sent) return SENT_LINE;
  if (work?.kind === "waiting-on-dog") {
    const asking = work.dogs.find(dog => dog.ask);
    const helpers = asking ? helpersLine(work.dogs.map(dog => ({ name: dog.name, state: dog.ask ? "needsYou" as const : "running" as const }))) : null;
    return helpers && asking ? { kind: "helpers", text: helpers.text, needsYou: true, open: asking.id } : null;
  }
  const waiting = work ? WAITING[work.kind] : undefined;
  if (waiting) return { kind: "waiting", text: t(waiting) };
  if (!working || (work && work.kind !== "running")) return null;
  if (heldBySideJobs(run, sideJobs)) return sideJobsLine(input.helperNote, sideJobs);
  const current = stepNow(run, step);
  if (!current) return busyLine(input);
  return {
    kind: "step",
    stepId: current.id,
    phrase: stepLinePhrase(current, run),
    age: ageWords(now - current.startedAt),
    sideJobs: sideJobs > 0 ? sideJobsWords(sideJobs) : null,
  };
}

export interface WorkLineFace {
  state: DogState;
  doing: DogDoing | null;
}

export function workLineFace(line: WorkLine, work: WorkState | undefined, busy: DogState, step: LiveStep | null): WorkLineFace {
  if (line.kind === "helpers") return { state: line.needsYou ? "curious" : "waiting", doing: null };
  if (line.kind === "waiting") {
    if (work?.kind === "retrying") return { state: busy, doing: "retrying" };
    return { state: work?.kind === "waiting-for-usage" ? "drowsy" : "waiting", doing: null };
  }
  return { state: busy, doing: step?.kind ?? (line === SENT_LINE ? "thinking" : null) };
}
