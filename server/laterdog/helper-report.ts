import type { DatabaseSync } from "node:sqlite";
import type { NativeActivity, NativeActor, NativeActorState, NativeRun } from "../../shared/native-runs.ts";
import { claudeAgentId } from "./claude-native-activity.ts";
import type { NativeRunDatabase } from "./native-run-store.ts";

export const HELPER_RUNS_READ = 12;
export const HELPER_ENDED_SHOWN_MS = 2 * 60 * 60_000;
export const HELPERS_SHOWN = 8;
const ITEMS_READ = 40;
const TASK_CHARS = 300;
const NOTE_CHARS = 400;
const STEP_CHARS = 140;

export interface HelperView {
  id: string;
  agentId?: string;
  runId: string;
  label: string;
  task?: string;
  state: NativeActorState;
  alive: boolean;
  background: boolean;
  startedAt: number;
  endedAt?: number;
  lastActivityAt: number;
  latestNote?: string;
  lastStep?: string;
  failures: number;
}

const openActor = (state: NativeActorState): boolean => state === "running" || state === "waiting";
const helperActor = (actor: NativeActor): boolean => (actor.kind === "subagent" || actor.kind === "workflow") && !actor.ambient;
const followed = (run: NativeRun): boolean => run.observation === "live" || run.observation === "partial";

function flat(text: string | undefined, limit: number): string | undefined {
  const value = text?.replace(/\s+/g, " ").trim();
  if (!value) return undefined;
  return value.length > limit ? `${value.slice(0, limit - 1).trimEnd()}…` : value;
}

function recentRuns(database: DatabaseSync, threadId: string): NativeRun[] {
  const rows = database.prepare("SELECT json FROM native_runs WHERE thread_id = ? ORDER BY started_at DESC, id DESC LIMIT ?")
    .all(threadId, HELPER_RUNS_READ) as Array<{ json: string }>;
  return rows.map(row => JSON.parse(row.json) as NativeRun);
}

function sameHelper(run: NativeRun, actor: NativeActor): NativeActor[] {
  if (actor.nativeId === undefined) return [actor];
  return run.actors.filter(other => other.id === actor.id || other.nativeId === actor.nativeId);
}

function actorItems(database: DatabaseSync, runId: string, actorIds: readonly string[]): { recent: NativeActivity[]; failures: number } {
  const marks = actorIds.map(() => "?").join(", ");
  const recent = (database.prepare(`SELECT json FROM native_run_items WHERE run_id = ? AND json_extract(json, '$.actorId') IN (${marks}) ORDER BY sequence DESC LIMIT ?`)
    .all(runId, ...actorIds, ITEMS_READ) as Array<{ json: string }>).map(row => JSON.parse(row.json) as NativeActivity);
  const failed = database.prepare(`SELECT COUNT(*) AS count FROM native_run_items WHERE run_id = ? AND json_extract(json, '$.actorId') IN (${marks}) AND json_extract(json, '$.state') = 'failed'`)
    .get(runId, ...actorIds) as { count: number };
  return { recent, failures: failed.count };
}

function stepOf(activity: NativeActivity): string {
  const detail = flat(activity.subject ?? activity.input, STEP_CHARS);
  return detail ? `${activity.label}: ${detail}` : activity.label;
}

function view(database: DatabaseSync, run: NativeRun, actor: NativeActor): HelperView {
  const records = sameHelper(run, actor);
  const { recent, failures } = actorItems(database, run.id, records.map(record => record.id));
  const note = recent.find(item => item.kind === "message" && item.text?.trim());
  const step = recent.find(item => item.kind === "tool" || item.kind === "search");
  const latestNote = flat(note?.text ?? actor.summary ?? actor.activity, NOTE_CHARS);
  const agentId = claudeAgentId(actor);
  return {
    id: actor.nativeId ?? actor.id,
    ...(agentId ? { agentId } : {}),
    runId: run.id,
    label: actor.label,
    ...(actor.task ? { task: flat(actor.task, TASK_CHARS) } : {}),
    state: actor.state,
    alive: openActor(actor.state) && followed(run),
    background: actor.background === true,
    startedAt: actor.startedAt,
    ...(actor.endedAt !== undefined ? { endedAt: actor.endedAt } : {}),
    lastActivityAt: Math.max(actor.startedAt, ...records.map(record => record.lastActivityAt ?? 0)),
    ...(latestNote ? { latestNote } : {}),
    ...(step ? { lastStep: stepOf(step) } : {}),
    failures,
  };
}

