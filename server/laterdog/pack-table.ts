import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { redactSecretsInText } from "../../shared/redact.ts";
import { writeFileAtomic } from "../atomic.ts";
import { readText } from "./read-text.ts";

export const MAX_TABLE_TASKS = 100;
export const MAX_TABLE_HELPERS = 20;
export const OPEN_TABLES_PER_CHAT = 3;
export const KEPT_CLOSED_TABLES = 20;
export const DEFAULT_LEASE_MINUTES = 15;
export const MAX_LEASE_MINUTES = 120;
export const LEASE_REOPENS = 1;
export const MAX_CHECK_ROUNDS = 3;
export const TABLE_IDLE_MS = 24 * 60 * 60_000;
export const CHECK_STEP_ID = "check";
export const DEFAULT_CHECK = "Check each task's result against its evidence and the goal.";
const TEXT_MAX = 4_000;
const REPORT_MAX = 12_000;
const REPORT_MIN_PER_TASK = 120;
const ROW_GOAL_MAX = 80;

const id = z.string().trim().min(1).max(64);
const report = z.string().trim().min(1).max(TEXT_MAX);

export const tableCreateInput = z.object({
  goal: z.string().trim().min(1).max(400),
  tasks: z.array(z.object({
    title: z.string().trim().min(1).max(80),
    detail: z.string().trim().max(TEXT_MAX).optional(),
  }).strict()).min(1).max(MAX_TABLE_TASKS),
  check: z.string().trim().min(1).max(2_000).optional(),
  helpers: z.array(z.string().trim().min(1).max(200)).max(MAX_TABLE_HELPERS).optional(),
  lease_minutes: z.number().int().min(1).max(MAX_LEASE_MINUTES).optional(),
}).strict();

export const tableClaimInput = z.object({
  table_id: id.optional(),
  task_id: id.optional(),
  claim_id: id.optional(),
}).strict();

export const tableFinishInput = z.object({
  claim_id: id,
  result: report,
  evidence: report,
  passed: z.boolean().optional(),
  reopen: z.array(id).max(MAX_TABLE_TASKS).optional(),
}).strict();

export const tableShowInput = z.object({ table_id: id.optional() }).strict();

export type TableCreate = z.infer<typeof tableCreateInput>;
export type TableClaim = z.infer<typeof tableClaimInput>;
export type TableFinish = z.infer<typeof tableFinishInput>;

export interface Claimant { botId: string; threadId: string; name: string }
export interface Lease extends Claimant { id: string; until: number }
export type StepState = "open" | "held" | "done" | "failed";

export interface TableStep {
  id: string;
  title: string;
  detail?: string;
  state: StepState;
  lapses: number;
  lease?: Lease;
  result?: string;
  evidence?: string;
  by?: string;
}

export interface PackTable {
  id: string;
  botId: string;
  threadId: string;
  goal: string;
  helpers: string[];
  tasks: TableStep[];
  check: TableStep;
  leaseMs: number;
  createdAt: number;
  touchedAt: number;
  closedAt?: number;
  rounds: number;
  sentBack?: string;
  outcome?: "done" | "failed";
  reason?: string;
  row?: { messageId: string; line: string };
}

export type TableAnswer =
  | { ok: true; text: string }
  | { ok: false; status: number; error: string };

export interface CallerStanding {
  openedFrom: string | undefined;
  guest: boolean;
  tableGuest: boolean;
}

export function mayUseTable(table: PackTable, caller: Claimant, standing: CallerStanding): boolean {
  if (caller.threadId === table.threadId) return true;
  if (standing.guest && !standing.tableGuest) return false;
  if (caller.botId === table.botId && standing.openedFrom === table.threadId) return true;
  if (standing.guest || standing.tableGuest) return false;
  return table.helpers.includes(caller.botId);
}

const leads = (table: PackTable, caller: Claimant) => caller.botId === table.botId && caller.threadId === table.threadId;

const STALE = "Refused: that claim no longer holds a task, because its lease ran out or the task was already reported. Nothing was written. Call table_claim again.";
const OTHERS = "Refused: that claim belongs to another conversation. Nothing was written.";

const refuse = (status: number, error: string): TableAnswer => ({ ok: false, status, error });
const say = (text: string): TableAnswer => ({ ok: true, text });
const clean = (text: string) => redactSecretsInText(text);
const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const steps = (table: PackTable) => [...table.tasks, table.check];
const count = (table: PackTable, state: StepState) => table.tasks.filter((task) => task.state === state).length;
const settled = (table: PackTable) => table.tasks.every((task) => task.state === "done" || task.state === "failed");
const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000));

function tally(table: PackTable): string {
  const failed = count(table, "failed");
  return `${count(table, "done")} of ${table.tasks.length} done${failed ? `, ${failed} failed` : ""}`;
}

