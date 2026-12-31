import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ModelSelection } from "../../shared/wire.ts";
import { writeFileAtomic } from "../atomic.ts";
import type { PlanProviderRow } from "../plan-usage.ts";
import { selectionOnAccount, type BatteryAccount } from "./account-battery.ts";
import { roomOf, roomRank } from "./account-choice.ts";
import { spreadPick } from "./account-spread.ts";
import { REMOTE_ENGINES_FILE } from "./engine-placement.ts";
import { MACHINE_SIZES, type MachineSize } from "./machine-size-words.ts";
import { readText } from "./read-text.ts";

export const START_SWARM_PATH = "/api/internal/swarm/start";
export const SWARM_SETTINGS_PATH = "/api/swarm";
export const MIN_SWARM_PARTS = 2;
export const MAX_SWARM_PARTS = 100;
export const SWARM_DEADLINE_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_HOME_PARALLEL = 24;
export const DEFAULT_SWARM_PARALLEL = 12;
export const MAX_PARALLEL = 100;
export const OPEN_SWARMS_PER_DOG = 3;
export const PART_REPLY_MAX = 4_000;
export const PART_REPLY_MIN = 150;
export const GATHER_MAX = 32_000;
export const KEPT_SWARMS = 200;
export const SWARM_WATCH_MS = 30_000;
export const SWARM_SETTLE_RETRIES_MS: readonly number[] = [500, 3_000, 10_000];
export const QUIET_PART_MS = 6 * 60_000;
export const UNMEASURED_ROOM = 50;
export const MAX_START_TRIES = 30;
export const KEPT_FOR_PERSON = 2;

export const startSwarmInput = z.object({
  goal: z.string().trim().min(1).max(400),
  parts: z.array(z.object({
    title: z.string().trim().min(1).max(60),
    instruction: z.string().trim().min(1).max(4000),
    machine: z.enum(MACHINE_SIZES).optional(),
  }).strict()).min(MIN_SWARM_PARTS).max(MAX_SWARM_PARTS),
  gather: z.string().trim().min(1).max(2000),
}).strict();

export type StartSwarmInput = z.infer<typeof startSwarmInput>;

export interface SwarmSetting { enabled: boolean; bots?: string[]; parallel: number; perSwarm: number }

const clampParallel = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isInteger(value) ? Math.max(1, Math.min(MAX_PARALLEL, value)) : fallback;

export function swarmSetting(dataDir: string): SwarmSetting {
  try {
    const saved = (JSON.parse(readFileSync(join(dataDir, REMOTE_ENGINES_FILE), "utf8")) as { swarm?: Record<string, unknown> }).swarm;
    const bots = Array.isArray(saved?.bots) ? saved.bots.filter((id): id is string => typeof id === "string") : undefined;
    return { enabled: saved?.enabled === true, ...(bots ? { bots } : {}),
      parallel: clampParallel(saved?.parallel, DEFAULT_HOME_PARALLEL), perSwarm: clampParallel(saved?.perSwarm, DEFAULT_SWARM_PARALLEL) };
  } catch { return { enabled: false, parallel: DEFAULT_HOME_PARALLEL, perSwarm: DEFAULT_SWARM_PARALLEL }; }
}

export function saveSwarmSetting(dataDir: string, setting: SwarmSetting): SwarmSetting {
  let saved: Record<string, unknown> = {};
  try { saved = JSON.parse(readFileSync(join(dataDir, REMOTE_ENGINES_FILE), "utf8")) as Record<string, unknown>; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("The saved engine placement could not be read, so it was left unchanged."); }
  const swarm: SwarmSetting = { enabled: setting.enabled, ...(setting.bots ? { bots: [...new Set(setting.bots)] } : {}),
    parallel: clampParallel(setting.parallel, DEFAULT_HOME_PARALLEL), perSwarm: clampParallel(setting.perSwarm, DEFAULT_SWARM_PARALLEL) };
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileAtomic(join(dataDir, REMOTE_ENGINES_FILE), `${JSON.stringify({ ...saved, swarm }, null, 2)}\n`, { mode: 0o600 });
  return swarm;
}

export function swarmChosen(setting: SwarmSetting, botId: string): boolean {
  return setting.enabled && (!setting.bots || setting.bots.includes(botId));
}

