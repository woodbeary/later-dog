import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import {
  HANDOFF_CEILING_MS, HANDOFF_HARD_CAP_MS, HANDOFF_IDLE_MS, HANDOFF_ENDS, HandoffBudget, endWords, endedForTime,
  type HandoffActivity, type HandoffEnd,
} from "./laterdog/handoff-budget.ts";
import { timedOutAgain, type HandoffRunResult } from "./laterdog/long-work.ts";
import type { CutHelper } from "./laterdog/native-run-store.ts";
import { startedForTheRequest } from "./laterdog/request-helpers.ts";
import type { WireMessage } from "../shared/wire.ts";
import { turnResultsSchema } from "./laterdog/turn-results.ts";
import { TURNLESS_MS, settledByHome } from "./laterdog/turnless-requests.ts";
import { digestBatch } from "./laterdog/inbox-digest.ts";
import { RESULT_MAX_WAIT_MS, RESULT_QUIET_MS, allResultsIn, giveResults, givenBeforeUpdate, partResultsDue, takeBackResults } from "./laterdog/handoff-results.ts";
import { unansweredFailure } from "./laterdog/joined-requests.ts";

const nodeSchema = z.object({
  id: z.string(), rootId: z.string(), parentId: z.string().optional(),
  groupId: z.string().optional(), threadId: z.string(), botId: z.string(),
  key: z.string(), text: z.string(), createdAt: z.number(),
  requestBatchKey: z.string().optional(),
  status: z.enum(["source", "queued", "running", "waiting", "resume", "needs-you", "completed", "failed", "cancelled"]),
  result: z.string().default(""), reported: z.boolean().default(false),
  reportedAt: z.number().optional(), givenAt: z.number().optional(),
  executions: z.number().int().nonnegative().default(0), startedAt: z.number().optional(),
  lastProgressAt: z.number().optional(),
  approvalGranted: z.boolean().default(false),
  requestedBy: z.string().optional(),
  lender: z.string().optional(),
  macLender: z.string().nullable().optional(),
  routineRunId: z.string().optional(),
  kind: z.enum(["work", "assignment"]).default("work"),
  endedBy: z.enum(HANDOFF_ENDS).optional(),
  teamLimit: z.boolean().optional(),
  continueOffered: z.boolean().optional(),
  continuedAs: z.string().optional(),
  firstCreatedAt: z.number().optional(),
  retried: z.boolean().optional(),
  settledRow: z.boolean().optional(),
  restarted: z.boolean().optional(),
  cutMidTurn: z.boolean().optional(),
  cutAt: z.number().optional(),
  cutByStop: z.boolean().optional(),
  cutHelpers: z.array(z.string()).optional(),
  orderAt: z.number().optional(),
  urgent: z.boolean().optional(),
  reply: z.enum(["none", "result"]).optional(),
  replacedBy: z.string().optional(),
  foldedInto: z.string().optional(),
  results: turnResultsSchema.optional(),
  letGo: z.boolean().optional(),
  joined: z.boolean().optional(),
  unanswered: z.boolean().optional(),
  prepaid: z.boolean().optional(),
  ownTurn: z.boolean().optional(),
});
export type RoomHandoff = z.infer<typeof nodeSchema>;
export type RoomAddress = Pick<RoomHandoff, "groupId" | "threadId" | "botId">;
export const ROOM_HANDOFF_LIMITS = { depth: 4, requests: 24, executions: 48, idleMs: HANDOFF_IDLE_MS, minRunwayMs: 10 * 60_000, hardCapMs: HANDOFF_HARD_CAP_MS, ceilingMs: HANDOFF_CEILING_MS,
  resultQuietMs: RESULT_QUIET_MS, resultMaxWaitMs: RESULT_MAX_WAIT_MS, turnlessMs: TURNLESS_MS };
const terminal = (n: RoomHandoff) => ["completed", "failed", "cancelled"].includes(n.status);
export const awaitsReply = (n: RoomHandoff) => n.reply !== "none";
export const servedInItsOwnTurn = (n: RoomHandoff) => Boolean(n.parentId) && !n.groupId && n.status === "running" && !n.joined && !n.foldedInto;
export const queueOrder = (n: RoomHandoff) => n.orderAt ?? n.createdAt;
export const QUEUE_STATUSES: readonly RoomHandoff["status"][] = ["running", "resume", "queued", "needs-you"];
const addressOf = (n: RoomHandoff): RoomAddress => ({ groupId: n.groupId, threadId: n.threadId, botId: n.botId });
const CONTINUE_NOTE = "\n\n[Continuing: your earlier attempt at this stopped because time ran out. Check what is already done, then carry on from where it stopped.]";

interface RunTurn {
  resumed: boolean;
  childCount: number;
  startedAt: number;
}

export interface RoomHandoffHooks {
  validate(node: RoomHandoff, parent?: RoomHandoff): string | undefined;
  busy(node: RoomHandoff): boolean;
  run(node: RoomHandoff, resumed: boolean, signal: AbortSignal): Promise<HandoffRunResult>;
  report(child: RoomHandoff, parent: RoomHandoff): void;
  changed(groupIds: ReadonlySet<string>, directThreadIds: ReadonlySet<string>): void;
  needsYou?(node: RoomHandoff): boolean;
  activity?(node: RoomHandoff): HandoffActivity | undefined;
  closed?(root: RoomHandoff, end: HandoffEnd): void;
  longWork?(node: RoomHandoff): boolean;
  continued?(old: RoomHandoff, root: RoomHandoff, end: HandoffEnd): void;
  turnRunning?(node: RoomHandoff): boolean;
  onAccountWait?(node: RoomHandoff): boolean;
  released?(node: RoomHandoff): void;
  lastWords?(node: RoomHandoff): string | undefined;
  stopping?(): boolean;
  resumable?(node: RoomHandoff): boolean;
  helpersLost?(node: RoomHandoff, labels: readonly string[]): void;
}

