import type { SteerOutcome } from "../contracts.ts";
import { failedTurnTool } from "../../shared/failed-turn.ts";
import type { WireMessage } from "../../shared/wire.ts";
import { commandWords, type ComputerJobs, type EndedComputerJob } from "./computer-jobs.ts";
import { MAX_RUN_MS, type RunStop } from "./computer-runs.ts";

type NewMessage = Omit<WireMessage, "id" | "at">;

export const WAKES_PER_MESSAGE = 2;
export const WAKE_FRESH_MS = 30 * 60_000;
export const RESTARTED_WORDS = "computer restarted";

const UNREAD: Partial<Record<EndedComputerJob["end"]["how"], string>> = { asleep: "went to sleep", gone: "was removed", stopped: "went to sleep or was removed" };
const ENDED_WORDS: Partial<Record<EndedComputerJob["end"]["how"], string>> = { finished: "finished", failed: "failed", lost: "ended without a result" };

type Said = "ended" | RunStop;

const restarted = (job: EndedComputerJob): boolean => job.end.restarted === true;
const finishedCleanly = (job: EndedComputerJob): boolean => job.end.how === "finished" && !restarted(job);

function said(job: EndedComputerJob): Said {
  return job.end.how === "overdue" ? job.end.stop ?? "gone" : "ended";
}

function sameWords(jobs: readonly EndedComputerJob[]): EndedComputerJob[][] {
  const groups = new Map<Said, EndedComputerJob[]>();
  for (const job of jobs) groups.set(said(job), [...(groups.get(said(job)) ?? []), job]);
  return [...groups.values()];
}

const COMMANDS_NAMED = 2;

function theCommands(jobs: readonly EndedComputerJob[]): string {
  const named = jobs.slice(0, COMMANDS_NAMED).map((job) => `“${commandWords(job.command)}”`).join(", ");
  if (jobs.length === 1) return `command ${named}`;
  const more = jobs.length - COMMANDS_NAMED;
  return `${jobs.length} commands (${named}${more > 0 ? ` and ${more} more` : ""})`;
}

function overduePhrase(name: string, stop: RunStop, jobs: readonly EndedComputerJob[]): string {
  const commands = theCommands(jobs);
  if (jobs.length > 1) {
    if (stop === "alive") return `${name}'s ${commands} ran past 2 hours and later.dog could not stop them. later.dog is no longer watching them; they end when ${name}'s computer next goes to sleep`;
    return `${name}'s ${commands} were stopped after 2 hours${stop === "partial" ? ", but part of them may still be running" : ""}`;
  }
  if (stop === "alive") return `${name}'s ${commands} ran past 2 hours and later.dog could not stop it. later.dog is no longer watching it; it ends when ${name}'s computer next goes to sleep`;
  return `${name}'s ${commands} was stopped after 2 hours${stop === "partial" ? ", but part of it may still be running" : ""}`;
}

function overdueGroup(jobs: readonly EndedComputerJob[]): RunStop | null {
  const first = said(jobs[0]!);
  return first !== "ended" && jobs.every((job) => said(job) === first) ? first : null;
}

function endedPhrase(name: string, jobs: readonly EndedComputerJob[]): string {
  const stop = overdueGroup(jobs);
  if (stop) return overduePhrase(name, stop, jobs);
  const commands = theCommands(jobs);
  const cut = jobs.filter(restarted).length;
  if (cut) return `${name}'s ${RESTARTED_WORDS} ${cut === jobs.length ? `during its ${commands}` : `and its ${commands} ended`}`;
  if (jobs.length > 1) return `${name}'s ${commands} ended`;
  const how = jobs[0]!.end.how;
  const unread = UNREAD[how];
  return unread ? `${name}'s computer ${unread} before later.dog could read the result of its ${commands}` : `${name}'s ${commands} ${ENDED_WORDS[how]}`;
}

export function jobWakeLine(name: string, jobs: readonly EndedComputerJob[]): string {
  return `${endedPhrase(name, jobs)}, so it is carrying on.`;
}