export function progressLine(table: PackTable): string {
  const head = `Task table, ${cut(clean(table.goal), ROW_GOAL_MAX)}`;
  if (table.outcome === "done") return `${head}: finished, ${tally(table)}. The final check passed.`;
  if (table.outcome === "failed") return `${head}: not finished, ${tally(table)}. ${table.reason ?? ""}`.trimEnd();
  if (settled(table)) return `${head}: ${tally(table)}. ${table.check.state === "held" ? "The final check is running." : "Waiting for the final check."}`;
  const held = count(table, "held");
  return `${head}: ${tally(table)}${held ? `, ${held} being worked on` : ""}.`;
}

function reported(table: PackTable): string {
  const share = Math.max(REPORT_MIN_PER_TASK, Math.floor(REPORT_MAX / table.tasks.length));
  return readText("another dog", table.tasks.map((task) => task.state === "done"
    ? `${task.id} ${task.title}: done by ${task.by}. ${cut(`Result: ${task.result} Evidence: ${task.evidence}`, share)}`
    : `${task.id} ${task.title}: ${task.state}.`).join("\n"));
}

function claimedText(table: PackTable, step: TableStep): string {
  const lease = step.lease!;
  const head = step === table.check ? `You hold the final check on table ${table.id}` : `You hold ${step.id} on table ${table.id}`;
  const lines = [`${head} (${table.goal}).`, `claim_id: ${lease.id}`];
  if (step === table.check) {
    lines.push(`Check: ${step.detail}`, "What was reported:", reported(table),
      "Call table_finish with this claim_id, passed true or false, what you found (result) and what shows it (evidence). With passed false, list in reopen any tasks to be done again.");
  } else {
    lines.push(`Task: ${step.title}`, ...(step.detail ? [step.detail] : []), ...(table.sentBack ? ["The last check sent work back:", readText("another dog", table.sentBack)] : []),
      "When done, call table_finish with this claim_id, the result and the evidence for it.");
  }
  lines.push(`The lease ends in ${minutes(table.leaseMs)} minutes. Call table_claim with this claim_id before then to keep it longer; after it ends your write is refused.`);
  return lines.join("\n");
}

function shownText(table: PackTable, full: boolean): string {
  const head = `${table.id}: ${progressLine(table)}`;
  if (!full) return head;
  const holder = (step: TableStep) => step.state === "held" ? `held by ${step.lease!.name}` : step.state === "done" ? `done by ${step.by}` : step.state;
  return [head, ...steps(table).map((step) => `${step.id} [${holder(step)}] ${step.title}`), "What was reported:", reported(table)].join("\n");
}

function isTable(value: unknown): value is PackTable {
  const table = value as Partial<PackTable> | null;
  return Boolean(table) && typeof table!.id === "string" && typeof table!.botId === "string" && typeof table!.threadId === "string" &&
    typeof table!.goal === "string" && Array.isArray(table!.helpers) && Array.isArray(table!.tasks) && Boolean(table!.check) && typeof table!.leaseMs === "number" &&
    typeof table!.touchedAt === "number";
}

export class PackTableBook {
  private tables: PackTable[] | undefined;
  private readonly file: string | undefined;
  private readonly now: () => number;

  constructor(file: string | undefined, now: () => number = Date.now) {
    this.file = file;
    this.now = now;
  }