function storedEnd(n: RoomHandoff): RoomHandoff {
  return n.endedBy === "team-limit" ? { ...n, endedBy: "limit", teamLimit: true } : n;
}

function readEnd(n: RoomHandoff): RoomHandoff {
  if (n.teamLimit && n.endedBy === "limit") n.endedBy = "team-limit";
  delete n.teamLimit;
  return n;
}

export class RoomHandoffs {
  readonly nodes = new Map<string, RoomHandoff>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly runs = new Map<string, RunTurn>();
  private readonly turnlessSince = new Map<string, number>();
  private loadError?: string;
  private readonly file: string;
  private readonly hooks: RoomHandoffHooks;
  private readonly now: () => number;
  private readonly limits: typeof ROOM_HANDOFF_LIMITS;
  private readonly budget: HandoffBudget;
  private readonly longCache = new Map<string, { at: number; long: boolean }>();
  private restartPending = false;
  private readonly cutErrands = new Map<string, { id: string; startedAt: number }>();
  private readonly cutAndLost = new Set<string>();

  constructor(file: string, hooks: RoomHandoffHooks, now: () => number = Date.now,
    limits: Partial<typeof ROOM_HANDOFF_LIMITS> = {}) {
    this.file = file; this.hooks = hooks; this.now = now;
    this.limits = { ...ROOM_HANDOFF_LIMITS, ...limits };
    this.budget = new HandoffBudget(this.limits, now);
    try {
      const saved = z.array(nodeSchema).max(10_000).parse(JSON.parse(readFileSync(file, "utf8")));
      const ids = new Map(saved.map(n => [n.id, n]));
      if (ids.size !== saved.length || saved.some(n => !ids.has(n.rootId) || ids.get(n.rootId)?.parentId ||
        (n.parentId && (!ids.has(n.parentId) || ids.get(n.parentId)?.rootId !== n.rootId)))) throw new Error("Invalid room handoff tree");
      for (const n of saved) this.nodes.set(n.id, readEnd(n));
      for (const n of saved) if (servedInItsOwnTurn(n) && n.startedAt !== undefined) this.cutErrands.set(n.threadId, { id: n.id, startedAt: n.startedAt });
      givenBeforeUpdate(this.nodes);
      if (hooks.longWork) this.restartPending = saved.some(n => !terminal(n));
      else {
        for (const n of saved) if (!terminal(n) && !saved.some(child => child.rootId === n.rootId && child.status === "needs-you")) this.lostToRestart(n);
        this.save();
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.loadError = "Room handoff storage is unreadable; repair it before sending new work.";
    }
  }

  claimSettledRow(n: RoomHandoff): readonly RoomHandoff[] | undefined {
    const all = allResultsIn(this.awaited(n.id));
    if (!all || n.settledRow) return undefined;
    n.settledRow = true;
    this.save();
    return all;
  }
  private save() { writeFileAtomic(this.file, JSON.stringify([...this.nodes.values()].map(storedEnd)), { mode: 0o600 }); }
  private publish(...nodes: RoomHandoff[]) {
    this.save();
    const senders = nodes.flatMap(node => {
      const parent = node.parentId ? this.nodes.get(node.parentId) : undefined;
      return parent && !parent.groupId ? [parent.threadId] : [];
    });
    this.hooks.changed(new Set(nodes.flatMap(node => node.groupId ? [node.groupId] : [])),
      new Set([...nodes.filter(node => !node.groupId).map(node => node.threadId), ...senders]));
    this.tellLostHelpers();
  }
  private tellLostHelpers(): void {
    for (const n of this.nodes.values()) {
      const labels = n.cutHelpers;
      if (!labels || !terminal(n)) continue;
      delete n.cutHelpers;
      this.save();
      if (!this.runs.has(n.id)) this.hooks.helpersLost?.(n, labels);
    }
  }
  delivery(id: string): "waiting" | "started" | "lost" | "ended" | null {
    const n = this.nodes.get(id);
    if (!n) return null;
    if (n.startedAt !== undefined) return "started";
    if (!terminal(n)) return "waiting";
    return n.endedBy === "restart" ? "lost" : "ended";
  }
  children(id: string) { return [...this.nodes.values()].filter(n => n.parentId === id); }
  folded(id: string) { return [...this.nodes.values()].filter(n => n.foldedInto === id && n.status === "running").sort((a, b) => queueOrder(a) - queueOrder(b)); }
  private riding(n: RoomHandoff): boolean {
    if (!n.foldedInto || n.status !== "running") return false;
    const lead = this.nodes.get(n.foldedInto);
    return Boolean(lead && !terminal(lead));
  }
  private parentHolds(n: RoomHandoff): boolean {
    const parent = n.parentId ? this.nodes.get(n.parentId) : undefined;
    return Boolean(parent && (parent.status === "source" || parent.status === "running") && parent.threadId === n.threadId);
  }
  private settleFolded(): void {
    for (const n of Array.from(this.nodes.values())) {
      if (!n.foldedInto || n.status !== "running") continue;
      const lead = this.nodes.get(n.foldedInto);
      if (lead && !terminal(lead)) continue;
      n.status = lead?.status === "completed" ? "completed" : lead ? lead.status : "failed";
      n.result = lead ? lead.result : "The digest this message was read in is gone.";
      if (lead?.results) n.results = lead.results;
      if (lead?.endedBy) n.endedBy = lead.endedBy;
      this.stampProgress(this.root(n));
      this.publish(n);
    }
  }
  awaited(id: string) { return this.children(id).filter(awaitsReply); }
  root(n: RoomHandoff) { return this.nodes.get(n.rootId)!; }
  runningRequester(threadId: string): string | undefined {
    const running = [...this.nodes.values()].find(n => n.parentId && n.threadId === threadId && n.status === "running");
    return running ? this.nodes.get(running.rootId)?.requestedBy : undefined;
  }
  path(n: RoomHandoff): RoomHandoff[] {
    const path: RoomHandoff[] = [];
    for (let cur: RoomHandoff | undefined = n; cur; cur = cur.parentId ? this.nodes.get(cur.parentId) : undefined) {
      if (path.some(p => p.id === cur!.id)) throw new Error("Invalid handoff ancestry");
      path.unshift(cur);
    }
    return path;
  }

  setLimits(limits: Partial<typeof ROOM_HANDOFF_LIMITS>): void {
    Object.assign(this.limits, limits);
  }

  private lostToRestart(n: RoomHandoff): void {
    const reported = n.parentId !== undefined || this.children(n.id).some(child => !child.reported);
    if (reported && n.groupId && (n.status === "source" || (n.status === "running" && !n.joined))) this.cutAndLost.add(JSON.stringify([n.groupId, n.threadId, n.botId]));
    n.status = "failed"; n.result = endWords("restart", this.limits); n.endedBy = "restart";
  }
  private longTree(rootId: string): boolean {
    if (!this.hooks.longWork) return false;
    const cached = this.longCache.get(rootId);
    if (cached && this.now() - cached.at < 30_000) return cached.long;
    const tree = [...this.nodes.values()].filter(n => n.rootId === rootId);
    let long = false;
    try { long = tree.length > 0 && tree.every(n => this.hooks.longWork!(n)); } catch { long = false; }
    this.longCache.set(rootId, { at: this.now(), long });
    return long;
  }
  markPlannedStop(): void {
    if (this.loadError || this.restartPending) return;
    const open = [...this.nodes.values()].filter(n => !terminal(n));
    if (!open.length) return;
    for (const n of open) n.cutByStop = true;
    this.save();
  }
  private resumable(n: RoomHandoff): boolean {
    try { return this.hooks.resumable?.(n) === true; } catch { return false; }
  }
  private settleRestart(): void {
    if (!this.restartPending) return;
    this.restartPending = false;
    const roots = [...new Set([...this.nodes.values()].filter(n => !terminal(n)).map(n => n.rootId))];
    const plans = roots.map(rootId => ({ rootId, long: this.longTree(rootId) }));
    const stoppedAt = this.now();
    for (const { rootId, long } of plans) {
      const root = this.nodes.get(rootId);
      const open = [...this.nodes.values()].filter(n => n.rootId === rootId && !terminal(n));
      const planned = open.some(n => n.cutByStop) && open.every(n => this.resumable(n));
      for (const n of open) delete n.cutByStop;
      if (!root) continue;
      if (((long || planned) && !root.routineRunId) || open.some(n => n.status === "needs-you")) {
        for (const n of open) {
          if (n.status === "needs-you") continue;
          if (n.status === "source" || (n.status === "running" && !n.joined)) n.cutAt = stoppedAt;
          if (n.status === "source") { n.status = "waiting"; n.cutMidTurn = true; continue; }
          if (n.status !== "running") continue;
          n.restarted = n.restarted === undefined;
          const children = this.awaited(n.id);
          const takenBack = n.startedAt !== undefined && takeBackResults(children, n.startedAt);
          if (children.some(c => !terminal(c))) n.status = takenBack ? "resume" : "waiting";
          else if (children.length) n.status = "resume";
          else n.status = "queued";
        }
        this.stampProgress(root);
        continue;
      }
      for (const n of open) this.lostToRestart(n);
    }
    this.save();
    this.tellLostHelpers();
  }
  private runsLimit(): string {
    return `${this.limits.executions} teammate ${this.limits.executions === 1 ? "run" : "runs"}`;
  }
  private limitWords(): string {
    return `Not started: the team reached its limit of ${this.runsLimit()} for one task. Finish with the results you have and tell the person plainly that the team reached its limit.`;
  }
  private limitRefusal(why: string): string {
    return `This team task ${why}, so no new teammate work can start. Finish with the results you have and tell the person plainly that the team reached its limit.`;
  }
  private stampProgress(root: RoomHandoff): void {
    root.lastProgressAt = Math.max(root.lastProgressAt ?? root.createdAt, this.now());
  }
  private stillAwaiting(n: RoomHandoff): boolean {
    return this.awaited(n.id).some(c => !terminal(c) || c.givenAt === undefined);
  }
  private takeBackFailed(n: RoomHandoff, resumed: boolean, ok: boolean, startedAt: number): void {
    if (resumed && !ok) takeBackResults(this.awaited(n.id), startedAt);
  }
  private retryLastWake(n: RoomHandoff, resumed: boolean, startedAt: number): boolean {
    if (!resumed || n.retried) return false;
    n.retried = true;
    n.status = "resume";
    takeBackResults(this.awaited(n.id), startedAt);
    return true;
  }
  private owesOnlySynthesis(n: RoomHandoff): boolean {
    const children = this.awaited(n.id);
    return children.length > 0 && children.every(c => terminal(c)) &&
      (n.status === "running" || (n.status === "resume" && !this.hooks.busy(n)));
  }
  private progressOf(n: RoomHandoff): number | undefined {
    if (n.status === "source" || n.status === "queued" || n.status === "resume") return this.now();
    if (n.status !== "running") return undefined;
    return this.budget.runningProgressAt(this.hooks.activity?.(n), n.startedAt ?? n.createdAt);
  }
  private observeProgress(): void {
    for (const n of this.nodes.values()) {
      if (terminal(n)) continue;
      const at = this.progressOf(n);
      if (at !== undefined) this.budget.note(n.rootId, at);
    }
  }
  private idleRoots(): Set<string> {
    const idle = new Set<string>();
    for (const n of this.nodes.values()) {
      if (terminal(n) || idle.has(n.rootId)) continue;
      if (n.status === "needs-you" || [...this.nodes.values()].some(child => child.rootId === n.rootId && child.status === "needs-you")) continue;
      const root = this.nodes.get(n.rootId);
      if (root && this.budget.idle(root)) idle.add(root.id);
    }
    return idle;
  }
  private timeEnd(n: RoomHandoff, idle: ReadonlySet<string>): "idle" | "capped" | undefined {
    const root = this.root(n);
    if ([...this.nodes.values()].some(child => child.rootId === n.rootId && child.status === "needs-you")) return undefined;
    if (!this.longTree(root.id) && this.budget.pastHardCap(root)) {
      if (!this.owesOnlySynthesis(n)) return "capped";
      if (n.status === "running" && this.now() > (n.startedAt ?? n.createdAt) + this.limits.minRunwayMs) return "capped";
      return undefined;
    }
    return idle.has(root.id) ? "idle" : undefined;
  }
  private timeText(n: RoomHandoff, end: "idle" | "capped" | "ceiling"): string {
    const first = endWords(end, this.limits);
    const settled = [...this.nodes.values()]
      .filter(x => x.rootId === n.rootId && x.parentId && terminal(x) && x.status !== "cancelled")
      .map(x => `${x.key} [${x.status}] ${x.result.slice(-512)}`);
    if (!settled.length) return first;
    const lines: string[] = [];
    let used = 0;
    for (const line of settled) {
      if (used + line.length + 1 > 4096) break;
      lines.push(line); used += line.length + 1;
    }
    const elided = settled.length - lines.length;
    return `${first}\n${lines.join("\n")}${elided ? `\n(+${elided} elided)` : ""}`;
  }

  enqueue(source: RoomAddress, generation: string, parentId: string | undefined,
    target: RoomAddress, key: string, text: string, approvalGranted = false,
    rework = false, sourceText = "", requestBatchKey?: string, requestedBy?: string, routineRunId?: string,
    lender?: string, urgent = false, reply: "none" | "result" = "result", macLender?: string | null): { node: RoomHandoff; duplicate: boolean } {
    if (this.loadError) throw new Error(this.loadError);
    this.settleRestart();
    let parent = parentId ? this.nodes.get(parentId) : this.nodes.get(generation);
    if (parentId && (!parent || parent.status !== "running")) throw new Error("The originating room task is no longer running");
    if (parent && (parent.groupId !== source.groupId || parent.threadId !== source.threadId || parent.botId !== source.botId)) {
      throw new Error("The handoff belongs to a different room speaker");
    }
    const fresh = !parent;
    parent ??= { ...source, id: generation, rootId: generation, key: "root", text: sourceText.slice(0, 12_000), createdAt: this.now(), status: "source", result: "", reported: true, executions: 0, approvalGranted: false, kind: "work",
      ...(requestedBy ? { requestedBy } : {}), ...(lender ? { lender } : {}), ...(macLender !== undefined ? { macLender } : {}) };
    const kind = target.groupId && target.groupId === source.groupId ? "assignment" : "work";
    const path = this.path(parent);
    if (reply === "result" && path.some(n => n.botId === target.botId && (!n.groupId || !target.groupId || n.groupId === target.groupId))) {
      throw new Error("Cannot assign work back to an ancestor; results return automatically. To tell it something, send with reply \"none\".");
    }
    const existing = this.children(parent.id).findLast(n => n.botId === target.botId && n.groupId === target.groupId && n.text === text);
    if (existing && !(rework && terminal(existing))) return { node: existing, duplicate: true };
    if (!rework && this.children(parent.id).some(n => n.kind === kind &&
      n.groupId === target.groupId && n.botId === target.botId && n.status === "completed")) {
      throw new Error("This agent already completed your assignment. Do not send acknowledgements or approvals as new work. Finish with your decision; results return automatically. Only use rework=true for concrete additional work.");
    }
    if (kind === "work" && target.groupId && path.some(n => n.groupId === target.groupId)) throw new Error("A room request cannot return to an ancestor room; results are returned automatically");
    if (kind === "work" && path.filter(n => n.kind === "work").length > this.limits.depth) throw new Error("Room handoff depth limit reached");
    const root = fresh ? parent : this.root(parent);
    const count = [...this.nodes.values()].filter(n => n.rootId === parent!.rootId && n.parentId).length;
    if (count >= this.limits.requests) throw new Error(this.limitRefusal(`already sent ${this.limits.requests} requests, the most one task may`));
    if (root.executions >= this.limits.executions) throw new Error(this.limitRefusal(`reached its limit of ${this.runsLimit()}`));
    if (!(!fresh && this.longTree(root.id)) && !this.budget.hasRunway(root)) throw new Error(this.budget.refusal(root));
    if (this.nodes.size >= 1000) {
      const open = new Set([...this.nodes.values()].filter(n => !terminal(n)).map(n => n.rootId));
      const oldRoots = [...this.nodes.values()].filter(n => !n.parentId && terminal(n) && !open.has(n.id)).sort((a, b) => a.createdAt - b.createdAt);
      for (const old of oldRoots) {
        if (this.nodes.size < 800) break;
        for (const n of this.nodes.values()) if (n.rootId === old.id) this.nodes.delete(n.id);
        this.budget.forget(old.id);
        this.longCache.delete(old.id);
      }
      if (this.nodes.size >= 1000) throw new Error("Too many active room requests");
    }
    const node: RoomHandoff = { ...target, id: randomUUID(), rootId: parent.rootId, parentId: parent.id,
      key, text, createdAt: this.now(), status: "queued", result: "", reported: false, executions: 0, approvalGranted,
      kind, ...(target.groupId && requestBatchKey ? { requestBatchKey } : {}), ...(lender ? { lender } : {}), ...(reply === "none" ? { reply } : {}), ...(macLender !== undefined ? { macLender } : {}) };
    if (urgent) {
      node.urgent = true;
      const ahead = this.waitingFor(target.botId, target.threadId).filter(n => this.senderOf(n) === source.botId);
      if (ahead.length) node.orderAt = Math.min(...ahead.map(queueOrder)) - 1;
    }
    const problem = this.hooks.validate(node, parent);
    if (problem) throw new Error(problem);
    if (routineRunId) root.routineRunId ??= routineRunId;
    if (!parentId && !lender) delete root.lender;
    if (!parentId && macLender === null) root.macLender = null;
    if (fresh) this.nodes.set(parent.id, parent);
    this.nodes.set(node.id, node);
    if (awaitsReply(node)) delete parent.settledRow;
    this.longCache.delete(root.id);
    const previousProgress = root.lastProgressAt;
    this.stampProgress(root);
    try { this.publish(node, parent); } catch (e) {
      this.nodes.delete(node.id); if (fresh) this.nodes.delete(parent.id); else root.lastProgressAt = previousProgress;
      throw e;
    }
    return { node, duplicate: false };
  }

  senderOf(n: RoomHandoff): string | undefined {
    return n.parentId ? this.nodes.get(n.parentId)?.botId : undefined;
  }

  waitingFor(botId: string, threadId?: string): RoomHandoff[] {
    return [...this.nodes.values()].filter(n => n.parentId && n.botId === botId && (!threadId || n.threadId === threadId) && n.status === "queued")
      .sort((a, b) => queueOrder(a) - queueOrder(b));
  }

  inbox(botId: string, threadId: string): RoomHandoff[] {
    return [...this.nodes.values()].filter(n => n.parentId && n.botId === botId && n.threadId === threadId &&
      (n.status === "queued" || this.joinedRunning(n)));
  }

  queueOf(botId: string): RoomHandoff[] {
    return [...this.nodes.values()].filter(n => n.parentId && n.botId === botId && QUEUE_STATUSES.includes(n.status))
      .sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || queueOrder(a) - queueOrder(b));
  }

