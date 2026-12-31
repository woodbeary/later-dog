import { z } from "zod";
import type { InternalRouteHandler } from "../routes/internal.ts";
import { PASS } from "../routes/table.ts";
import type { StoppedSwarm } from "./swarm.ts";

export const STOP_ALL_PATH = "/api/internal/stop-all";

export interface ChildTask {
  threadId: string;
  title: string;
  busy: boolean;
  waiting?: boolean;
  personWrote: boolean;
}

export interface JobsStopped {
  stopped: string[];
  partly: string[];
  left: string[];
}

export interface TeammateStop {
  name: string;
  running: boolean;
}

export type StopBy = "person" | "dog";

export interface ChildStopHost {
  swarms(botId: string, threadId: string): { goal: string; threads: string[] }[];
  jobs(threadId: string): string[];
  teammates(threadId: string): TeammateStop[];
  stopSwarms(botId: string, threadId: string, only?: readonly string[]): StoppedSwarm[];
  stopTaskReturns(botId: string, threadId: string, only?: readonly string[]): void;
  childTasks(botId: string, threadId: string): ChildTask[];
  stopTurn(botId: string, threadId: string): Promise<void>;
  stopJobs(threadId: string, only?: string): Promise<JobsStopped>;
  stopTeammates(threadId: string, byName: string, only?: readonly string[]): TeammateStop[];
  changed(threadId: string): void;
  note(threadId: string, line: string): void;
  log(line: string): void;
}

export interface StopReport {
  swarms: StoppedSwarm[];
  tasks: string[];
  kept: string[];
  unreachable: string[];
  jobs: JobsStopped;
  teammates: TeammateStop[];
  remaining?: string[];
  unmatched?: string[];
}

const NO_JOBS: JobsStopped = { stopped: [], partly: [], left: [] };

const joinJobs = (a: JobsStopped, b: JobsStopped): JobsStopped => ({
  stopped: [...a.stopped, ...b.stopped],
  partly: [...a.partly, ...b.partly],
  left: [...a.left, ...b.left],
});

export async function stopChildren(host: ChildStopHost, dog: { id: string; name: string }, threadId: string, by: StopBy, only?: readonly string[]): Promise<StopReport> {
  const scope = by === "dog" ? only : undefined;
  const names = scope && new Set(scope.map((name) => name.toLowerCase()));
  const matches = (name: string) => names === undefined || names.has(name.toLowerCase());
  const children = host.childTasks(dog.id, threadId).filter((task) => task.threadId !== threadId);
  const openSwarms = scope ? host.swarms(dog.id, threadId) : [];
  const allPartThreads = new Set(openSwarms.flatMap((swarm) => swarm.threads));
  const liveJobs = new Map(scope ? [threadId, ...children.map((task) => task.threadId)].map((id) => [id, host.jobs(id)] as const) : []);
  const openTeammates = scope ? host.teammates(threadId) : [];
  const swarms = host.stopSwarms(dog.id, threadId, scope);
  const partThreads = new Set([...swarms.flatMap((swarm) => swarm.threads), ...openSwarms.filter((swarm) => matches(swarm.goal)).flatMap((swarm) => swarm.threads)]);
  const unfinished = children.filter((task) => !partThreads.has(task.threadId) && (task.busy || task.waiting === true || Boolean(liveJobs.get(task.threadId)?.length)));
  const stopping = unfinished.filter((task) => !task.personWrote && matches(task.title));
  const kept = unfinished.filter((task) => task.personWrote && matches(task.title)).map((task) => task.title);
  const targets = new Set([...partThreads, ...stopping.map((task) => task.threadId)]);
  if (scope === undefined || targets.size) host.stopTaskReturns(dog.id, threadId, scope === undefined ? undefined : [...targets]);
  const unreachable: string[] = [];
  const titleOf = (id: string) => children.find((task) => task.threadId === id)?.title ?? "a swarm part";
  const eligibleJobs = [...liveJobs].filter(([id]) => id === threadId || !children.find((task) => task.threadId === id)?.personWrote);
  const otherJobs = scope === undefined
    ? [host.stopJobs(threadId).catch((): JobsStopped => NO_JOBS)]
    : eligibleJobs.filter(([id]) => !targets.has(id)).flatMap(([id, jobs]) => jobs.filter(matches).map((job) => host.stopJobs(id, job).catch((): JobsStopped => NO_JOBS)));
  const results = await Promise.all([...targets].map(async (target) => {
    const jobs = host.stopJobs(target).catch((): JobsStopped => NO_JOBS);
    try {
      await host.stopTurn(dog.id, target);
    } catch {
      unreachable.push(titleOf(target));
    }
    return jobs;
  }));
  const jobs = [...await Promise.all(otherJobs), ...results].reduce(joinJobs, NO_JOBS);
  const teammates = by === "dog" ? host.stopTeammates(threadId, dog.name, scope) : [];
  const selectedNames = new Set([...openSwarms.map((swarm) => swarm.goal), ...unfinished.map((task) => task.title), ...eligibleJobs.flatMap(([, jobs]) => jobs), ...openTeammates.map((mate) => mate.name)].map((name) => name.toLowerCase()));
  const remaining = scope && [
    ...openSwarms.filter((swarm) => !matches(swarm.goal)).map((swarm) => `the swarm for “${swarm.goal}”`),
    ...unfinished.filter((task) => !allPartThreads.has(task.threadId) && !targets.has(task.threadId) && !kept.includes(task.title)).map((task) => `the task “${task.title}”`),
    ...[...liveJobs].filter(([id]) => !targets.has(id)).flatMap(([id, jobs]) => jobs.filter((job) => !matches(job) || children.find((task) => task.threadId === id)?.personWrote).map((job) => `the command “${job}”`)),
    ...openTeammates.filter((mate) => !matches(mate.name)).map((mate) => `work handed to ${mate.name}`),
  ];
  const report: StopReport = { swarms, tasks: stopping.map((task) => task.title), kept, unreachable, jobs, teammates,
    ...(scope ? { remaining, unmatched: scope.filter((name) => !selectedNames.has(name.toLowerCase())) } : {}),
  };
  if (by === "person") for (const line of personLines(report)) host.note(threadId, line);
  if (somethingStopped(report)) host.changed(threadId);
  if (somethingStopped(report) || kept.length || unreachable.length) {
    host.log(`stop ${threadId} by ${by}: ${swarms.length} swarms, ${stopping.length} tasks, ${jobs.stopped.length + jobs.partly.length} commands, ${teammates.length} teammates, kept ${kept.length}, unreachable ${unreachable.length}`);
  }
  return report;
}

