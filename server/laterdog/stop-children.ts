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
  stopSwarms(botId: string, threadId: string): StoppedSwarm[];
  childTasks(botId: string, threadId: string): ChildTask[];
  stopTurn(botId: string, threadId: string): Promise<void>;
  stopJobs(threadId: string): Promise<JobsStopped>;
  stopTeammates(threadId: string, byName: string): TeammateStop[];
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
}

const NO_JOBS: JobsStopped = { stopped: [], partly: [], left: [] };

const joinJobs = (a: JobsStopped, b: JobsStopped): JobsStopped => ({
  stopped: [...a.stopped, ...b.stopped],
  partly: [...a.partly, ...b.partly],
  left: [...a.left, ...b.left],
});

export async function stopChildren(host: ChildStopHost, dog: { id: string; name: string }, threadId: string, by: StopBy): Promise<StopReport> {
  const swarms = host.stopSwarms(dog.id, threadId);
  const partThreads = new Set(swarms.flatMap((swarm) => swarm.threads));
  const children = host.childTasks(dog.id, threadId).filter((task) => task.threadId !== threadId);
  const unfinished = children.filter((task) => !partThreads.has(task.threadId) && (task.busy || task.waiting === true));
  const stopping = unfinished.filter((task) => !task.personWrote);
  const kept = unfinished.filter((task) => task.personWrote).map((task) => task.title);
  const targets = [...partThreads, ...stopping.map((task) => task.threadId)];
  const unreachable: string[] = [];
  const titleOf = (id: string) => children.find((task) => task.threadId === id)?.title ?? "a swarm part";
  const ownJobs = host.stopJobs(threadId).catch((): JobsStopped => NO_JOBS);
  const results = await Promise.all(targets.map(async (target) => {
    const jobs = host.stopJobs(target).catch((): JobsStopped => NO_JOBS);
    try {
      await host.stopTurn(dog.id, target);
    } catch {
      unreachable.push(titleOf(target));
    }
    return jobs;
  }));
  const jobs = [await ownJobs, ...results].reduce(joinJobs, NO_JOBS);
  const teammates = by === "dog" ? host.stopTeammates(threadId, dog.name) : [];
  const report: StopReport = { swarms, tasks: stopping.map((task) => task.title), kept, unreachable, jobs, teammates };
  if (by === "person") for (const line of personLines(report)) host.note(threadId, line);
  if (swarms.length || stopping.length || teammates.length) host.changed(threadId);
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
  const head = stopped.length ? `Stopped ${stopped.join("; ")}.` : "Nothing you started was still running.";
  const tail = notStopped.length ? ` Not stopped: ${notStopped.join("; ")}.` : "";
  return `${head}${tail} Tell the person in a sentence what stopped and what did not.`;
}

export function createStopAllRoute(deps: { active(capability: unknown): boolean; stop(dog: { id: string; name: string }, threadId: string): Promise<StopReport> }): InternalRouteHandler {
  return async ({ res, path, method, json, capability, sender, threadId }) => {
    if (method !== "POST" || path !== STOP_ALL_PATH) return PASS;
    if (!deps.active(capability)) return json(res, 401, { error: "the internal turn capability has expired" });
    const report = await deps.stop(sender, threadId);
    return json(res, 200, { ...report, text: stopReportWords(report) });
  };
}