function better(a: { run: NativeRun; actor: NativeActor }, b: { run: NativeRun; actor: NativeActor }): boolean {
  if (Boolean(a.actor.task) !== Boolean(b.actor.task)) return Boolean(a.actor.task);
  return (a.actor.lastActivityAt ?? a.actor.startedAt) > (b.actor.lastActivityAt ?? b.actor.startedAt);
}

export function helperViews(database: DatabaseSync, threadId: string, now: number): HelperView[] {
  const chosen = new Map<string, { run: NativeRun; actor: NativeActor }>();
  for (const run of recentRuns(database, threadId)) {
    for (const actor of run.actors) {
      if (!helperActor(actor)) continue;
      const shown = (openActor(actor.state) && followed(run)) || now - (actor.endedAt ?? actor.lastActivityAt ?? actor.startedAt) <= HELPER_ENDED_SHOWN_MS;
      if (!shown) continue;
      const key = actor.nativeId ?? actor.id;
      const known = chosen.get(key);
      if (!known || better({ run, actor }, known)) chosen.set(key, { run, actor });
    }
  }
  return [...chosen.values()]
    .map(({ run, actor }) => view(database, run, actor))
    .sort((a, b) => Number(b.alive) - Number(a.alive) || b.lastActivityAt - a.lastActivityAt)
    .slice(0, HELPERS_SHOWN);
}

export function helperFromBeforeStillWorking(database: DatabaseSync, threadId: string, before: number): boolean {
  const rows = database.prepare("SELECT json FROM native_runs WHERE thread_id = ? AND observation IN ('live', 'partial')").all(threadId) as Array<{ json: string }>;
  return rows.some((row) => (JSON.parse(row.json) as NativeRun).actors.some((actor) => helperActor(actor) && openActor(actor.state) && actor.startedAt < before));
}

export function runningHelpers(database: DatabaseSync, threadId: string, now: number): HelperView[] {
  return helperViews(database, threadId, now).filter(helper => helper.alive);
}

export function readHelpers(access: NativeRunDatabase, threadId: string, now: number): HelperView[] {
  return access.read(database => helperViews(database, threadId, now));
}

function ago(now: number, at: number): string {
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return "under a minute ago";
  if (minutes < 120) return `${minutes} min ago`;
  return `${Math.round(minutes / 60)} h ago`;
}

function standing(helper: HelperView): string {
  if (helper.alive) return "still running";
  if (openActor(helper.state)) return "no longer running: its session ended before it reported back";
  return { done: "finished", failed: "failed", stopped: "stopped", paused: "paused", running: "running", waiting: "waiting" }[helper.state];
}

export function helperReportText(helpers: readonly HelperView[], now: number): string {
  if (!helpers.length) return "No helpers are running in this chat, and none ended in the last 2 hours.";
  const lines = helpers.map(helper => {
    const when = helper.alive || helper.endedAt === undefined
      ? `started ${ago(now, helper.startedAt)}, last did something ${ago(now, helper.lastActivityAt)}`
      : `ended ${ago(now, helper.endedAt)}`;
    return [
      `- "${helper.label}": ${standing(helper)}; ${when}; ${helper.failures} failed step${helper.failures === 1 ? "" : "s"}.`,
      helper.agentId ? `  Agent id: ${helper.agentId}` : "",
      helper.task ? `  Asked: ${helper.task}` : "",
      helper.lastStep ? `  Last step: ${helper.lastStep}` : "",
      helper.latestNote ? `  Latest note: ${helper.latestNote}` : "",
    ].filter(Boolean).join("\n");
  });
  return `${lines.join("\n")}\nThis is what the helpers reported to later.dog. Before telling the person more, check where the work itself writes its progress.`;
}
