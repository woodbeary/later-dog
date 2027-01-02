import { readFileSync, renameSync } from "node:fs";
import { z } from "zod";
import { redactSecretsInText } from "../../shared/redact.ts";
import { writeFileAtomic } from "../atomic.ts";
import { MAX_RUN_MS, type RunBox, type RunLiveness, type RunOutcome, type RunStop } from "./computer-runs.ts";
import { noteJobFinished, noteJobStarted } from "./job-diagnostics.ts";

const endSchema = z.object({ how: z.enum(["finished", "failed", "asleep", "gone", "stopped", "lost", "overdue"]), exitCode: z.number().int().optional(), stop: z.enum(["gone", "partial", "alive"]).optional(), restarted: z.boolean().optional(), at: z.number() });
const jobSchema = z.object({
  id: z.string(), botId: z.string(), threadId: z.string(), command: z.string(), startedAt: z.number(),
  end: endSchema.optional(),
  quiet: z.boolean().optional(),
  durable: z.boolean().optional(),
  computerId: z.string().optional(),
  errandId: z.string().optional(),
});
export type ComputerJob = z.infer<typeof jobSchema>;
export type ComputerJobEnd = z.infer<typeof endSchema>;
export type EndedComputerJob = ComputerJob & { end: ComputerJobEnd };
export interface ComputerJobFacts { computerJobs?: number; computerSince?: number; computerBackground?: number }
export interface ComputerCommand { id: string; words: string; startedAt: number; background?: true }