  cancelQueued(id: string, reason: string): RoomHandoff | string {
    const node = this.nodes.get(id);
    if (!node || !node.parentId) return "No request with that id.";
    if (this.turnless(node)) { this.endLeftRunning(node, reason, "person"); return node; }
    if (node.status !== "queued" && !this.joinedRunning(node)) return node.status === "running" || node.status === "resume"
      ? "That request is already running; stop the dog's turn instead."
      : `That request already ended (${node.status}).`;
    this.cancelTree(node, reason, "cancelled", "person");
    return node;
  }

  joinedRunning(node: RoomHandoff): boolean {
    return node.status === "running" && node.joined === true;
  }

  replaceQueued(id: string, text: string): RoomHandoff | string {
    const old = this.nodes.get(id);
    if (!old || !old.parentId) return "No request with that id.";
    if (this.joinedRunning(old)) return "The dog already got that request inside a turn it was running for other work; cancel it and send the new request.";
    if (old.status !== "queued") return old.status === "running" || old.status === "resume"
      ? "That request is already running; stop the dog's turn, then send the new request."
      : `That request already ended (${old.status}).`;
    const parent = this.nodes.get(old.parentId);
    const node: RoomHandoff = { ...old, id: randomUUID(), text, createdAt: this.now(), orderAt: queueOrder(old), status: "queued",
      result: "", reported: false, executions: 0 };
    delete node.startedAt; delete node.lastProgressAt; delete node.replacedBy; delete node.retried; delete node.restarted; delete node.cutMidTurn; delete node.cutAt; delete node.cutByStop;
    delete node.unanswered; delete node.prepaid; delete node.ownTurn; delete node.cutHelpers;
    const problem = this.hooks.validate(node, parent);
    if (problem) return problem;
    this.nodes.set(node.id, node);
    if (parent && awaitsReply(node)) delete parent.settledRow;
    old.status = "cancelled"; old.result = "Replaced by a newer request."; old.endedBy = "person"; old.reported = true; old.replacedBy = node.id;
    this.publish(old, node);
    return node;
  }

