import type { NativeActivity, NativeActor, NativeRun } from "../../shared/native-runs";
import type { WirePlan } from "../../shared/dog-plan";
import type { CloudTaskSummary } from "../../shared/cloud-task";
import type { WireComputerCommand } from "../../shared/wire";
import { helperNoteLine } from "../../shared/helper-note";
import { stepInputPart, stepOutputPart, type StepPart } from "../../shared/step-parts";
import { activityOutcome, activityStep, ageWords, foldedSteps, goingWords, hiddenStep, lastMovedWords, stepLabel, stepNow, stepTime, type LiveStep, type OutcomeKind } from "../../shared/step-words";
import type { WorkPanelPage } from "./work-panel";
import { t } from "./i18n";
import { activityLineKind, BUSY_WORDS, linePhrase, stepLinePhrase } from "./line-words";
import { ofThisTurn } from "./work-line";
import type { TurnNote } from "./left-running";
import type { LocaleKey } from "@/locales";
import { cloudTaskActive, cloudTaskStatus } from "./cloud-tasks";

export const PANEL_WORDS = {
  get close() { return t("workPanel.close"); },
  get back() { return t("workPanel.back"); },
  get todo() { return t("workPanel.todo"); },
  get steps() { return t("workPanel.steps"); },
  get failed() { return t("workPanel.failed"); },
  get trimmed() { return t("workPanel.trimmed"); },
  get sideJobs() { return t("workPanel.sideJobs"); },
  get nothingRunning() { return t("workPanel.nothingRunning"); },
  get finishedToday() { return t("workPanel.finishedToday"); },
  get needsAnswer() { return t("workPanel.needsAnswer"); },
  get cameBack() { return t("workPanel.cameBack"); },
  get shortened() { return t("workPanel.shortened"); },
  get hidden() { return t("workPanel.hidden"); },
  get copy() { return t("workPanel.copy"); },
  get copied() { return t("workPanel.copied"); },
  get doing() { return t("workPanel.doing"); },
  get stop() { return t("workPanel.stop"); },
  get stopping() { return t("workPanel.stopping"); },
  get stopFailed() { return t("workPanel.stopFailed"); },
  get cancel() { return t("workPanel.cancel"); },
  get stopConfirm() { return t("workPanel.stopConfirm"); },
  get loading() { return t("workPanel.loading"); },
  get noSteps() { return t("workPanel.noSteps"); },
  get asked() { return t("workPanel.asked"); },
  get showAll() { return t("workPanel.showAll"); },
};

export const helpingWords = (name: string) => t("workPanel.helping", { name });
export const stopQuestion = (name: string) => t("workPanel.stopQuestion", { name });
export const startedWords = (at: number, now: number) => t("workPanel.started", { time: stepTime(at, now) });
export const lastMovedLine = (ms: number) => t("workPanel.lastMoved", { time: lastMovedWords(ms) });

export type StepGlyphKind = "spinner" | "play" | "pencil" | "page" | "magnifier" | "screen" | "paw" | "cloud";

export interface StepRow { id: string; runId: string; label: string; time: string; glyph: StepGlyphKind; live: boolean; failed: boolean; stepIds: string[] }
export interface TodoRow { text: string; mark: "done" | "working" | "current" | "next" }
export interface HelperRow { botId: string; name: string; threadId?: string; phrase: string; needsYou: boolean }
export interface SideJobCard { id: string; title: string; meta: string; glyph: StepGlyphKind; canStop: boolean; startedAt: number; lastActivityAt?: number; doing?: string; finished: boolean; actorId?: string; asked?: string; cameBack?: string }
export interface HelpingDog { botId: string; name: string; threadId?: string; state?: "queued" | "running" | "needsYou"; step?: LiveStep | null }

const GLYPHS: Partial<Record<OutcomeKind, StepGlyphKind>> = {
  command: "play", check: "play", cloud: "play", tool: "play", edit: "pencil", note: "pencil",
  read: "page", wrote: "page", delete: "page", list: "page", files: "page", search: "magnifier", chats: "magnifier", web: "magnifier", page: "magnifier", open: "magnifier",
  screen: "screen", computer: "screen", phone: "screen", help: "paw", team: "paw", dog: "paw",
};
const STEP_KINDS = new Set(["tool", "search"]);
const FINISHED = new Set(["done", "failed", "stopped"]);

export const outcomeOf = (activity: Pick<NativeActivity, "kind" | "label" | "outcome">): OutcomeKind => activityOutcome(activity);
export const glyphOf = (outcome: OutcomeKind): StepGlyphKind => GLYPHS[outcome] ?? "play";

function ownActors(run: NativeRun): Set<string> | null {
  const parents = run.actors.filter(actor => actor.kind === "parent");
  const roots = (parents.length ? parents : run.actors.filter(actor => !actor.parentId)).map(actor => actor.id);
  return roots.length ? new Set(roots) : null;
}

