import type { CloudTaskSummary } from "../../shared/cloud-task";
import type { NativeActor, NativeHelperNote, NativeRun } from "../../shared/native-runs";
import type { WireTask, WireWaitingOn } from "../../shared/wire";
import type { WorkState } from "../../shared/work-state";
import { cloudTaskActive } from "./cloud-tasks";

export type BackgroundKind = "helper" | "task" | "job" | "computer" | "teammate";
export type BackgroundStatus = "running" | "waiting" | "needsYou" | "finished";

export type BackgroundOpen =
  | { to: "work"; threadId: string; runId: string }
  | { to: "task"; botId: string; threadId: string }
  | { to: "dog"; botId: string }
  | { to: "job"; jobId: string };

export type BackgroundStop =
  | { kind: "actor"; threadId: string; runId: string; actorId: string }
  | { kind: "job"; jobId: string };

export interface BackgroundRow {
  id: string;
  kind: BackgroundKind;
  title: string;
  status: BackgroundStatus;
  at: number;
  count?: number;
  note?: NativeHelperNote;
  open?: BackgroundOpen;
  stop?: BackgroundStop;
}

type BackgroundTask = Pick<WireTask, "threadId" | "title" | "createdAt" | "updatedAt" | "busy" | "activity" | "archivedAt" | "closedBy" | "openedBy" | "waitingOn"> & { work?: WorkState };

export interface BackgroundSource {
  botId: string;
  threadId: string;
  botThreadId: string;
  waitingOn?: readonly WireWaitingOn[];
  work?: WorkState;
  tasks?: readonly BackgroundTask[];
  runs: readonly NativeRun[];
  jobs: readonly CloudTaskSummary[];
  now: number;
}

export const BACKGROUND_FINISHED_MS = 30 * 60_000;

const ENDED = new Set(["done", "failed", "stopped"]);
const STATUS_RANK: Record<BackgroundStatus, number> = { needsYou: 0, running: 1, waiting: 2, finished: 3 };

const recent = (at: number | undefined, now: number) => typeof at === "number" && Number.isFinite(at) && now - at <= BACKGROUND_FINISHED_MS;
const timeOf = (iso: string | undefined) => { const at = iso ? Date.parse(iso) : NaN; return Number.isFinite(at) ? at : undefined; };

const helperActor = (actor: NativeActor) => actor.kind !== "parent" && !actor.ambient && Boolean(actor.parentId || actor.background || actor.kind === "task" || actor.kind === "workflow");

function actorStatus(actor: NativeActor): BackgroundStatus {
  if (ENDED.has(actor.state)) return "finished";
  return actor.state === "running" ? "running" : "waiting";
}

function helperRows(source: BackgroundSource): BackgroundRow[] {
  const rows: BackgroundRow[] = [];
  for (const run of source.runs) {
    if (run.threadId !== source.threadId) continue;
    for (const actor of run.actors) {
      if (!helperActor(actor)) continue;
      const status = run.observation === "live" || ENDED.has(actor.state) ? actorStatus(actor) : "finished";
      const at = status === "finished" ? actor.endedAt ?? actor.lastActivityAt ?? run.endedAt ?? actor.startedAt : actor.lastActivityAt ?? actor.startedAt;
      if (status === "finished" && !recent(at, source.now)) continue;
      const stoppable = status !== "finished" && run.observation === "live" && actor.canStop === true;
      rows.push({
        id: `helper:${run.id}:${actor.id}`,
        kind: "helper",
        title: actor.label,
        status,
        at,
        ...(status !== "finished" && actor.note ? { note: actor.note } : {}),
        open: { to: "work", threadId: run.threadId, runId: run.id },
        ...(stoppable ? { stop: { kind: "actor" as const, threadId: run.threadId, runId: run.id, actorId: actor.id } } : {}),
      });
    }
  }
  const work = chatScope(source)?.work;
  const counted = work?.kind === "running" ? work.helpers ?? 0 : 0;
  const live = rows.filter((row) => row.status !== "finished").length;
  if (counted > live) rows.push({ id: "helpers", kind: "helper", title: "", status: "running", at: source.now, count: counted - live });
  return rows;
}