  requestBatch(node: RoomHandoff): RoomHandoff[] {
    return node.groupId && node.requestBatchKey && node.parentId
      ? this.children(node.parentId).filter(n => n.requestBatchKey === node.requestBatchKey &&
        n.groupId === node.groupId && n.threadId === node.threadId && n.text === node.text)
      : [node];
  }

  sharedRequest(node: RoomHandoff): { id: string; botIds: string[] } {
    const batch = this.requestBatch(node);
    return { id: batch[0]?.id ?? node.id, botIds: batch.map(n => n.botId) };
  }

  sourceSettled(generation: string, ok: boolean) {
    const node = this.nodes.get(generation);
    if (!node || node.status !== "source" || (!ok && this.hooks.stopping?.())) return;
    if (!ok) node.result = "The originating turn ended before its teammates returned.";
    node.status = this.awaited(node.id).length ? "waiting" : "completed";
    this.publish(node);
  }

  cancelTree(node: RoomHandoff, reason: string, status: "failed" | "cancelled" = "cancelled", by: HandoffEnd = "problem") {
    for (const child of this.children(node.id)) if (!terminal(child)) this.cancelTree(child, reason, status, by);
    if (!terminal(node)) {
      node.status = status; node.result = reason; node.endedBy = by;
      this.controllers.get(node.id)?.abort(by);
      this.stampProgress(this.root(node));
    }
    this.publish(node);
  }
  cancelRoom(groupId: string, threadId?: string, by: HandoffEnd = "person") {
    for (const n of this.nodes.values()) {
      if (n.groupId === groupId && (!threadId || n.threadId === threadId) && !terminal(n)) this.cancelTree(n, endWords(by, this.limits), "cancelled", by);
    }
  }
  cancelDirect(threadId: string, by: HandoffEnd = "person") {
    for (const n of this.nodes.values()) {
      if (!n.groupId && n.threadId === threadId && !terminal(n)) this.cancelTree(n, endWords(by, this.limits), "cancelled", by);
    }
  }
  activeDirect(threadId: string) {
    return [...this.nodes.values()].some(n => !n.groupId && n.threadId === threadId && !terminal(n));
  }
  private rerunsCutTurn(n: RoomHandoff, since: number): boolean {
    return n.cutAt !== undefined && n.cutAt >= since && !terminal(n) && (n.status !== "waiting" || this.awaited(n.id).length > 0);
  }
  resumesItself(threadId: string, since = 0) {
    return [...this.nodes.values()].some(n => !n.groupId && n.threadId === threadId && this.rerunsCutTurn(n, since));
  }
  runsAgain(groupId: string, threadId: string, botId: string, since = 0) {
    return [...this.nodes.values()].some(n => n.groupId === groupId && n.threadId === threadId && n.botId === botId && this.rerunsCutTurn(n, since));
  }
  lostAtStart(groupId: string, threadId: string, botId: string) {
    return this.cutAndLost.has(JSON.stringify([groupId, threadId, botId]));
  }
  settleAfterRestart() {
    this.settleRestart();
  }
  errandSince(threadId: string): number | undefined {
    return this.cutErrands.get(threadId)?.startedAt;
  }
  keepCutHelpers(cut: ReadonlyMap<string, readonly CutHelper[]>, path: (threadId: string) => readonly WireMessage[]): Map<string, CutHelper[]> {
    const others = new Map<string, CutHelper[]>();
    let kept = false;
    for (const [threadId, helpers] of cut) {
      const errand = this.cutErrands.get(threadId);
      const node = errand && this.nodes.get(errand.id);
      const its = node ? helpers.filter(startedForTheRequest(path(threadId), errand?.startedAt)) : [];
      const rest = helpers.filter(helper => !its.includes(helper));
      if (rest.length) others.set(threadId, rest);
      if (!node || !its.length) continue;
      node.cutHelpers = [...new Set([...(node.cutHelpers ?? []), ...its.map(helper => helper.label)])];
      kept = true;
    }
    if (kept) this.save();
    this.tellLostHelpers();
    return others;
  }
  assignerOf(threadId: string): RoomHandoff | undefined {
    for (const node of this.nodes.values()) {
      if (terminal(node) || !node.parentId || node.groupId || node.threadId !== threadId) continue;
      const parent = this.nodes.get(node.parentId);
      if (parent) return parent;
    }
    return undefined;
  }
  sentDirect(threadId: string): RoomHandoff[] {
    return [...this.nodes.values()].filter(node => {
      if (terminal(node) || !node.parentId) return false;
      const parent = this.nodes.get(node.parentId);
      return Boolean(parent && !parent.groupId && parent.threadId === threadId);
    });
  }
  outstandingDirect(threadId: string): RoomHandoff[] {
    return this.sentDirect(threadId).filter(awaitsReply);
  }
  sentStillOpen(threadId: string): RoomHandoff[] {
    return this.sentDirect(threadId).filter(node => {
      if (node.letGo) return false;
      const parent = this.nodes.get(node.parentId!);
      return Boolean(parent && (!terminal(parent) || parent.status === "completed"));
    });
  }
  handedOut(threadId: string): RoomHandoff[] {
    return [...this.nodes.values()].filter(node => {
      if (!node.parentId || !awaitsReply(node)) return false;
      const parent = this.nodes.get(node.parentId);
      if (!parent || parent.groupId || parent.threadId !== threadId) return false;
      return !terminal(node) || (!terminal(parent) && node.givenAt === undefined);
    });
  }
  stopAwaitingDirect(threadId: string, by: HandoffEnd = "person", only: (node: RoomHandoff) => boolean = () => true): RoomHandoff[] {
    const left: RoomHandoff[] = [];
    for (const node of this.nodes.values()) {
      if (node.groupId || node.threadId !== threadId || !only(node)) continue;
      if (node.status === "completed" && (by === "person" || by === "api")) left.push(...this.letGo(node));
      if (terminal(node)) continue;
      for (const child of this.children(node.id)) {
        if (terminal(child)) continue;
        if (child.status === "queued" || this.joinedRunning(child)) this.cancelTree(child, endWords(by, this.limits, child.status === "queued"), "cancelled", by);
        else if (this.turnless(child)) this.endLeftRunning(child, endWords(by, this.limits), by);
        else left.push(child);
      }
      node.status = "cancelled"; node.result = endWords(by, this.limits); node.endedBy = by;
      this.controllers.get(node.id)?.abort(by);
      this.publish(node);
    }
    return left;
  }