function somethingStopped(report: StopReport): boolean {
  return report.swarms.length > 0 || report.tasks.length > 0 || report.jobs.stopped.length > 0 || report.jobs.partly.length > 0 || report.teammates.length > 0;
}

const quoted = (titles: readonly string[]) => titles.map((title) => `“${title}”`).join(", ");

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function swarmStoppedWords(swarm: StoppedSwarm): string {
  const parts = [`${swarm.done} of ${swarm.total} parts done`];
  if (swarm.stopped) parts.push(`${swarm.stopped} stopped while working`);
  if (swarm.unstarted) parts.push(`${swarm.unstarted} never started`);
  return `the swarm for “${swarm.goal}” (${parts.join(", ")})`;
}

export function personLines(report: StopReport): string[] {
  const lines = report.swarms.map((swarm) => `Stopped ${swarmStoppedWords(swarm)}`);
  if (report.tasks.length) lines.push(`Stopped ${report.tasks.length === 1 ? "the task" : "the tasks"} this chat started: ${quoted(report.tasks)}`);
  if (report.kept.length) lines.push(`Left running ${quoted(report.kept)}, where you wrote yourself; stop it there`);
  if (report.unreachable.length) lines.push(`Could not reach ${quoted(report.unreachable)} to stop it; press Stop there`);
  return lines;
}

export function stopReportWords(report: StopReport): string {
  const stopped: string[] = [];
  for (const swarm of report.swarms) stopped.push(swarmStoppedWords(swarm));
  if (report.tasks.length) stopped.push(`${plural(report.tasks.length, "task", "tasks")} ${quoted(report.tasks)}`);
  const commands = report.jobs.stopped.length + report.jobs.partly.length;
  if (commands) stopped.push(`${plural(commands, "command", "commands")} on a computer${report.jobs.partly.length ? ` (${report.jobs.partly.length} may still be partly running)` : ""}`);
  const running = report.teammates.filter((mate) => mate.running).map((mate) => mate.name);
  const queued = report.teammates.filter((mate) => !mate.running).map((mate) => mate.name);
  if (running.length) stopped.push(`work you handed to ${running.join(", ")}`);
  if (queued.length) stopped.push(`requests to ${queued.join(", ")} that had not started`);
  const notStopped: string[] = [];
  if (report.kept.length) notStopped.push(`left running ${quoted(report.kept)}, because the person is working in ${report.kept.length === 1 ? "it" : "them"}`);
  if (report.unreachable.length) notStopped.push(`could not reach ${quoted(report.unreachable)}`);
  if (report.jobs.left.length) notStopped.push(`${plural(report.jobs.left.length, "command", "commands")} on a computer could not be stopped and may still be running`);
  const head = stopped.length ? `Stopped ${stopped.join("; ")}.` : report.remaining ? "Nothing matching that request was stopped." : "Nothing you started was still running.";
  const tail = notStopped.length ? ` Not stopped: ${notStopped.join("; ")}.` : "";
  const remaining = report.remaining?.length ? ` Still running or queued: ${report.remaining.join("; ")}.` : "";
  const unmatched = report.unmatched?.length ? ` No work matched ${quoted(report.unmatched)}.` : "";
  return `${head}${tail}${remaining}${unmatched} Tell the person in a sentence what stopped and what did not.`;
}

const stopInput = z.object({ only: z.array(z.string().min(1).max(400).refine((value) => value.trim().length > 0)).min(1).max(100).optional() }).strict();

export function createStopAllRoute(deps: { active(capability: unknown): boolean; stop(dog: { id: string; name: string }, threadId: string, only?: readonly string[]): Promise<StopReport> }): InternalRouteHandler {
  return async ({ res, path, method, json, readBody, capability, sender, threadId }) => {
    if (method !== "POST" || path !== STOP_ALL_PATH) return PASS;
    if (!deps.active(capability)) return json(res, 401, { error: "the internal turn capability has expired" });
    const parsed = stopInput.safeParse(await readBody());
    if (!parsed.success) return json(res, 400, { error: "Send an object with optional only: a nonempty list of at most 100 exact swarm goals, task titles, dog names or command run_ids (1 to 400 characters each). Nothing was stopped." });
    if (!deps.active(capability)) return json(res, 401, { error: "the internal turn capability has expired" });
    const report = await deps.stop(sender, threadId, parsed.data.only);
    return json(res, 200, { ...report, text: stopReportWords(report) });
  };
}