function chatScope(source: BackgroundSource): Pick<BackgroundTask, "waitingOn" | "work"> | undefined {
  const task = source.tasks?.find((candidate) => candidate.threadId === source.threadId);
  if (task) return task;
  return source.threadId === source.botThreadId ? { waitingOn: source.waitingOn ? [...source.waitingOn] : undefined, work: source.work } : undefined;
}

function taskRows(source: BackgroundSource): BackgroundRow[] {
  const rows: BackgroundRow[] = [];
  for (const task of source.tasks ?? []) {
    if (task.threadId === source.threadId || task.openedBy?.botId !== source.botId) continue;
    if (task.openedBy.threadId && task.openedBy.threadId !== source.threadId) continue;
    const ended = task.archivedAt !== undefined || task.closedBy !== undefined;
    const status: BackgroundStatus | null = ended ? "finished" : task.activity === "waiting-on-you" ? "needsYou" : task.busy || task.activity === "working" ? "running" : null;
    const at = task.archivedAt ?? task.updatedAt ?? task.createdAt;
    if (!status || (status === "finished" && !recent(at, source.now))) continue;
    rows.push({ id: `task:${task.threadId}`, kind: "task", title: task.title, status, at, open: { to: "task", botId: source.botId, threadId: task.threadId } });
  }
  return rows;
}

function jobRows(source: BackgroundSource): BackgroundRow[] {
  const rows: BackgroundRow[] = [];
  for (const job of source.jobs) {
    if (job.conversationId !== source.threadId) continue;
    const active = cloudTaskActive(job);
    const at = (active ? timeOf(job.updatedAt) : timeOf(job.finishedAt) ?? timeOf(job.updatedAt)) ?? source.now;
    if (!active && (!job.finishedAt || !recent(at, source.now))) continue;
    const status: BackgroundStatus = active ? (job.state === "queued" ? "waiting" : "running") : "finished";
    rows.push({
      id: `job:${job.id}`,
      kind: "job",
      title: job.title,
      status,
      at,
      open: { to: "job", jobId: job.id },
      ...(active && job.stoppable ? { stop: { kind: "job" as const, jobId: job.id } } : {}),
    });
  }
  return rows;
}

function computerRows(source: BackgroundSource): BackgroundRow[] {
  const work = chatScope(source)?.work;
  const count = work?.kind === "running" ? work.computerJobs ?? 0 : 0;
  return count > 0 ? [{ id: "computer", kind: "computer", title: "", status: "running", at: work?.kind === "running" ? work.computerSince ?? source.now : source.now, count }] : [];
}

function teammateRows(source: BackgroundSource): BackgroundRow[] {
  return (chatScope(source)?.waitingOn ?? []).filter((wait) => wait.botId !== source.botId).map((wait) => ({
    id: `teammate:${wait.botId}:${wait.threadId ?? ""}`,
    kind: "teammate" as const,
    title: wait.name,
    status: wait.state === "needsYou" ? "needsYou" as const : wait.state === "queued" ? "waiting" as const : "running" as const,
    at: source.now,
    open: wait.threadId ? { to: "task" as const, botId: wait.botId, threadId: wait.threadId } : { to: "dog" as const, botId: wait.botId },
  }));
}

export function backgroundWorkRows(source: BackgroundSource): BackgroundRow[] {
  return [...teammateRows(source), ...helperRows(source), ...taskRows(source), ...jobRows(source), ...computerRows(source)]
    .sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.at - a.at);
}

export function backgroundWorkGoing(rows: readonly BackgroundRow[]): number {
  return rows.reduce((total, row) => total + (row.status === "finished" ? 0 : row.count ?? 1), 0);
}