  private letGo(parent: RoomHandoff): RoomHandoff[] {
    const open = this.children(parent.id).filter(child => !terminal(child) && !child.letGo);
    for (const child of open) child.letGo = true;
    if (open.length) this.publish(parent, ...open);
    return open;
  }

  private continuesOnItsOwn(old: RoomHandoff): boolean {
    if (old.endedBy === "ceiling" || !this.longTree(old.id) || !this.continuable(old.id)) return false;
    try {
      const { rootId } = this.continueTree(old.id);
      this.hooks.continued?.(old, this.nodes.get(rootId)!, old.endedBy!);
      return true;
    } catch {
      return false;
    }
  }

  continuable(rootId: string): boolean {
    const root = this.nodes.get(rootId);
    return Boolean(root && !root.parentId && terminal(root) && endedForTime(root.endedBy) && !root.continuedAs &&
      this.children(root.id).some(child => child.status !== "completed"));
  }

  continueTree(rootId: string): { rootId: string; resent: number; kept: number } {
    if (this.loadError) throw new Error(this.loadError);
    const old = this.nodes.get(rootId);
    if (!old || old.parentId) throw new Error("There is no such work to continue.");
    if (old.continuedAs) throw new Error("This work was already continued.");
    if (!this.continuable(rootId)) throw new Error("Nothing is waiting to be continued here.");
    const generation = randomUUID();
    const source = addressOf(old);
    const created: string[] = [];
    const root: RoomHandoff = { ...source, id: generation, rootId: generation, key: "root", text: old.text, createdAt: this.now(),
      firstCreatedAt: old.firstCreatedAt ?? old.createdAt, status: "source", result: "", reported: true, executions: 0, approvalGranted: false, kind: "work",
      ...(old.requestedBy ? { requestedBy: old.requestedBy } : {}), ...(old.lender ? { lender: old.lender } : {}),
      ...(old.macLender !== undefined ? { macLender: old.macLender } : {}) };
    this.nodes.set(root.id, root);
    created.push(root.id);
    let resent = 0; let kept = 0;
    try {
      const children = this.children(old.id);
      for (const child of children.filter(c => c.status === "completed")) {
        const copy: RoomHandoff = { ...child, id: randomUUID(), rootId: generation, parentId: generation, reported: true };
        this.nodes.set(copy.id, copy);
        created.push(copy.id);
        kept++;
      }
      for (const child of children.filter(c => c.status !== "completed")) {
        const { node } = this.enqueue(source, generation, undefined, addressOf(child), child.key,
          `${child.text.replace(CONTINUE_NOTE, "")}${CONTINUE_NOTE}`, child.approvalGranted, true, old.text, child.requestBatchKey,
          undefined, undefined, child.lender, false, "result", child.macLender);
        created.push(node.id);
        resent++;
      }
    } catch (error) {
      for (const id of created) this.nodes.delete(id);
      this.budget.forget(generation);
      throw error;
    }
    old.continuedAs = generation;
    this.sourceSettled(generation, true);
    this.publish(old, root);
    return { rootId: generation, resent, kept };
  }