function foldedRows(run: NativeRun, newestFirst: readonly NativeActivity[], now: number): StepRow[] {
  return foldedSteps(newestFirst, activityStep).map(group => {
    const first = group.steps.at(-1)!;
    return { id: first.id, runId: run.id, label: group.label, time: stepTime(first.startedAt, now), glyph: first.label.endsWith("cloud_job") ? "cloud" : glyphOf(outcomeOf(first)), live: false, failed: group.failed, stepIds: group.steps.map(member => member.id) };
  });
}

const shownStep = (activity: NativeActivity) => STEP_KINDS.has(activity.kind) && !hiddenStep(outcomeOf(activity));

function actorTree(run: NativeRun, rootId: string): Set<string> {
  const tree = new Set([rootId]);
  for (let grew = true; grew;) {
    grew = false;
    for (const actor of run.actors) if (actor.parentId && tree.has(actor.parentId) && !tree.has(actor.id)) { tree.add(actor.id); grew = true; }
  }
  return tree;
}

export function sideJobSteps(run: NativeRun | undefined, activities: readonly NativeActivity[], card: Pick<SideJobCard, "actorId">, now: number): StepRow[] {
  if (!run || !card.actorId) return [];
  const tree = actorTree(run, card.actorId);
  const own = activities.filter(activity => tree.has(activity.actorId) && shownStep(activity)).sort((a, b) => b.startedAt - a.startedAt);
  const going = own.filter(activity => !FINISHED.has(activity.state)).map((activity): StepRow => ({ id: activity.id, runId: run.id, label: linePhrase(activityLineKind(activity)), time: ageWords(now - activity.startedAt) ?? "now", glyph: "spinner", live: true, failed: false, stepIds: [activity.id] }));
  return [...going, ...foldedRows(run, own.filter(activity => FINISHED.has(activity.state)), now)];
}

export function stepRows(run: NativeRun | undefined, activities: readonly NativeActivity[], now: number, reported: LiveStep | null = null, notes: readonly TurnNote[] = []): { rows: StepRow[]; trimmed: boolean } {
  if (!run) return { rows: [], trimmed: false };
  const own = ownActors(run);
  const step = stepNow(run, reported);
  const rows: StepRow[] = [];
  if (step) {
    const age = ageWords(now - step.startedAt);
    rows.push({ id: step.id, runId: run.id, label: stepLinePhrase(step, run), time: age ?? "now", glyph: "spinner", live: true, failed: false, stepIds: [step.id] });
  }
  const finished = activities
    .filter(activity => shownStep(activity) && FINISHED.has(activity.state) && activity.id !== step?.id && (!own || own.has(activity.actorId)));
  const entries: Array<{ at: number; activity?: NativeActivity; note?: TurnNote }> = [
    ...finished.map(activity => ({ at: activity.startedAt, activity })),
    ...notes.map(note => ({ at: note.at, note })),
  ].sort((a, b) => b.at - a.at);
  let together: NativeActivity[] = [];
  const settle = () => {
    rows.push(...foldedRows(run, together, now));
    together = [];
  };
  for (const entry of entries) {
    if (entry.activity) { together.push(entry.activity); continue; }
    settle();
    if (entry.note) rows.push({ id: entry.note.id, runId: run.id, label: entry.note.title, time: stepTime(entry.note.at, now), glyph: "play", live: false, failed: false, stepIds: [entry.note.id] });
  }
  settle();
  return { rows, trimmed: Boolean(run.truncated) };
}

export function todoRows(plan: WirePlan | null | undefined, working: boolean, turnStartedAt: number | null = null): TodoRow[] {
  if (!plan?.items.length) return [];
  if (working && !ofThisTurn(plan.updatedAt, turnStartedAt)) return [];
  return plan.items.map(item => ({ text: item.text, mark: item.status === "done" ? "done" : item.status === "in_progress" ? (working ? "working" : "current") : "next" }));
}

export function helperRows(dogs: readonly HelpingDog[], now: number): HelperRow[] {
  return dogs.map(dog => {
    if (dog.state === "needsYou") return { botId: dog.botId, name: dog.name, threadId: dog.threadId, phrase: PANEL_WORDS.needsAnswer, needsYou: true };
    const step = dog.step;
    const phrase = step ? stepLinePhrase(step) : BUSY_WORDS.working;
    const age = step ? ageWords(now - step.startedAt) : null;
    return { botId: dog.botId, name: dog.name, threadId: dog.threadId, phrase: age ? `${phrase} · ${age}` : phrase, needsYou: false };
  });
}