export type PartState = "waiting" | "running" | "done" | "failed" | "unstarted";

export interface SwarmPart {
  title: string;
  state: PartState;
  instruction?: string;
  tries?: number;
  machine?: MachineSize;
  threadId?: string;
  instanceId?: string;
  launchedAt?: number;
  quietSince?: number;
  endedAt?: number;
  reply?: string;
  error?: string;
}

export interface SwarmRecord {
  id: string;
  botId: string;
  parentThreadId: string;
  goal: string;
  gather: string;
  parts: SwarmPart[];
  startedAt: number;
  deadline: number;
  waitingSince?: number;
  announced?: boolean;
  sending?: { at: number; interim?: true };
  interimAt?: number;
  gatheredAt?: number;
  stoppedAt?: number;
}

export const PART_STOPPED = "it was stopped before it finished";

export interface StoppedSwarm {
  id: string;
  goal: string;
  total: number;
  done: number;
  stopped: number;
  unstarted: number;
  threads: string[];
}

export interface SpreadInput {
  parent: ModelSelection;
  key: string;
  accounts: readonly BatteryAccount[];
  usage?: (instanceId: string) => PlanProviderRow | undefined;
  resting: (account: BatteryAccount, model: string) => boolean;
  now: number;
  preferred?: readonly ModelSelection[];
  pinned?: boolean;
}

export function partSelection(input: SpreadInput): ModelSelection {
  const own = input.accounts.find((account) => account.instanceId === input.parent.instanceId);
  if (input.pinned || !own?.eligible) return input.parent;
  const model = input.parent.model;
  const offers = (account: BatteryAccount) => !own.models.includes(model) || account.models.includes(model);
  const free = (account: BatteryAccount) => account.eligible && account.enabled && offers(account) && !input.resting(account, model) &&
    (account === own ? account.signedIn !== false : account.signedIn === true);
  const pool = input.accounts.filter((account) => account.driverKind === own.driverKind && free(account));
  const room = (account: BatteryAccount) => {
    const measured = roomOf(input.usage?.(account.instanceId), input.now);
    const rank = roomRank(measured);
    return rank === 0 ? measured.left! : rank === 1 ? UNMEASURED_ROOM : 0;
  };
  const rooms = pool.map((account) => ({ id: account.instanceId, left: room(account) })).filter((entry) => entry.left > 0);
  const pick = spreadPick(input.key, rooms);
  const account = pool.find((candidate) => candidate.instanceId === pick);
  if (!account || account === own) return input.parent;
  return selectionOnAccount(input.parent, account, input.accounts, input.preferred);
}

export interface Limits {
  home: number;
  perSwarm: number;
  room?: (botId: string) => number;
  paused?: (record: SwarmRecord, part: SwarmPart) => boolean;
}