  private *inQueueOrder(): Generator<RoomHandoff> {
    const seen = new Set<string>();
    for (;;) {
      const next = [...this.nodes.values()].filter(n => !seen.has(n.id)).sort((a, b) => queueOrder(a) - queueOrder(b));
      if (!next.length) return;
      for (const n of next) {
        seen.add(n.id);
        if (this.nodes.get(n.id) === n) yield n;
      }
    }
  }

  tick() {
    if (this.loadError) return;
    this.settleRestart();
    this.observeProgress();
    const idle = this.idleRoots();
    for (const n of [...this.nodes.values()].reverse()) {
      if (terminal(n) || this.riding(n)) continue;
      const error = this.hooks.validate(n, n.parentId ? this.nodes.get(n.parentId) : undefined);
      if (error) { this.cancelTree(n, error, "failed", "problem"); continue; }
      const end = this.timeEnd(n, idle);
      if (end) this.cancelTree(n, this.timeText(n, end), "failed", end);
    }
    this.settleTurnless();
    this.settleFolded();
    for (const n of Array.from(this.nodes.values())) {
      if (n.parentId || !terminal(n) || n.continueOffered || !(endedForTime(n.endedBy) || n.endedBy === "ceiling")) continue;
      n.continueOffered = true;
      if (this.continuesOnItsOwn(n)) continue;
      this.publish(n);
      this.hooks.closed?.(n, n.endedBy!);
    }
    for (const n of this.inQueueOrder()) {
      const parent = n.parentId ? this.nodes.get(n.parentId) : undefined;
      if (terminal(n) && parent && !n.reported) {
        this.hooks.report(n, parent); n.reported = true; n.reportedAt = this.now(); this.publish(n, parent);
      }
      if (n.status === "needs-you") {
        if (this.hooks.needsYou?.(n)) continue;
        n.status = "resume"; n.reported = false; this.stampProgress(this.root(n)); this.publish(n);
      }
      if (n.status === "waiting") {
        const children = this.awaited(n.id);
        if (!children.length && this.children(n.id).length) { n.status = "completed"; this.publish(n); }
        else if (children.every(c => terminal(c) && c.reported)) { n.status = "resume"; this.publish(n); }
        else if (partResultsDue(children, this.now(), this.limits, n.startedAt)) { n.status = "resume"; this.publish(n); }
      }
      if (n.status !== "queued" && n.status !== "resume") continue;
      if (!n.groupId && this.directRunning(n)) continue;
      if (parent && (parent.status === "source" || parent.status === "running") &&
        (parent.threadId === n.threadId || (n.groupId && n.groupId === parent.groupId))) continue;
      if (parent && terminal(parent) && n.status === "queued" && awaitsReply(n)) { this.cancelTree(n, endWords("origin", this.limits), "cancelled", "origin"); continue; }
      if (this.hooks.busy(n)) continue;
      const resumed = n.status === "resume";
      const charged = !n.prepaid && (n.restarted === false || (!resumed && !n.restarted));
      if (charged && this.root(n).executions >= this.limits.executions) {
        if (n.restarted === false) this.cancelTree(n, endWords("restart", this.limits), "failed", "restart");
        else this.cancelTree(n, this.limitWords(), "failed", "team-limit");
        continue;
      }
      const riders = resumed ? [] : digestBatch(n, this.nodes.values(), other => this.parentHolds(other));
      this.start(n, { resumed, charged, riders, joined: false }, signal => this.hooks.run(n, resumed, signal));
    }
  }