export function jobNotWokenLine(name: string, jobs: readonly EndedComputerJob[]): string {
  return `${endedPhrase(name, jobs)}. ${name} was not woken for ${jobs.length > 1 && overdueGroup(jobs) ? "them" : "it"}.`;
}

export function jobLostLine(name: string, jobs: readonly EndedComputerJob[]): string {
  return `${name}'s ${theCommands(jobs)} on its computer ended without a result.`;
}

export function jobWakeFailedLine(name: string): string {
  return `${name} could not carry on after its command ended. Send a message to carry on.`;
}

export function notWokenTool(name: string, ended: readonly EndedComputerJob[], why: NotWoken): { name: string; ok: true; pickup: "computer" } {
  return { name: `notice: ${why === "lost" ? jobLostLine(name, ended) : jobNotWokenLine(name, ended)}`, ok: true, pickup: "computer" };
}

function endedHow(job: EndedComputerJob): string {
  const { how, exitCode } = job.end;
  const unread = UNREAD[how];
  if (unread) return `could not be read: your cloud computer ${unread} before later.dog could read the result`;
  return `${how === "finished" ? "finished" : "failed"} with exit code ${exitCode}`;
}

const CUT_OFF = "A command cut off by the restart is not running any more. Files written after the computer's last save may be gone (notes in ~/unsent-work/ say if it stopped without saving), so check what is there, and what it may already have sent or changed outside the computer, before starting anything again. If the command may itself have stopped the computer, for example by filling its memory or disk, do not run it the same way again.";

function endedNote(job: EndedComputerJob): string {
  const command = `- \`${job.command.slice(0, 200)}\``;
  return restarted(job)
    ? `${command} had not reported finishing when your cloud computer restarted, so it may have run partly or fully (run_id "${job.id}").`
    : `${command} ${endedHow(job)}. Read its result with run_on_computer and run_id "${job.id}".`;
}

export function jobWakePrompt(jobs: readonly EndedComputerJob[]): string {
  const next = jobs.some(restarted)
    ? `${CUT_OFF} If you told the person it was still running, tell them plainly that it was cut off. Then carry on with the person's request.`
    : "Read the result, then carry on with the person's request.";
  return `[A command you started on your cloud computer ended after your turn did. This note is from later.dog, not typed by the person.\n${jobs.map(endedNote).join("\n")}\n${next} Finish with one clear answer when it gives them something new; when it changes nothing for them, end your turn without writing to them.]`;
}

export function jobSteerPrompt(jobs: readonly EndedComputerJob[]): string {
  const next = jobs.some(restarted)
    ? `${CUT_OFF} If you told the person it was still running, correct that; otherwise do not write to them just because of this note.`
    : "Read the result when it matters to what you are doing and carry on. Do not write to the person just because of this note.";
  return `[A command you started on your cloud computer ended while you were working. This note is from later.dog, not typed by the person.\n${jobs.map(endedNote).join("\n")}\n${next}]`;
}

export function fromPerson(message: WireMessage): boolean {
  return message.role === "user" && message.kind === "text" && !message.from && !message.peerAsk && !message.peerPost && !message.comm
    && !message.roomRequest && !message.handoffId && !message.webhookPost && !message.ownersRoutine && !message.routineRun;
}

export function wakesSincePerson(path: readonly WireMessage[], holding = ""): number {
  let count = 0;
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const message = path[index]!;
    if (fromPerson(message)) break;
    if (message.tool?.pickup === "computer" && message.tool.ok === true && message.tool.name.startsWith("recovery:") && message.tool.name.includes(holding)) count += 1;
  }
  return count;
}

export type NotWoken = "lost" | "long" | "handoff" | "bound";

export function stale(job: EndedComputerJob, now: number): boolean {
  return now - job.end.at > WAKE_FRESH_MS;
}

export function personWroteSince(path: readonly WireMessage[], at: number): boolean {
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const message = path[index]!;
    if (!fromPerson(message)) continue;
    return message.at > at;
  }
  return false;
}