  private load(): PackTable[] {
    if (this.tables) return this.tables;
    this.tables = [];
    if (!this.file || !existsSync(this.file)) return this.tables;
    let entries: unknown[] | undefined;
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      if (Array.isArray(parsed)) entries = parsed;
    } catch {}
    this.tables = (entries ?? []).filter(isTable);
    if (!entries || this.tables.length !== entries.length) {
      const aside = `${this.file}.unreadable-${this.now()}`;
      renameSync(this.file, aside);
      console.warn(`[task-table] ${this.file} could not be read in full; it was kept as ${aside}`);
      if (this.tables.length) this.save();
    }
    return this.tables;
  }

  private save(): void {
    const all = this.load();
    const closed = new Set(all.filter((table) => table.outcome).sort((a, b) => (a.closedAt ?? 0) - (b.closedAt ?? 0)).slice(-KEPT_CLOSED_TABLES));
    this.tables = all.filter((table) => !table.outcome || closed.has(table));
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileAtomic(this.file, `${JSON.stringify(this.tables)}\n`, { mode: 0o600 });
  }

  list(): readonly PackTable[] {
    return this.load();
  }

  posted(tableId: string, row: { messageId: string; line: string }): void {
    const table = this.load().find((entry) => entry.id === tableId);
    if (!table) return;
    table.row = row;
    this.save();
  }

  drop(gone: (table: PackTable) => boolean): void {
    const all = this.load();
    const kept = all.filter((table) => !gone(table));
    if (kept.length === all.length) return;
    this.tables = kept;
    this.save();
  }

  lapse(): void {
    let changed = false;
    for (const table of this.load()) {
      if (table.outcome) continue;
      for (const step of steps(table)) {
        if (!step.lease || step.lease.until > this.now()) continue;
        delete step.lease;
        step.lapses += 1;
        step.state = step.lapses > LEASE_REOPENS ? "failed" : "open";
        if (step === table.check && step.state === "failed") this.close(table, "failed", "The final check was never finished.");
        changed = true;
      }
      if (!table.outcome && this.now() - table.touchedAt >= TABLE_IDLE_MS && !steps(table).some((step) => step.lease)) {
        this.close(table, "failed", "No one worked on it for a day.");
        changed = true;
      }
    }
    if (changed) this.save();
  }

  private close(table: PackTable, outcome: "done" | "failed", reason?: string): void {
    table.outcome = outcome;
    table.closedAt = this.now();
    if (reason) table.reason = reason;
    for (const step of steps(table)) delete step.lease;
  }

  create(lead: Claimant, input: TableCreate, helpers: string[], guestLed = false): TableAnswer {
    const tables = this.load();
    const open = tables.filter((table) => !table.outcome && table.botId === lead.botId && table.threadId === lead.threadId);
    if (open.length >= OPEN_TABLES_PER_CHAT) {
      return refuse(409, `This chat already has ${OPEN_TABLES_PER_CHAT} open tables (${open.map((table) => table.id).join(", ")}). Finish one first.`);
    }
    let tableId = `tb-${randomUUID().slice(0, 8)}`;
    while (tables.some((table) => table.id === tableId)) tableId = `tb-${randomUUID().slice(0, 8)}`;
    const table: PackTable = {
      id: tableId,
      botId: lead.botId,
      threadId: lead.threadId,
      goal: clean(input.goal),
      helpers: guestLed ? [] : [...new Set(helpers)].filter((helper) => helper !== lead.botId),
      tasks: input.tasks.map((task, index) => ({
        id: `t${index + 1}`, title: clean(task.title), ...(task.detail ? { detail: clean(task.detail) } : {}), state: "open", lapses: 0,
      })),
      check: { id: CHECK_STEP_ID, title: "Final check", detail: clean(input.check ?? DEFAULT_CHECK), state: "open", lapses: 0 },
      leaseMs: (input.lease_minutes ?? DEFAULT_LEASE_MINUTES) * 60_000,
      createdAt: this.now(),
      touchedAt: this.now(),
      rounds: 0,
    };
    tables.push(table);
    this.save();
    return say(
      `Made table ${table.id} with ${table.tasks.length} tasks (t1${table.tasks.length > 1 ? ` to t${table.tasks.length}` : ""}) and a final check. ` +
      (guestLed
        ? `Other dogs cannot work on a table made in this conversation${helpers.length ? ", so the helpers you named were not added" : ""}. Start your helpers with start_tasks or your own helpers and give them the table id. `
        : `Now start your helpers and give them the table id: coordinate_bots for a dog you listed in helpers, or start_tasks or your own helpers. `) +
      `Each calls table_claim, does the task, then table_finish. The table is finished only after the final check, which you take with table_claim once every task is in.`,
    );
  }

  claim(caller: Claimant, usable: (table: PackTable) => boolean, input: TableClaim): TableAnswer {
    this.lapse();
    if (input.claim_id) return this.renew(caller, usable, input.claim_id);
    const named = this.load().filter((table) => usable(table) && (!input.table_id || table.id === input.table_id));
    const open = named.filter((table) => !table.outcome);
    if (!open.length) {
      if (input.table_id && named[0]) return refuse(409, `That table is closed. ${progressLine(named[0])}`);
      return refuse(404, input.table_id
        ? `There is no table ${input.table_id} that you can work on. Its lead names the dogs that may help when making it.`
        : "There is no open table you can work on.");
    }
    if (input.task_id && open.length > 1) return refuse(400, "Give table_id along with task_id.");
    for (const table of open) {
      let step: TableStep | undefined;
      if (input.task_id) {
        step = steps(table).find((entry) => entry.id === input.task_id);
        if (!step) return refuse(404, `Table ${table.id} has no task ${input.task_id}.`);
        if (step === table.check && !leads(table, caller)) return refuse(403, "The final check is for the conversation that made the table.");
        if (step === table.check && !settled(table)) return refuse(409, "The final check opens once every task is in.");
        if (step.state === "held") return refuse(409, `${step.id} is held by ${step.lease!.name}; a task has one holder at a time. Claim another.`);
        if (step.state !== "open") return refuse(409, `${step.id} is already ${step.state}.`);
      } else {
        step = table.tasks.find((task) => task.state === "open") ?? (settled(table) && table.check.state === "open" && leads(table, caller) ? table.check : undefined);
      }
      if (!step) continue;
      step.state = "held";
      step.lease = { ...caller, id: randomUUID(), until: this.now() + table.leaseMs };
      table.touchedAt = this.now();
      this.save();
      return say(claimedText(table, step));
    }
    return refuse(409, `Nothing to claim now: every open step is held by someone else or waits for the lead. ${open.map((table) => shownText(table, false)).join(" ")}`);
  }

  private held(usable: (table: PackTable) => boolean, claimId: string): { table: PackTable; step: TableStep } | undefined {
    for (const table of this.load()) {
      if (table.outcome || !usable(table)) continue;
      const step = steps(table).find((entry) => entry.lease?.id === claimId);
      if (step) return { table, step };
    }
    return undefined;
  }

  private renew(caller: Claimant, usable: (table: PackTable) => boolean, claimId: string): TableAnswer {
    const found = this.held(usable, claimId);
    if (!found) return refuse(409, STALE);
    const lease = found.step.lease!;
    if (lease.botId !== caller.botId || lease.threadId !== caller.threadId) return refuse(403, OTHERS);
    lease.until = this.now() + found.table.leaseMs;
    found.table.touchedAt = this.now();
    this.save();
    return say(`Kept ${found.step.id} on table ${found.table.id} for another ${minutes(found.table.leaseMs)} minutes.`);
  }

  finish(caller: Claimant, usable: (table: PackTable) => boolean, input: TableFinish): TableAnswer {
    this.lapse();
    const found = this.held(usable, input.claim_id);
    if (!found) return refuse(409, STALE);
    const { table, step } = found;
    const lease = step.lease!;
    if (lease.botId !== caller.botId || lease.threadId !== caller.threadId) return refuse(403, OTHERS);
    const checking = step === table.check;
    const reopen = [...new Set(input.reopen ?? [])];
    if (!checking && (input.passed !== undefined || reopen.length)) return refuse(400, "passed and reopen belong to the final check only.");
    if (checking && input.passed === undefined) return refuse(400, "The final check needs passed: true or false.");
    if (checking && input.passed && reopen.length) return refuse(400, "A check that passed reopens nothing.");
    const unknown = reopen.filter((taskId) => !table.tasks.some((task) => task.id === taskId));
    if (unknown.length) return refuse(400, `There is no task ${unknown.join(", ")} on table ${table.id}.`);
    step.state = "done";
    step.result = clean(input.result);
    step.evidence = clean(input.evidence);
    step.by = caller.name;
    delete step.lease;
    table.touchedAt = this.now();
    const answer = checking ? this.checked(table, input.passed!, reopen) : say(
      `Recorded ${step.id}: ${tally(table)}. ${!settled(table) ? `Call table_claim with table_id ${table.id} for another task.`
        : leads(table, caller) ? "Every task is in; the final check is what is left: call table_claim to take it." : "Every task is in; the lead runs the final check."}`,
    );
    this.save();
    return answer;
  }

  private checked(table: PackTable, passed: boolean, reopen: string[]): TableAnswer {
    if (passed) {
      this.close(table, "done");
      return say(`The final check passed. Table ${table.id} is finished: ${tally(table)}.`);
    }
    table.rounds += 1;
    if (!reopen.length || table.rounds >= MAX_CHECK_ROUNDS) {
      this.close(table, "failed", reopen.length ? `The final check did not pass ${MAX_CHECK_ROUNDS} times.` : "The final check did not pass.");
      return say(`Table ${table.id} is closed as not finished. ${table.reason}`);
    }
    table.sentBack = table.check.result;
    for (const task of table.tasks) {
      if (!reopen.includes(task.id)) continue;
      task.state = "open";
      task.lapses = 0;
      delete task.result;
      delete task.evidence;
      delete task.by;
    }
    table.check = { id: CHECK_STEP_ID, title: table.check.title, detail: table.check.detail, state: "open", lapses: 0 };
    return say(`Sent ${reopen.join(", ")} back to be done again on table ${table.id}. Call table_claim to take one, or ask your helpers to.`);
  }

  show(usable: (table: PackTable) => boolean, tableId?: string): TableAnswer {
    this.lapse();
    const seen = this.load().filter((table) => usable(table) && (!tableId || table.id === tableId));
    if (tableId) return seen[0] ? say(shownText(seen[0], true)) : refuse(404, `There is no table ${tableId} that you can work on.`);
    if (!seen.length) return say("There is no table you can work on.");
    const listed = [...seen.filter((table) => !table.outcome), ...seen.filter((table) => table.outcome).slice(-5)];
    return say(listed.map((table) => shownText(table, false)).join("\n"));
  }
}