  joinable(id: string): boolean {
    const n = this.nodes.get(id);
    return Boolean(n && this.mayJoin(n) && this.root(n).executions < this.limits.executions);
  }

  keepApart(id: string): void {
    const n = this.nodes.get(id);
    if (!n || n.ownTurn || n.status !== "queued") return;
    n.ownTurn = true;
    this.publish(n);
  }

  joinRunning(id: string, wait: (signal: AbortSignal) => Promise<HandoffRunResult>): boolean {
    const n = this.nodes.get(id);
    if (!n || !this.mayJoin(n)) return false;
    this.start(n, { resumed: false, charged: true, riders: [], joined: true }, wait);
    return true;
  }

  private mayJoin(n: RoomHandoff): boolean {
    const parent = n.parentId ? this.nodes.get(n.parentId) : undefined;
    return !this.loadError && Boolean(parent) && !n.groupId && n.status === "queued" && n.startedAt === undefined &&
      n.restarted === undefined && parent!.threadId !== n.threadId && !(terminal(parent!) && awaitsReply(n));
  }

  private start(n: RoomHandoff, how: { resumed: boolean; charged: boolean; riders: readonly RoomHandoff[]; joined: boolean },
    runner: (signal: AbortSignal) => Promise<HandoffRunResult>): void {
    const { resumed, riders } = how;
    const root = this.root(n);
    const childCount = this.awaited(n.id).length;
    if (how.charged) root.executions += 1;
    n.status = "running"; n.startedAt = Math.max(this.now(), (n.startedAt ?? -1) + 1); delete n.foldedInto;
    if (how.joined) n.joined = true; else delete n.joined;
    delete n.prepaid;
    const startedAt = n.startedAt;
    for (const rider of riders) {
      const riderRoot = this.root(rider);
      riderRoot.executions += 1;
      rider.status = "running"; rider.startedAt = startedAt; rider.foldedInto = n.id;
      this.stampProgress(riderRoot);
    }
    if (resumed) giveResults(this.awaited(n.id), startedAt);
    this.stampProgress(root);
    this.publish(n, root, ...riders);
    const controller = new AbortController();
    this.controllers.set(n.id, controller);
    const run: RunTurn = { resumed, childCount, startedAt };
    this.runs.set(n.id, run);
    void runner(controller.signal).then(result => this.ended(n, run, result)).catch(e => this.threw(n, run, e))
      .finally(() => { if (this.controllers.get(n.id) === controller) this.controllers.delete(n.id); });
  }

