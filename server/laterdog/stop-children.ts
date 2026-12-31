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
  swarmPart?: boolean;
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
  swarms(botId: string, threadId: string): { id: string; goal: string; threads: string[] }[];
  jobs(threadId: string): string[];
  teammates(threadId: string): (TeammateStop & { id: string })[];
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

interface StopMatch {
  kind: "swarm" | "task" | "part" | "dog" | "run";
  name: string;
  handle: string;
}

interface StopCandidate extends StopMatch {
  id: string;
  threadId: string;
  protected: boolean;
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
  ambiguous?: { selector: string; matches: StopMatch[] }[];
}

const NO_JOBS: JobsStopped = { stopped: [], partly: [], left: [] };

const joinJobs = (a: JobsStopped, b: JobsStopped): JobsStopped => ({
  stopped: [...a.stopped, ...b.stopped],
  partly: [...a.partly, ...b.partly],
  left: [...a.left, ...b.left],
});

export async function stopChildren(host: ChildStopHost, dog: { id: string; name: string }, threadId: string, by: StopBy, only?: readonly string[]): Promise<StopReport> {
  const scope = by === "dog" ? only : undefined;
  const children = host.childTasks(dog.id, threadId).filter((task) => task.threadId !== threadId);
  const openSwarms = host.swarms(dog.id, threadId);
  const allPartThreads = new Set(openSwarms.flatMap((swarm) => swarm.threads));
  const threads = [threadId, ...children.map((task) => task.threadId)];
  const liveJobs = new Map(by === "dog" ? threads.map((id) => [id, host.jobs(id)] as const) : []);
  const openTeammates = new Map(by === "dog" ? threads.map((id) => [id, host.teammates(id)] as const) : []);
  const protectedThread = (id: string) => children.some((task) => task.threadId === id && task.personWrote);
  const isUnfinished = (task: ChildTask) => task.busy || task.waiting === true || Boolean(liveJobs.get(task.threadId)?.length) || Boolean(openTeammates.get(task.threadId)?.length);
  const unfinished = children.filter((task) => (scope === undefined || (!task.swarmPart && !allPartThreads.has(task.threadId))) && isUnfinished(task));
  const closedParts = scope ? children.filter((task) => task.swarmPart && !allPartThreads.has(task.threadId) && isUnfinished(task)) : [];
  const candidates: StopCandidate[] = [
    ...openSwarms.map((swarm): StopCandidate => ({ kind: "swarm", name: swarm.goal, handle: `swarm:${swarm.id}`, id: swarm.id, threadId, protected: false })),
    ...unfinished.map((task): StopCandidate => ({ kind: "task", name: task.title, handle: `task:${task.threadId}`, id: task.threadId, threadId: task.threadId, protected: task.personWrote })),
    ...closedParts.map((task): StopCandidate => ({ kind: "part", name: task.title, handle: `part:${task.threadId}`, id: task.threadId, threadId: task.threadId, protected: task.personWrote })),
    ...[...liveJobs].flatMap(([id, jobs]) => jobs.map((job): StopCandidate => ({ kind: "run", name: job, handle: `run:${job}`, id: job, threadId: id, protected: protectedThread(id) }))),
    ...[...openTeammates].flatMap(([id, mates]) => mates.map((mate): StopCandidate => ({ kind: "dog", name: mate.name, handle: `dog:${mate.id}`, id: mate.id, threadId: id, protected: protectedThread(id) }))),
  ];
  const selected = new Set<string>();
  const unmatched: string[] = [];
  const ambiguous: NonNullable<StopReport["ambiguous"]> = [];
  if (scope) for (const selector of scope) {
    const name = selector.toLowerCase();
    const exact = candidates.filter((work) => work.handle.toLowerCase() === name);
    const matches = exact.length ? exact : candidates.filter((work) => work.kind !== "part" && work.name.toLowerCase() === name);
    if (matches.length > 1) ambiguous.push({ selector, matches: matches.map(({ kind, name, handle }) => ({ kind, name, handle })) });
    else if (matches.length) selected.add(matches[0]!.handle);
    else unmatched.push(selector);
  }
  const matches = (kind: StopMatch["kind"], id: string) => scope === undefined || selected.has(`${kind}:${id}`);
  const remainingWork = (targets: Set<string>, swarmIds: Set<string>, stoppedMates: Set<string>, stoppedRuns: Set<string>) => candidates.filter((work) => {
    if (work.kind === "swarm") return !swarmIds.has(work.id);
    if (work.kind === "task" || work.kind === "part") return !targets.has(work.threadId);
    if (work.kind === "dog") return !stoppedMates.has(work.id);
    return !targets.has(work.threadId) && !stoppedRuns.has(work.id);
  }).map((work) => `${work.kind === "dog" ? "work handed to" : `the ${work.kind === "run" ? "command" : work.kind === "part" ? "swarm part" : work.kind}`} “${work.name}” (${work.handle})`);
  if (ambiguous.length) return {
    swarms: [], tasks: [], kept: [], unreachable: [], jobs: NO_JOBS, teammates: [],
    remaining: remainingWork(new Set(), new Set(), new Set(), new Set()), unmatched, ambiguous,
  };
  const swarms = host.stopSwarms(dog.id, threadId, scope && openSwarms.filter((swarm) => matches("swarm", swarm.id)).map((swarm) => swarm.id));
  const swarmIds = new Set(swarms.map((swarm) => swarm.id));
  const partThreads = new Set([...swarms.flatMap((swarm) => swarm.threads),
    ...(by === "dog" ? openSwarms.filter((swarm) => swarmIds.has(swarm.id)).flatMap((swarm) => swarm.threads) : [])]);
  const stopping = [...unfinished.filter((task) => !partThreads.has(task.threadId) && !task.personWrote && matches("task", task.threadId)),
    ...closedParts.filter((task) => !task.personWrote && matches("part", task.threadId))];
  const kept = [...unfinished.filter((task) => !partThreads.has(task.threadId) && task.personWrote && matches("task", task.threadId)),
    ...closedParts.filter((task) => task.personWrote && matches("part", task.threadId))].map((task) => task.title);
  const targets = new Set([...partThreads, ...stopping.map((task) => task.threadId)]);
  if (scope === undefined || targets.size) host.stopTaskReturns(dog.id, threadId, scope === undefined ? undefined : [...targets]);
  const unreachable: string[] = [];
  const titleOf = (id: string) => children.find((task) => task.threadId === id)?.title ?? "a swarm part";
  const matesToStop = candidates.filter((work) => work.kind === "dog" && (!work.protected || partThreads.has(work.threadId)) && (targets.has(work.threadId) || matches("dog", work.id)));
  const teammates = by === "dog" ? [...openTeammates].flatMap(([id]) => {
    const ids = matesToStop.filter((work) => work.threadId === id).map((work) => work.id);
    return ids.length || (scope === undefined && id === threadId) ? host.stopTeammates(id, dog.name, scope === undefined && id === threadId ? undefined : ids) : [];
  }) : [];
  const stoppedMates = new Set(matesToStop.map((work) => work.id));
  const runsToStop = candidates.filter((work) => work.kind === "run" && !work.protected && !targets.has(work.threadId) && matches("run", work.id));
  const otherJobs = scope === undefined
    ? [host.stopJobs(threadId).catch((): JobsStopped => NO_JOBS)]
    : runsToStop.map((work) => host.stopJobs(work.threadId, work.id).catch((): JobsStopped => NO_JOBS));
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
  const report: StopReport = { swarms, tasks: stopping.map((task) => task.title), kept, unreachable, jobs, teammates,
    ...(scope ? { remaining: remainingWork(targets, swarmIds, stoppedMates, new Set([...jobs.stopped, ...jobs.partly])), unmatched } : {}),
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
  const ambiguous = report.ambiguous?.length ? ` Ambiguous: ${report.ambiguous.map(({ selector, matches }) => `“${selector}” matched ${matches.map((match) => `${match.kind} “${match.name}” (${match.handle})`).join(", ")}`).join("; ")}. Nothing was stopped; use one of those handles in only.` : "";
  const unmatched = report.unmatched?.length ? ` No work matched ${quoted(report.unmatched)}.` : "";
  return `${head}${tail}${remaining}${unmatched}${ambiguous} Tell the person in a sentence what stopped and what did not.`;
}

const stopInput = z.object({ only: z.array(z.string().min(1).max(400).refine((value) => value.trim().length > 0)).min(1).max(100).optional() }).strict();

export function createStopAllRoute(deps: { active(capability: unknown): boolean; stop(dog: { id: string; name: string }, threadId: string, only?: readonly string[]): Promise<StopReport> }): InternalRouteHandler {
  return async ({ res, path, method, json, readBody, capability, sender, threadId }) => {
    if (method !== "POST" || path !== STOP_ALL_PATH) return PASS;
    if (!deps.active(capability)) return json(res, 401, { error: "the internal turn capability has expired" });
    const parsed = stopInput.safeParse(await readBody());
    if (!parsed.success) return json(res, 400, { error: "Send an object with optional only: a nonempty list of at most 100 exact swarm goals, task titles, dog names, command run_ids or returned handles (1 to 400 characters each). Nothing was stopped." });
    if (!deps.active(capability)) return json(res, 401, { error: "the internal turn capability has expired" });
    const report = await deps.stop(sender, threadId, parsed.data.only);
    return json(res, 200, { ...report, text: stopReportWords(report) });
  };
}