const sideJobMeta = (startedAt: number, lastActivityAt: number, now: number) => {
  const going = goingWords(now - startedAt);
  return now - startedAt < 60_000 ? going : `${going} · last moved ${lastMovedWords(now - lastActivityAt)}`;
};
const endedMeta = (ended: string, ms: number) => `${ended} · ${lastMovedWords(ms)}`;
const actorEnded = (state: NativeActor["state"]) => state === "failed" ? PANEL_WORDS.failed : state === "stopped" ? t("cloudTask.status.stopped") : t("tasks.status.done");
const timeOf = (iso: string | undefined) => { const at = iso ? Date.parse(iso) : NaN; return Number.isFinite(at) ? at : undefined; };
const sideActor = (actor: NativeActor) => actor.kind !== "parent" && (actor.background === true || actor.kind === "task");
const startOfToday = (now: number) => { const day = new Date(now); day.setHours(0, 0, 0, 0); return day.getTime(); };

export function sideJobCards(run: NativeRun | undefined, jobs: readonly CloudTaskSummary[], now: number, commands: readonly WireComputerCommand[] = []): { running: SideJobCard[]; finished: SideJobCard[] } {
  const cards: SideJobCard[] = commands.map(command => ({ id: `command:${command.id}`, title: command.words, meta: goingWords(now - command.startedAt), glyph: "play", canStop: false, startedAt: command.startedAt, finished: false }));
  for (const job of jobs) {
    const startedAt = timeOf(job.startedAt) ?? timeOf(job.createdAt) ?? now;
    const finished = Boolean(job.finishedAt) || !cloudTaskActive(job);
    const lastActivityAt = timeOf(finished ? job.finishedAt ?? job.updatedAt : job.updatedAt) ?? startedAt;
    cards.push({ id: `job:${job.id}`, title: job.title, meta: finished ? endedMeta(cloudTaskStatus({ summary: job }).label, now - lastActivityAt) : sideJobMeta(startedAt, lastActivityAt, now), glyph: "cloud", canStop: !finished && job.stoppable, startedAt, lastActivityAt, finished, ...(job.stage ? { doing: job.stage } : {}) });
  }
  for (const actor of run?.actors ?? []) {
    if (!sideActor(actor)) continue;
    const lastActivityAt = actor.lastActivityAt ?? actor.startedAt;
    const finished = FINISHED.has(actor.state);
    const asked = actor.task?.trim() && actor.task.trim() !== actor.label.trim() ? actor.task.trim() : undefined;
    const cameBack = actor.summary?.trim() || undefined;
    const doing = finished ? undefined : actor.activity?.trim() || (asked || cameBack ? undefined : actor.task?.trim());
    const note = finished ? null : helperNoteLine(actor.note, now);
    cards.push({ id: `actor:${actor.id}`, title: actor.label, meta: finished ? endedMeta(actorEnded(actor.state), now - lastActivityAt) : note ?? sideJobMeta(actor.startedAt, lastActivityAt, now), glyph: actor.kind === "subagent" ? "paw" : "play", canStop: false, startedAt: actor.startedAt, lastActivityAt, finished, actorId: actor.id, ...(doing && doing !== cameBack ? { doing } : {}), ...(asked ? { asked } : {}), ...(cameBack ? { cameBack } : {}) });
  }
  const today = startOfToday(now);
  return {
    running: cards.filter(card => !card.finished).sort((a, b) => a.startedAt - b.startedAt),
    finished: cards.filter(card => card.finished && card.lastActivityAt! >= today).sort((a, b) => b.lastActivityAt! - a.lastActivityAt!),
  };
}

const INPUT_LABELS: Partial<Record<OutcomeKind, LocaleKey>> = {
  command: "workPanel.input.ran", check: "workPanel.input.ran", cloud: "workPanel.input.ran",
  read: "workPanel.input.read", list: "workPanel.input.read", edit: "workPanel.input.changed", delete: "workPanel.input.changed", wrote: "workPanel.input.wrote",
  search: "workPanel.input.lookedFor", chats: "workPanel.input.lookedFor", web: "workPanel.input.lookedFor", page: "workPanel.input.lookedFor", open: "workPanel.input.lookedFor",
  help: "workPanel.input.asked", team: "workPanel.input.asked",
};

export function stepDetail(activity: NativeActivity): { title: string; inputLabel: string; outputLabel: string; input: StepPart; output: StepPart; shortened: boolean; hidden: boolean } {
  const outcome = outcomeOf(activity);
  const stored = { input: activity.input ?? "", output: activity.output ?? activity.text ?? "" };
  const input = stepInputPart(stored.input);
  const output = stepOutputPart(stored.output, outcome);
  return {
    title: stepLabel(activityStep(activity)),
    inputLabel: t(INPUT_LABELS[outcome] ?? "workPanel.input.sent"),
    outputLabel: PANEL_WORDS.cameBack,
    input, output,
    shortened: Boolean(activity.truncated) || input.shortened || output.shortened,
    hidden: /«redacted|\[redacted/i.test(stored.input + stored.output),
  };
}

export function panelTitle(page: WorkPanelPage, botName: string, pushedTitle?: string, working = true): string {
  if (page.kind === "work") return t(page.runId || !working ? "workPanel.titleDid" : "workPanel.titleDoing", { name: botName });
  if (page.kind === "side-jobs") return PANEL_WORDS.sideJobs;
  return pushedTitle ?? "";
}