  private directRunning(n: RoomHandoff): boolean {
    for (const other of this.nodes.values()) {
      if (other !== n && !other.groupId && other.threadId === n.threadId && other.status === "running" && this.runs.has(other.id)) return true;
    }
    return false;
  }

  private current(n: RoomHandoff, run: RunTurn): boolean {
    if (this.runs.get(n.id) !== run) return false;
    this.runs.delete(n.id);
    return !terminal(n);
  }

  private ended(n: RoomHandoff, run: RunTurn, result: HandoffRunResult): void {
    if (!this.current(n, run)) return;
    if (!result.ok && this.hooks.stopping?.()) return;
    const { resumed, childCount, startedAt } = run;
    const root = this.root(n);
    n.restarted = undefined;
    n.cutMidTurn = undefined;
    n.cutAt = undefined;
    if (result.ok) { delete n.retried; delete n.cutHelpers; }
    const unanswered = n.joined === true && awaitsReply(n) && !result.addressed;
    if (unanswered) { delete n.joined; n.unanswered = true; n.ownTurn = true; n.prepaid = true; }
    n.result = unanswered ? "" : result.text.slice(0, 12_000);
    n.results = unanswered ? undefined : result.results;
    if (!result.addressed && this.hooks.needsYou?.(n)) {
      n.status = "needs-you";
      const parent = n.parentId ? this.nodes.get(n.parentId) : undefined;
      if (parent) this.hooks.report(n, parent);
    }
    else if (unanswered && result.ok) { n.status = "queued"; this.stampProgress(root); }
    else if (this.awaited(n.id).length > childCount) { this.takeBackFailed(n, resumed, result.ok, startedAt); n.status = "waiting"; }
    else if (!result.ok && result.timedOut && !n.retried) {
      n.retried = true; n.status = resumed ? "resume" : "queued"; this.stampProgress(root);
      if (resumed) takeBackResults(this.awaited(n.id), startedAt);
    }
    else if (this.stillAwaiting(n)) { this.takeBackFailed(n, resumed, result.ok, startedAt); n.status = "waiting"; }
    else if (!result.ok && this.retryLastWake(n, resumed, startedAt)) this.stampProgress(root);
    else if (!result.ok && result.timedOut) { this.takeBackFailed(n, resumed, false, startedAt); this.cancelTree(n, timedOutAgain(n.result), "failed", "timeout"); }
    else if (!result.ok) { this.takeBackFailed(n, resumed, false, startedAt); this.cancelTree(n, unanswered ? unansweredFailure(result.failure) : n.result || "Room agent failed", "failed", "problem"); }
    else { n.status = "completed"; this.stampProgress(root); }
    this.publish(n);
  }

  private threw(n: RoomHandoff, run: RunTurn, e: unknown): void {
    const mine = this.runs.get(n.id);
    if (terminal(n) || (mine && mine !== run) || (!mine && n.status !== "running")) return;
    this.runs.delete(n.id);
    if (this.hooks.stopping?.()) return;
    n.restarted = undefined;
    n.cutMidTurn = undefined;
    n.cutAt = undefined;
    const { resumed, childCount, startedAt } = run;
    n.result = String(e).slice(0, 1000);
    if (this.awaited(n.id).length > childCount || this.stillAwaiting(n)) {
      this.takeBackFailed(n, resumed, false, startedAt);
      n.status = "waiting";
      this.publish(n);
    } else if (this.retryLastWake(n, resumed, startedAt)) { this.stampProgress(this.root(n)); this.publish(n); }
    else { this.takeBackFailed(n, resumed, false, startedAt); this.cancelTree(n, n.result, "failed", "problem"); }
  }

  private turnless(n: RoomHandoff): boolean {
    return n.status === "running" && !n.groupId && this.hooks.turnRunning !== undefined && !this.hooks.turnRunning(n);
  }

  private endLeftRunning(n: RoomHandoff, reason: string, by: HandoffEnd): void {
    this.runs.delete(n.id);
    this.controllers.delete(n.id);
    this.hooks.released?.(n);
    this.cancelTree(n, reason, "cancelled", by);
  }

  private settleTurnless(): void {
    for (const n of Array.from(this.nodes.values())) {
      if (!this.turnless(n) || this.hooks.onAccountWait?.(n)) { this.turnlessSince.delete(n.id); continue; }
      const since = this.turnlessSince.get(n.id) ?? this.now();
      this.turnlessSince.set(n.id, since);
      const run = this.runs.get(n.id);
      if (this.now() - since < this.limits.turnlessMs || !run) continue;
      this.turnlessSince.delete(n.id);
      this.controllers.delete(n.id);
      try { this.ended(n, run, { ok: true, text: settledByHome(this.hooks.lastWords?.(n)) }); } catch (e) { this.threw(n, run, e); continue; }
      if (n.status === "completed") { n.endedBy = "home"; this.publish(n); }
    }
  }

  endTurnless(botId: string, threadId: string, reason: string, by: HandoffEnd): RoomHandoff[] {
    const ended = [...this.nodes.values()].filter(n => n.parentId && n.botId === botId && n.threadId === threadId && this.turnless(n));
    for (const n of ended) this.endLeftRunning(n, reason, by);
    return ended;
  }
}