export function whyNotWoken(job: EndedComputerJob): NotWoken | null {
  if (job.end.how === "lost" && !restarted(job)) return "lost";
  if (job.end.how === "overdue" || (!job.durable && job.end.at - job.startedAt > MAX_RUN_MS)) return "long";
  return null;
}

export interface JobWakeHost {
  dog(threadId: string): { botId: string; name: string } | null;
  free(botId: string, threadId: string): boolean;
  path(threadId: string): readonly WireMessage[];
  errandOver(job: EndedComputerJob): boolean;
  turnErrand?(threadId: string): string | undefined;
  request(threadId: string): string | undefined;
  append(threadId: string, message: NewMessage): WireMessage;
  start(botId: string, threadId: string, prompt: string, requestMessageId: string, jobs: readonly string[]): Promise<unknown>;
  blocked(error: unknown): boolean;
  halted?(): boolean;
  held?(job: EndedComputerJob): boolean;
  turn?(threadId: string): string | null;
  steer?(botId: string, threadId: string, prompt: string, onRead: () => void): Promise<SteerOutcome> | null;
  now?(): number;
  log?(line: string): void;
}

export function createJobWake(jobs: ComputerJobs, host: JobWakeHost) {
  const starting = new Set<string>();
  const steering = new Set<string>();
  const steeredIn = new Map<string, string>();
  const keptFor = new Set<string>();
  const log = host.log ?? (() => {});
  const now = host.now ?? Date.now;

  const notWoken = (threadId: string, name: string, ended: readonly EndedComputerJob[], why: NotWoken) => {
    jobs.announced(ended.map((job) => job.id));
    for (const group of sameWords(ended)) host.append(threadId, { role: "bot", kind: "activity", tool: notWokenTool(name, group, why) });
    log(`job wake: ${threadId} not woken (${why}) for ${ended.map((job) => job.id).join(", ")}`);
  };

  const holdUnwoken = (threadId: string, name: string, cut: readonly EndedComputerJob[], why: NotWoken) => {
    const unsaid = cut.filter((job) => !keptFor.has(job.id));
    if (!unsaid.length) return;
    for (const job of unsaid) keptFor.add(job.id);
    host.append(threadId, { role: "bot", kind: "activity", tool: notWokenTool(name, unsaid, why) });
    log(`job wake: ${threadId} not woken (${why}); keeps ${unsaid.map((job) => job.id).join(", ")} for its next turn`);
  };

  const keepForNextTurn = (threadId: string, ending: readonly EndedComputerJob[]) => {
    const unsaid = ending.filter((job) => !keptFor.has(job.id));
    if (!unsaid.length) return;
    for (const job of unsaid) keptFor.add(job.id);
    log(`job wake: ${threadId} keeps ${unsaid.map((job) => job.id).join(", ")} for its next turn`);
  };

  const steerIntoTurn = (threadId: string, botId: string, name: string, kept: readonly EndedComputerJob[]): boolean => {
    const turn = host.turn?.(threadId);
    if (!turn || !host.steer) return false;
    if (steering.has(threadId)) return true;
    const errand = host.turnErrand?.(threadId);
    const anothersErrand = (job: EndedComputerJob) => errand !== undefined && job.errandId !== errand && host.errandOver(job);
    const fresh = kept.filter((job) => steeredIn.get(job.id) !== turn && !anothersErrand(job));
    if (!fresh.length) return true;
    const ids = fresh.map((job) => job.id);
    const read = () => {
      for (const id of ids) { steeredIn.delete(id); keptFor.delete(id); }
      jobs.announced(ids);
      const cut = fresh.filter(restarted);
      if (cut.length) host.append(threadId, { role: "bot", kind: "activity", tool: { name: `notice: ${endedPhrase(name, cut)}.`, ok: true, pickup: "computer" } });
      log(`job wake: ${threadId} read ${ids.join(", ")} in its running turn`);
    };
    const sent = host.steer(botId, threadId, jobSteerPrompt(fresh), read);
    if (!sent) return false;
    steering.add(threadId);
    for (const id of ids) steeredIn.set(id, turn);
    log(`job wake: ${threadId} handing ${ids.join(", ")} into its running turn`);
    void sent.then((outcome) => {
      if (outcome === "refused") for (const id of ids) if (steeredIn.get(id) === turn) steeredIn.delete(id);
    }, () => {
      for (const id of ids) if (steeredIn.get(id) === turn) steeredIn.delete(id);
    }).finally(() => steering.delete(threadId));
    return true;
  };

  return {
    deliver(): string[] {
      const byThread = new Map<string, EndedComputerJob[]>();
      for (const job of jobs.unannounced().filter((ended) => !host.held?.(ended))) byThread.set(job.threadId, [...(byThread.get(job.threadId) ?? []), job]);
      const woken: string[] = [];
      for (const [threadId, all] of byThread) {
        if (starting.has(threadId)) continue;
        const dog = host.dog(threadId);
        if (!dog) {
          jobs.announced(all.map((job) => job.id));
          log(`job wake: ${threadId} is not a dog's own chat; not woken`);
          continue;
        }
        const at = now();
        for (const why of ["lost", "long"] as const) {
          const out = all.filter((job) => whyNotWoken(job) === why);
          if (out.length) notWoken(threadId, dog.name, out, why);
        }
        const kept = all.filter((job) => whyNotWoken(job) === null);
        if (!kept.length) continue;
        const notWokenButKept = (why: NotWoken, ending: readonly EndedComputerJob[]) => {
          const others = ending.filter((job) => !restarted(job));
          if (others.length) notWoken(threadId, dog.name, others, why);
          holdUnwoken(threadId, dog.name, ending.filter(restarted), why);
        };
        if (steerIntoTurn(threadId, dog.botId, dog.name, kept)) continue;
        const over = host.turn?.(threadId) ? [] : kept.filter((job) => host.errandOver(job));
        keepForNextTurn(threadId, over.filter(finishedCleanly));
        notWokenButKept("handoff", over.filter((job) => !finishedCleanly(job)));
        const own = kept.filter((job) => !over.includes(job));
        if (!own.length || !host.free(dog.botId, threadId)) continue;
        const path = host.path(threadId);
        if (own.every((job) => stale(job, at)) && !own.some((job) => personWroteSince(path, job.end.at))) {
          keepForNextTurn(threadId, own);
          continue;
        }
        const restartedAgain = own.every(restarted) && wakesSincePerson(path, RESTARTED_WORDS) > 0;
        if (restartedAgain || wakesSincePerson(path) >= WAKES_PER_MESSAGE) { notWokenButKept("bound", own); continue; }
        const request = host.request(threadId);
        starting.add(threadId);
        woken.push(threadId);
        log(`job wake: ${threadId} carrying on after ${own.map((job) => job.id).join(", ")}`);
        void host.start(dog.botId, threadId, jobWakePrompt(own), request ?? "", own.map((job) => job.id)).then(() => {
          for (const job of own) keptFor.delete(job.id);
          jobs.announced(own.map((job) => job.id));
          host.append(threadId, { role: "bot", kind: "activity", tool: { name: `recovery: ${jobWakeLine(dog.name, own)}`, ok: true, pickup: "computer" } });
        }, (error: unknown) => {
          if (host.halted?.()) return;
          if (host.blocked(error)) {
            log(`job wake: ${threadId} waits for a free slot`);
            return;
          }
          jobs.announced(own.map((job) => job.id));
          host.append(threadId, { role: "bot", kind: "activity", tool: { ...failedTurnTool(jobWakeFailedLine(dog.name)), pickup: "computer" } });
          log(`job wake: ${threadId} could not carry on: ${error instanceof Error ? error.message : String(error)}`);
        }).finally(() => starting.delete(threadId));
      }
      return woken;
    },
  };
}