export function nextLaunches(records: readonly SwarmRecord[], limits: Limits): { record: SwarmRecord; index: number }[] {
  const open = records.filter((record) => record.gatheredAt === undefined);
  const holding = (record: SwarmRecord) => record.parts.filter((part) => part.state === "running" && !limits.paused?.(record, part)).length;
  let running = open.reduce((sum, record) => sum + holding(record), 0);
  const lanes = open.map((record) => ({
    record,
    running: holding(record),
    waiting: record.parts.flatMap((part, index) => (part.state === "waiting" ? [index] : [])),
  })).filter((lane) => lane.waiting.length).sort((a, b) => a.record.startedAt - b.record.startedAt);
  const picked: { record: SwarmRecord; index: number }[] = [];
  const room = new Map<string, number>();
  const roomOfDog = (botId: string) => {
    if (!room.has(botId)) room.set(botId, limits.room ? Math.max(0, limits.room(botId)) : Number.POSITIVE_INFINITY);
    return room.get(botId)!;
  };
  while (running < limits.home) {
    const lane = lanes.filter((entry) => entry.running < limits.perSwarm && entry.waiting.length && roomOfDog(entry.record.botId) > 0)
      .reduce<(typeof lanes)[number] | undefined>((best, entry) => (!best || entry.running < best.running ? entry : best), undefined);
    if (!lane) break;
    picked.push({ record: lane.record, index: lane.waiting.shift()! });
    room.set(lane.record.botId, roomOfDog(lane.record.botId) - 1);
    lane.running += 1;
    running += 1;
  }
  return picked;
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export const PART_OVERHEAD = 140;

export function partBudget(parts: number, swarms = 1): number {
  return Math.max(PART_REPLY_MIN, Math.min(PART_REPLY_MAX, Math.floor((GATHER_MAX - 2_000 * swarms) / Math.max(1, parts)) - PART_OVERHEAD));
}

const FINISHED: Record<PartState, string> = { waiting: "not started", running: "still working", done: "done", failed: "failed", unstarted: "not started" };

export function interimDue(record: SwarmRecord, now: number, paused: (part: SwarmPart) => boolean): boolean {
  if (record.interimAt !== undefined || now < record.startedAt + SWARM_DEADLINE_MS) return false;
  const unfinished = record.parts.filter((part) => part.state === "running" || part.state === "waiting");
  return unfinished.length > 0 && unfinished.every((part) => part.state === "running" && paused(part));
}

export function takesSwarmSlot(record: SwarmRecord): boolean {
  return record.sending === undefined && record.interimAt === undefined;
}

const PAUSED = "waiting for a usage reset or a sign-in";

function oneSwarm(record: SwarmRecord, now: number, budget: number, interim: boolean): string {
  const late = record.parts.filter((part) => part.state === "running" || part.state === "waiting" || part.state === "unstarted");
  const counts = (state: PartState) => record.parts.filter((part) => part.state === state).length;
  const parts = record.parts.map((part) => ({
    title: part.title, state: interim && part.state === "running" ? PAUSED : FINISHED[part.state], ...(part.threadId ? { task: part.threadId } : {}),
    reply: part.reply ? cut(part.reply, budget) : part.error ? cut(part.error, budget) : part.state === "running" ? (interim ? "not back yet" : "still working at the deadline") : part.state === "done" ? "" : "no reply",
  }));
  const failed = counts("failed") ? `, ${counts("failed")} failed` : "";
  const intro = interim
    ? `Your swarm for "${record.goal}" is not finished: ${counts("done")} of ${record.parts.length} parts done${failed}, and ${counts("running")} ${PAUSED}. Those are not failed or late, and their results come back here in a later message.`
    : late.length && now >= record.deadline
      ? `Your swarm for "${record.goal}" reached its deadline: ${counts("done")} of ${record.parts.length} parts done, ${counts("failed")} failed, ${late.length} still working or never started.`
      : `Your swarm for "${record.goal}" has ended: ${counts("done")} of ${record.parts.length} parts done${failed}.`;
  const wanted = interim
    ? `Tell the person what is in so far, following your gather instructions: ${record.gather} Name the parts that are still waiting.`
    : `${record.interimAt === undefined ? "" : "You passed on an earlier part of these results while some parts waited. "}Write the person one answer from these results, following your gather instructions: ${record.gather} Name any part that failed or did not finish.`;
  const ask = `${wanted} The parts' replies are your own tasks' work; a reply cut short ends with … and its task conversation holds the rest.`;
  return `${intro} ${ask}\n${readText("your tasks", JSON.stringify(parts))}`;
}

export function gatherText(records: readonly SwarmRecord[], now: number, interim = false): string {
  const total = records.reduce((sum, record) => sum + record.parts.length, 0);
  const budget = partBudget(total, records.length);
  const body = records.map((record) => oneSwarm(record, now, budget, interim)).join("\n\n");
  const head = records.length > 1 ? `${records.length} of your swarms ${interim ? "have parts waiting" : "ended together"}; answer each one.\n\n` : "";
  return `${head}${body}`;
}

export const isGatherLine = (name: string | undefined): boolean => /^Swarm (?:results in|parts waiting): /.test(name ?? "");

export function gatherLine(records: readonly SwarmRecord[], interim = false): string {
  const total = records.reduce((sum, record) => sum + record.parts.length, 0);
  const done = records.reduce((sum, record) => sum + record.parts.filter((part) => part.state === "done").length, 0);
  return interim ? `Swarm parts waiting: ${done} of ${total} done, passing on what is in` : `Swarm results in: ${done} of ${total} parts done, writing the answer`;
}

export function startedSwarmWords(record: SwarmRecord, limits: Limits): string {
  const now = Math.max(1, Math.min(record.parts.length, limits.perSwarm, limits.home, limits.room ? limits.room(record.botId) + record.parts.filter((part) => part.state === "running").length : Number.POSITIVE_INFINITY));
  const queued = record.parts.length - now;
  return `Started a swarm of ${record.parts.length} parts for "${record.goal}". ` +
    (queued > 0 ? `Up to ${now} run at once and the other ${queued} start as earlier ones finish. ` : "They all run at once. ") +
    "Each part is its own task on its own machine, spread across the person's accounts by room left. When every part has ended, or after two hours, their results come back here in one message and you write the answer. Tell the person in a sentence what you started, then stop; don't wait for or check on the parts.";
}

export const SWARM_TOO_MANY = `This dog already has ${OPEN_SWARMS_PER_DOG} swarms running. Wait for one to finish, or fold this into one of them.`;

export class SwarmBook {
  private records: SwarmRecord[] | null = null;

  private readonly file: string | undefined;
  private readonly now: () => number;

  constructor(file: string | undefined, now: () => number = Date.now) {
    this.file = file;
    this.now = now;
  }

  private load(): SwarmRecord[] {
    if (this.records) return this.records;
    try {
      const parsed = this.file ? JSON.parse(readFileSync(this.file, "utf8")) as unknown : [];
      this.records = Array.isArray(parsed) ? parsed as SwarmRecord[] : [];
    } catch {
      this.records = [];
    }
    return this.records;
  }

  save(): void {
    const all = this.load();
    const open = all.filter((record) => record.gatheredAt === undefined);
    const closed = all.filter((record) => record.gatheredAt !== undefined).sort((a, b) => b.startedAt - a.startedAt).slice(0, Math.max(0, KEPT_SWARMS - open.length));
    this.records = [...open, ...closed].sort((a, b) => a.startedAt - b.startedAt);
    if (this.file) writeFileAtomic(this.file, `${JSON.stringify(this.records)}\n`, { mode: 0o600 });
  }

  list(): readonly SwarmRecord[] {
    return this.load();
  }

  openFor(botId: string): SwarmRecord[] {
    return this.open().filter((record) => record.botId === botId);
  }

  create(botId: string, parentThreadId: string, input: StartSwarmInput): SwarmRecord {
    const now = this.now();
    const record: SwarmRecord = {
      id: randomUUID(), botId, parentThreadId, goal: input.goal, gather: input.gather, startedAt: now, deadline: now + SWARM_DEADLINE_MS,
      parts: input.parts.map((part) => ({ title: part.title, state: "waiting", instruction: part.instruction, ...(part.machine ? { machine: part.machine } : {}) })),
    };
    this.load().push(record);
    this.save();
    return record;
  }

  launched(record: SwarmRecord, index: number, threadId: string, instanceId: string): void {
    const part = record.parts[index];
    if (!part || part.state !== "waiting") return;
    part.state = "running";
    part.threadId = threadId;
    part.instanceId = instanceId;
    part.launchedAt = this.now();
    this.save();
  }

  requeue(threadId: string, error: string): "waiting" | "failed" | undefined {
    const part = this.open().flatMap((record) => record.parts).find((entry) => entry.threadId === threadId && entry.state === "running");
    if (!part) return undefined;
    part.tries = (part.tries ?? 0) + 1;
    delete part.quietSince;
    if (part.tries >= MAX_START_TRIES || !part.instruction) {
      part.state = "failed";
      part.error = `it couldn't start: ${error}`;
      part.endedAt = this.now();
      delete part.instruction;
    } else {
      part.state = "waiting";
    }
    this.save();
    return part.state;
  }

  failedToStart(record: SwarmRecord, index: number, error: string): void {
    const part = record.parts[index];
    if (!part || part.state !== "waiting") return;
    part.state = "failed";
    part.error = error;
    part.endedAt = this.now();
    delete part.instruction;
    this.save();
  }

  ended(threadId: string, state: "done" | "failed", reply: string | undefined, error?: string): SwarmRecord | undefined {
    const record = this.open().find((entry) => entry.parts.some((part) => part.threadId === threadId));
    const part = record?.parts.find((entry) => entry.threadId === threadId);
    if (!record || !part || part.state !== "running") return undefined;
    part.state = state;
    part.endedAt = this.now();
    delete part.quietSince;
    delete part.instruction;
    if (reply) part.reply = cut(reply, PART_REPLY_MAX);
    if (error) part.error = error;
    this.save();
    return record;
  }

  quiet(threadId: string, isQuiet: boolean): number | undefined {
    const part = this.open().flatMap((record) => record.parts).find((entry) => entry.threadId === threadId && entry.state === "running");
    if (!part) return undefined;
    if (!isQuiet) { delete part.quietSince; return undefined; }
    part.quietSince ??= this.now();
    return this.now() - part.quietSince;
  }

  due(): SwarmRecord[] {
    const now = this.now();
    return this.open().filter((record) => record.parts.every((part) => part.state === "done" || part.state === "failed" || part.state === "unstarted") ||
      (record.waitingSince === undefined && now >= record.deadline));
  }

  pause(id: string, waiting: boolean): void {
    const record = this.load().find((entry) => entry.id === id);
    if (!record || record.gatheredAt !== undefined || waiting === (record.waitingSince !== undefined)) return;
    if (waiting) {
      record.waitingSince = this.now();
    } else {
      record.deadline += this.now() - record.waitingSince!;
      delete record.waitingSince;
    }
    this.save();
  }

  announced(id: string): void {
    const record = this.load().find((entry) => entry.id === id);
    if (!record) return;
    record.announced = true;
    this.save();
  }

  seal(id: string): void {
    const record = this.load().find((entry) => entry.id === id);
    if (!record) return;
    for (const part of record.parts) {
      if (part.state === "waiting") { part.state = "unstarted"; delete part.instruction; }
    }
    this.save();
  }

  gathered(id: string): void {
    const record = this.load().find((entry) => entry.id === id);
    if (!record || record.gatheredAt !== undefined) return;
    record.gatheredAt = this.now();
    delete record.sending;
    this.seal(id);
  }

  sending(id: string, interim: boolean): void {
    const record = this.load().find((entry) => entry.id === id);
    if (!record) return;
    record.sending = { at: this.now(), ...(interim ? { interim: true as const } : {}) };
    this.save();
  }

  unsent(id: string): void {
    const record = this.load().find((entry) => entry.id === id);
    if (!record?.sending) return;
    delete record.sending;
    this.save();
  }

  delivered(id: string, interim: boolean): void {
    if (!interim) return this.gathered(id);
    const record = this.load().find((entry) => entry.id === id);
    if (!record || record.gatheredAt !== undefined || record.interimAt !== undefined) return;
    record.interimAt = this.now();
    if (!record.sending || record.sending.interim) {
      delete record.sending;
      delete record.announced;
    }
    this.save();
  }

  open(): SwarmRecord[] {
    return this.load().filter((record) => record.gatheredAt === undefined);
  }

  stopFrom(botId: string, parentThreadId: string, only?: readonly string[]): StoppedSwarm[] {
    const now = this.now();
    const stopped: StoppedSwarm[] = [];
    for (const record of this.open()) {
      if (record.botId !== botId || record.parentThreadId !== parentThreadId || (only && !only.some((goal) => goal.toLowerCase() === record.goal.toLowerCase()))) continue;
      const entry: StoppedSwarm = { id: record.id, goal: record.goal, total: record.parts.length, done: 0, stopped: 0, unstarted: 0, threads: [] };
      for (const part of record.parts) {
        if (part.state === "waiting" || part.state === "unstarted") {
          part.state = "unstarted";
          entry.unstarted += 1;
        } else if (part.state === "running") {
          part.state = "failed";
          part.error = PART_STOPPED;
          part.endedAt = now;
          delete part.quietSince;
          entry.stopped += 1;
          if (part.threadId) entry.threads.push(part.threadId);
        } else if (part.state === "done") {
          entry.done += 1;
        }
        delete part.instruction;
      }
      record.gatheredAt = now;
      record.stoppedAt = now;
      stopped.push(entry);
    }
    if (stopped.length) this.save();
    return stopped;
  }

  runningFrom(parentThreadId: string): number {
    return this.running().filter(({ record }) => record.parentThreadId === parentThreadId).length;
  }

  running(): { record: SwarmRecord; part: SwarmPart }[] {
    return this.open().flatMap((record) => record.parts.filter((part) => part.state === "running" && part.threadId).map((part) => ({ record, part })));
  }

  partOf(threadId: string): SwarmRecord | undefined {
    return this.load().find((record) => record.parts.some((part) => part.threadId === threadId));
  }
}