export const COMMAND_WORDS_MAX = 60;
const inBackground = (job: { startedAt: number }, now: number): boolean => now - job.startedAt > MAX_RUN_MS;
const LEADING_SETUP = /^\s*(?:(?:cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&|export\s+[^;&]+(?:;|&&)|[A-Za-z_]\w*\+?=(?:"(?:\\.|[^"\\])*"|'[^']*'|\$\([^)]*\)|`[^`]*`|\\.|[^\s"'`\\;&|()$]|\$(?!\())*(?:\s*(?:;|&&)|(?=\s)|$))\s*)+/;

export function commandWords(command: string): string {
  const lines = command.split("\n").map((line) => line.trim()).filter(Boolean);
  const program = lines.map((line) => line.replace(LEADING_SETUP, "").trim()).find(Boolean);
  const words = redactSecretsInText(program ?? lines[0] ?? "").replace(/\s+/g, " ");
  return words.length > COMMAND_WORDS_MAX ? `${words.slice(0, COMMAND_WORDS_MAX - 1).trimEnd()}…` : words;
}

export const JOB_CHECK_MS = 30_000;
export const UNREADABLE_MS = 10 * 60_000;
export type JobComputer = { state: "running"; box: RunBox; unplaced?: true } | { state: "asleep" | "gone" | "unsure" };
export const COMPUTER_UNCHECKED_TEXT = "later.dog could not check which computer this job is on, so nothing was done with it. Try again in a minute.";

export function computerForJob(computer: JobComputer, job: Pick<ComputerJob, "computerId">): JobComputer {
  if (computer.state !== "running" || !computer.unplaced || !job.computerId) return computer;
  return job.computerId === computer.box.computerId ? computer : { state: "unsure" };
}

export interface ComputerJobProbe {
  computer(botId: string): Promise<JobComputer>;
  exit(box: RunBox, job: ComputerJob): Promise<{ exitCode: number; at?: number } | null>;
  liveness(box: RunBox, job: ComputerJob): Promise<RunLiveness>;
  stop(box: RunBox, job: ComputerJob): Promise<RunStop>;
}

type Sighting = "asleep" | "gone" | "dead" | "cut";

const ENDED_ITSELF: ReadonlySet<RunLiveness> = new Set(["dead", "cut"]);

export interface ComputerJobLedger {
  started(job: ComputerJob): void;
  hold(id: string): () => void;
  ended(id: string, end?: ComputerJobEnd): void;
  stoppedSince(threadId: string, since: number): boolean;
}

export function jobEnd(exitCode: number | null, at: number): ComputerJobEnd {
  if (exitCode === null || !Number.isInteger(exitCode)) return { how: "stopped", at };
  return { how: exitCode === 0 ? "finished" : "failed", exitCode, at };
}

export function runEnd(outcome: Pick<RunOutcome, "state" | "exitCode">, at: number): ComputerJobEnd {
  if (outcome.exitCode === null && outcome.state === "failed") return { how: "failed", at };
  return jobEnd(outcome.exitCode, at);
}

export interface ComputerJobsOptions {
  now?: () => number;
  changed?: (threadId: string) => void;
  log?: (line: string) => void;
}

export class ComputerJobs implements ComputerJobLedger {
  readonly #file: string | null;
  readonly #now: () => number;
  readonly #changed: (threadId: string) => void;
  readonly #jobs = new Map<string, ComputerJob>();
  readonly #held = new Map<string, number>();
  readonly #stoppedAt = new Map<string, number>();
  #checking = false;
  readonly #seen = new Map<string, Sighting>();
  readonly #unverifiedLegacy = new Set<string>();
  readonly #unreadableSince = new Map<string, number>();

  constructor(file: string | null, options: ComputerJobsOptions = {}) {
    this.#file = file;
    this.#now = options.now ?? Date.now;
    this.#changed = options.changed ?? (() => {});
    if (!file) return;
    let raw: string;
    try { raw = readFileSync(file, "utf8"); } catch { return; }
    try {
      for (const job of z.array(jobSchema).parse(JSON.parse(raw))) {
        this.#jobs.set(job.id, job);
        if (!job.end && job.durable === undefined) this.#unverifiedLegacy.add(job.id);
      }
    } catch (error) {
      const aside = `${file}.corrupt-${this.#now()}`;
      try { renameSync(file, aside); } catch {}
      (options.log ?? console.warn)(`computer jobs: ${file} was unreadable (${error instanceof Error ? error.message.slice(0, 200) : String(error)}); moved it to ${aside} and started empty`);
    }
  }

  started(job: ComputerJob): void {
    const known = this.#jobs.get(job.id);
    const { errandId: offered, ...facts } = job;
    const errandId = known ? known.errandId : offered;
    this.#jobs.set(job.id, errandId ? { ...facts, errandId } : facts);
    this.#unverifiedLegacy.delete(job.id);
    this.#save();
    if (!known) noteJobStarted(job);
    this.#changed(job.threadId);
  }

  hold(id: string): () => void {
    this.#held.set(id, (this.#held.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.#held.get(id) ?? 1) - 1;
      if (left > 0) { this.#held.set(id, left); return; }
      this.#held.delete(id);
      const job = this.#jobs.get(id);
      if (job && !job.end) this.#changed(job.threadId);
    };
  }

  ended(id: string, end?: ComputerJobEnd): void {
    const job = this.#jobs.get(id);
    if (!job) return;
    this.#jobs.delete(id);
    this.#save();
    if (end && !job.end) noteJobFinished(job, end);
    this.#changed(job.threadId);
  }

  finished(id: string, end: ComputerJobEnd): void {
    const job = this.#jobs.get(id);
    if (!job || job.end) return;
    if (job.quiet) this.#jobs.delete(id);
    else this.#jobs.set(id, { ...job, end });
    this.#save();
    noteJobFinished(job, end);
    this.#changed(job.threadId);
  }

  stoppedSince(threadId: string, since: number): boolean {
    return (this.#stoppedAt.get(threadId) ?? Number.NEGATIVE_INFINITY) >= since;
  }

  quiet(threadId: string, only?: string): ComputerJob[] {
    if (only === undefined) this.#stoppedAt.set(threadId, this.#now());
    const all = [...this.#jobs.values()].filter((job) => job.threadId === threadId && (only === undefined || job.id === only));
    if (!all.length) return [];
    for (const job of all) {
      if (job.end) this.#jobs.delete(job.id);
      else this.#jobs.set(job.id, { ...job, quiet: true });
    }
    this.#save();
    this.#changed(threadId);
    return all.filter((job) => !job.end);
  }

  hasActiveWork(botId?:string): boolean {
    for (const job of this.#jobs.values()) if (!job.end && (!botId || job.botId === botId)) return true;
    return false;
  }

  hasWorkARestartCuts(): boolean {
    for (const job of this.#jobs.values()) if (!job.end && job.durable !== true) return true;
    return false;
  }

  has(id: string): boolean {
    return this.#jobs.has(id);
  }

  live(threadId: string): ComputerJob[] {
    return [...this.#jobs.values()].filter((job) => job.threadId === threadId && !job.end);
  }

  count(threadId: string): number {
    return this.live(threadId).length;
  }

  facts(threadId: string): ComputerJobFacts {
    const live = this.live(threadId);
    if (!live.length) return {};
    const now = this.#now();
    const background = live.filter((job) => inBackground(job, now)).length;
    return { computerJobs: live.length, computerSince: Math.min(...live.map((job) => job.startedAt)), ...(background ? { computerBackground: background } : {}) };
  }

  leftRunning(threadId: string): ComputerCommand[] {
    const now = this.#now();
    return this.live(threadId)
      .filter((job) => !this.#held.has(job.id))
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((job) => ({ id: job.id, words: commandWords(job.command), startedAt: job.startedAt, ...(inBackground(job, now) ? { background: true as const } : {}) }));
  }

  unannounced(): EndedComputerJob[] {
    return [...this.#jobs.values()].filter((job): job is EndedComputerJob => Boolean(job.end));
  }

  announced(ids: readonly string[]): void {
    const threads = new Set<string>();
    for (const id of ids) {
      const job = this.#jobs.get(id);
      if (!job?.end) continue;
      this.#jobs.delete(id);
      threads.add(job.threadId);
    }
    if (!threads.size) return;
    this.#save();
    for (const threadId of threads) this.#changed(threadId);
  }

  async check(probe: ComputerJobProbe): Promise<string[]> {
    if (this.#checking) return [];
    this.#checking = true;
    try { return await this.#check(probe); } finally { this.#checking = false; }
  }

  async #check(probe: ComputerJobProbe): Promise<string[]> {
    const ends = new Map<string, ComputerJobEnd>();
    for (const job of this.#jobs.values()) {
      if (job.end || this.#held.has(job.id)) continue;
      const before = this.#seen.get(job.id);
      this.#seen.delete(job.id);
      let sighting: Sighting | undefined;
      let readable = false;
      try {
        const computer = computerForJob(await probe.computer(job.botId), job);
        if (computer.state === "asleep" || computer.state === "gone") sighting = computer.state;
        if (computer.state === "running" && job.computerId && job.computerId !== computer.box.computerId) sighting = "gone";
        else if (computer.state === "running") {
          const durable = computer.box.durableJobs === true;
          if (computer.box.durableJobs !== undefined && job.durable !== durable) {
            job.durable = durable;
            this.#save();
          }
          if (computer.box.durableJobs !== undefined) this.#unverifiedLegacy.delete(job.id);
          const exit = await probe.exit(computer.box, job);
          if (exit && Number.isInteger(exit.exitCode)) {
            job.computerId ??= computer.box.computerId;
            this.#unreadableSince.delete(job.id);
            ends.set(job.id, jobEnd(exit.exitCode, exit.at !== undefined && Number.isFinite(exit.at) ? Math.min(exit.at, this.#now()) : this.#now()));
            continue;
          }
          const liveness = probe.liveness(computer.box, job);
          if (!durable && this.#now() - job.startedAt >= MAX_RUN_MS && !ENDED_ITSELF.has(await liveness.catch((): RunLiveness => "unsure"))) {
            this.#unreadableSince.delete(job.id);
            const stop = await probe.stop(computer.box, job).catch((): RunStop => "alive");
            ends.set(job.id, { how: "overdue", stop, at: this.#now() });
            continue;
          }
          const state = await liveness;
          if (state === "dead" || state === "cut") sighting = state;
          if ((state === "alive" || state === "exited") && !job.computerId && computer.box.computerId) {
            job.computerId = computer.box.computerId;
            this.#save();
          }
        }
        readable = computer.state !== "unsure";
      } catch {
        sighting = undefined;
      }
      if (readable) this.#unreadableSince.delete(job.id);
      else {
        if (job.durable || this.#unverifiedLegacy.has(job.id)) continue;
        const since = this.#unreadableSince.get(job.id) ?? this.#now();
        this.#unreadableSince.set(job.id, since);
        if (this.#now() - since >= UNREADABLE_MS) ends.set(job.id, { how: "lost", at: this.#now() });
        continue;
      }
      if (!sighting) continue;
      if (before !== sighting) { this.#seen.set(job.id, sighting); continue; }
      ends.set(job.id, sighting === "cut" ? { how: "lost", restarted: true, at: this.#now() } : { how: sighting === "dead" ? "lost" : sighting, at: this.#now() });
    }
    for (const [id, end] of ends) if (!this.#held.has(id)) this.finished(id, end);
    for (const id of this.#unverifiedLegacy) if (!this.#jobs.has(id) || this.#jobs.get(id)?.end) this.#unverifiedLegacy.delete(id);
    for (const id of this.#seen.keys()) if (!this.#jobs.has(id)) this.#seen.delete(id);
    for (const id of this.#unreadableSince.keys()) {
      const job = this.#jobs.get(id);
      if (!job || job.end) this.#unreadableSince.delete(id);
    }
    return [...ends.keys()];
  }

  #save(): void {
    if (!this.#file) return;
    try { writeFileAtomic(this.#file, JSON.stringify([...this.#jobs.values()])); } catch {}
  }
}
