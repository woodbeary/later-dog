import { randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import type { Shown } from "./laterdog/card-text.ts";

const folder = z.object({ id: z.string().uuid(), name: z.string().min(1).max(120), write: z.boolean() }).strict();
export const sharedComputerRegistration = z.object({
  id: z.string().uuid(), name: z.string().min(1).max(120), environmentId: z.string().uuid(),
  folders: z.array(folder).max(20), terminal: z.boolean(), computer: z.boolean(), home: z.boolean().optional(),
}).strict().refine(registration => !registration.home || registration.folders.length === 1, { message: "A home grant lends exactly one folder" });
export const MAX_SHARED_COMMAND = 8000;
export const SHARED_JOBS_PER_COMPUTER = 8;
export const FIRST_SHARED_ACTIONS = ["list_files", "read_file", "write_file", "run_command", "computer_tools", "computer_call"] as const;
export const SHARED_ACTIONS = [
  ...FIRST_SHARED_ACTIONS, "edit_file", "delete_file", "search_files", "command_output", "command_input", "command_stop",
] as const;
export const SCREEN_FRAME = "screen_frame";
export const EGRESS_ACTION = "egress";
const COMMAND_ACTIONS: ReadonlySet<string> = new Set(["run_command", "command_output", "command_input", "command_stop"]);
const FILE_ACTIONS: ReadonlySet<string> = new Set(["list_files", "read_file", "write_file", "edit_file", "delete_file", "search_files"]);
const WRITING_ACTIONS: ReadonlySet<string> = new Set(["write_file", "edit_file", "delete_file"]);
const REPEATABLE_ACTIONS: ReadonlySet<string> = new Set(["list_files", "read_file", "search_files", "computer_tools", SCREEN_FRAME]);
const UNCONFIRMED_WAIT_MS = 5_000;

export function sharedActionsHeader(raw: unknown): ReadonlySet<string> | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const known: ReadonlySet<string> = new Set([...SHARED_ACTIONS, SCREEN_FRAME, EGRESS_ACTION]);
  return new Set(raw.split(",").map((action) => action.trim()).filter((action) => known.has(action)));
}

export function macTooOld(action: string): string {
  return `This Mac's later.dog app is too old for ${action}. Tell the person in one line to update later.dog on that Mac (later.dog → Check for Updates), and carry on with run_command, read_file and write_file meanwhile.`;
}

export const sharedComputerOperation = z.object({
  computer_id: z.string().uuid().optional(),
  action: z.enum(SHARED_ACTIONS),
  folder_id: z.string().uuid().optional(), path: z.string().max(2048).optional(),
  content: z.string().max(350_000).optional(), encoding: z.enum(["utf8", "base64"]).optional(),
  expected_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  offset: z.number().int().min(0).max(64 * 1024 * 1024).optional(), length: z.number().int().min(1).max(256 * 1024).optional(),
  command: z.string().max(MAX_SHARED_COMMAND).optional(), tool_name: z.string().max(100).optional(),
  arguments: z.record(z.string(), z.unknown()).optional(),
  cwd: z.string().max(2048).optional(), wait_seconds: z.number().int().min(0).max(30).optional(),
  command_id: z.string().uuid().optional(), input: z.string().max(64 * 1024).optional(), close_input: z.boolean().optional(),
  old_text: z.string().max(350_000).optional(), new_text: z.string().max(350_000).optional(), replace_all: z.boolean().optional(),
  pattern: z.string().max(2000).optional(), glob: z.string().max(300).optional(), ignore_case: z.boolean().optional(),
  max_results: z.number().int().min(1).max(500).optional(),
}).strict();

export function sharedComputerOperationProblem(body: unknown, error: z.ZodError): string {
  const command = (body as { command?: unknown } | null)?.command;
  if (typeof command === "string" && command.length > MAX_SHARED_COMMAND) {
    return `run_command takes at most ${MAX_SHARED_COMMAND} characters and this one has ${command.length}. Split it, and write a long file in parts (cat > file for the first part, cat >> file for the rest).`;
  }
  const fields = [...new Set(error.issues.map((issue) => issue.path.join(".") || "body"))];
  return `Invalid shared computer operation: check ${fields.join(", ")}.`;
}

type Registration = z.infer<typeof sharedComputerRegistration>;
type Operation = z.infer<typeof sharedComputerOperation>;
export type SharedComputerRegistration = Registration;
export type SharedComputerOperation = Operation & { shown?: Shown };
export type SharedComputerOwner = { session: string; person: string };
export type KnownComputer = { id: string; name: string; person: string; session: string; home: boolean; lastSeenAt: number };
export type SharedComputerStatus = {
  id: string; name: string; online: boolean; busy: boolean; lastSeenAt: number;
  scopes: { folders: { id: string; name: string; write: boolean }[]; terminal: boolean; screen: boolean };
};
type FrameOperation = Omit<Operation, "action"> & { action: typeof SCREEN_FRAME; computer_id: string };
type Job = { id: string; operation: Operation | FrameOperation; by?: string; active: () => boolean; sent: boolean; sentAt?: number; leased: boolean; confirming?: boolean; resolve: (result: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
type Computer = { registration: Registration; owner: SharedComputerOwner; secret: string; seen: number; jobs: Map<string, Job>; wake?: () => void; nudged?: boolean; polls: number; confirms?: boolean; actions?: ReadonlySet<string>; offline?: NodeJS.Timeout };
const failure = (message: string, status = 409) => Object.assign(new Error(message), { status });
const unrun = (error: Error) => Object.assign(error, { didNotRun: true });
export const didNotRun = (error: unknown): boolean => error instanceof Error && (error as { didNotRun?: unknown }).didNotRun === true;
export const NEVER_CONFIRMED = "The computer never confirmed this action, so it did not run. Try again.";
const FIRST_ACTIONS: ReadonlySet<string> = new Set(FIRST_SHARED_ACTIONS);
const TOTAL = 100;
const RETAIN_MS = 14 * 24 * 60 * 60_000;
const ONLINE_MS = 40_000;
const OFFLINE = "This shared computer is offline. Keep its desktop app open; do not substitute files on the server.";
const NOT_YOURS = "This turn cannot use a shared computer: only a request sent by the person who shared it, or work their own dogs hand on from one, can. Finish everything else; for a step that needs it, ask them to send that step here as a message, which can use it.";
const knownFile = z.object({
  version: z.literal(1),
  computers: z.array(z.object({
    id: z.string().uuid(), name: z.string().min(1).max(120), person: z.string().min(1).max(200), session: z.string().min(1).max(200),
    home: z.boolean(), lastSeenAt: z.number().int().nonnegative(),
  }).strict()).max(TOTAL),
}).strict();

const neverTaken = (job: Job) => !job.leased && job.confirming !== false;

export function sharedComputerScopeRefusal(registration: Registration, operation: Pick<Operation, "action" | "folder_id">): string | null {
  if (COMMAND_ACTIONS.has(operation.action)) return registration.terminal ? null : "Terminal access is not lent to this server.";
  if (operation.action === "computer_tools" || operation.action === "computer_call") return registration.computer ? null : "Apps and screen are not lent to this server.";
  if (!operation.folder_id) return "Pass folder_id from list_shared_computers.";
  const lent = registration.folders.find(entry => entry.id === operation.folder_id);
  if (!lent) return "This folder has not been shared with this server.";
  return WRITING_ACTIONS.has(operation.action) && !lent.write ? "This folder is read-only." : null;
}

export function completeSharedOperation(registration: Registration, operation: Operation): Operation & { computer_id: string } {
  const files = FILE_ACTIONS.has(operation.action);
  const folderId = operation.folder_id ?? (files && registration.folders.length === 1 ? registration.folders[0]!.id : undefined);
  const path = registration.home && operation.path !== undefined ? homeRelative(operation.path) : operation.path;
  return { ...operation, computer_id: registration.id, ...(folderId ? { folder_id: folderId } : {}), ...(path !== undefined ? { path } : {}) };
}

function homeRelative(path: string): string {
  const trimmed = path.trim();
  if (trimmed === "~" || trimmed === "~/") return ".";
  return trimmed.startsWith("~/") ? trimmed.slice(2) : trimmed;
}

export function provenRequestPerson(
  request: { messageId?: string; generations: ReadonlySet<string>; stopped?: boolean } | undefined,
  generation: string,
  personOf: (messageId: string) => string | undefined,
): string | null {
  if (!request?.messageId || request.stopped || !request.generations.has(generation)) return null;
  return personOf(request.messageId) ?? null;
}

export class SharedComputers {
  private computers = new Map<string, Computer>();
  private sessionLive: (id: string) => boolean;
  private file: string | null;
  private remembered: KnownComputer[];
  private waiters = new Set<{ person: string; done: (online: boolean) => void }>();
  private presence = new Set<() => void>();
  constructor(sessionLive: (id: string) => boolean, options: { file?: string } = {}) {
    this.sessionLive = sessionLive;
    this.file = options.file ?? null;
    this.remembered = this.load();
  }
  private static key(session: string, id: string) { return `${session}\n${id}`; }
  register(registration: Registration, owner: SharedComputerOwner, secret: string, actions?: ReadonlySet<string>, confirms = false) {
    if (!/^[a-f0-9]{64}$/.test(secret)) throw failure("Invalid computer credential", 400);
    const key = SharedComputers.key(owner.session, registration.id);
    const old = this.computers.get(key);
    if (old) {
      this.authorize(registration.id, owner.session, secret);
      old.registration = registration; old.actions = actions; old.confirms = confirms;
      this.heard(old);
      this.remember(registration, owner);
      this.arrived(owner.person);
      this.presenceChanged();
      return;
    }
    this.reap();
    for (const [stale, entry] of this.computers) {
      if (entry.owner.session !== owner.session) continue;
      this.computers.delete(stale); entry.wake?.(); clearTimeout(entry.offline);
      for (const job of entry.jobs.values()) this.finish(entry, job, failure("This computer's access changed. An in-flight action may have completed; inspect before retrying."));
    }
    if (this.computers.size >= TOTAL) throw failure("Too many shared computers");
    const entry: Computer = { registration, owner: { ...owner }, secret, seen: Date.now(), jobs: new Map(), polls: 0, confirms, ...(actions ? { actions } : {}) };
    this.computers.set(key, entry);
    this.watchOffline(entry);
    this.remember(registration, owner);
    this.arrived(owner.person);
    this.presenceChanged();
  }
  onPresence(listener: () => void): () => void {
    this.presence.add(listener);
    return () => { this.presence.delete(listener); };
  }
  known(principal: string | null): (KnownComputer & { online: boolean })[] {
    if (!principal) return [];
    const now = Date.now();
    return this.remembered
      .filter(entry => entry.person === principal && this.sessionLive(entry.session) && now - entry.lastSeenAt < RETAIN_MS)
      .map(entry => {
        const live = this.computers.get(SharedComputers.key(entry.session, entry.id));
        return { ...entry, lastSeenAt: live ? Math.max(entry.lastSeenAt, live.seen) : entry.lastSeenAt, online: live !== undefined && this.online(live) };
      });
  }
  pick(principal: string | null, computerId?: string): Registration | null {
    if (!principal) throw failure(NOT_YOURS, 403);
    const online = [...this.computers.values()].filter(entry => entry.owner.person === principal && this.online(entry));
    if (computerId) return online.find(entry => entry.registration.id === computerId)?.registration ?? null;
    if (online.length <= 1) return online[0]?.registration ?? null;
    const names = online.map(entry => `${entry.registration.name} (computer_id ${entry.registration.id})`).join(", ");
    throw failure(`More than one computer is online: ${names}. Ask which one they mean, then pass its computer_id.`);
  }
  pinned(principal: string | null, input: Record<string, unknown>): Record<string, unknown> {
    if (typeof input.computer_id === "string") return input;
    try {
      const lent = this.pick(principal);
      if (lent) return { ...input, computer_id: lent.id };
    } catch {}
    return { ...input, unresolved: randomUUID() };
  }
  waitOnline(principal: string | null, ms: number): Promise<boolean> {
    if (!principal) return Promise.resolve(false);
    if (this.list(principal).length > 0) return Promise.resolve(true);
    return new Promise(resolve => {
      const waiter = {
        person: principal,
        done: (online: boolean) => { clearTimeout(timer); this.waiters.delete(waiter); resolve(online); },
      };
      const timer = setTimeout(() => waiter.done(false), ms);
      timer.unref?.();
      this.waiters.add(waiter);
    });
  }
  private arrived(person: string) {
    for (const waiter of this.waiters) if (waiter.person === person) waiter.done(true);
  }
  private reap() {
    for (const [key, entry] of this.computers) {
      if (entry.jobs.size === 0 && (!this.sessionLive(entry.owner.session) || Date.now() - entry.seen > RETAIN_MS)) { this.computers.delete(key); clearTimeout(entry.offline); }
    }
  }
  private online(entry: Computer) { return this.sessionLive(entry.owner.session) && Date.now() - entry.seen < ONLINE_MS; }
  private heard(entry: Computer): boolean {
    const returned = !this.online(entry);
    entry.seen = Date.now();
    this.watchOffline(entry);
    return returned;
  }
  private watchOffline(entry: Computer) {
    clearTimeout(entry.offline);
    entry.offline = setTimeout(() => {
      entry.offline = undefined;
      if (this.online(entry)) this.watchOffline(entry);
      else this.presenceChanged();
    }, Math.max(0, entry.seen + ONLINE_MS - Date.now()));
    entry.offline.unref?.();
  }
  private presenceChanged() {
    for (const listener of this.presence) listener();
  }
  private authorize(id: string, session: string, secret: string) {
    const entry = this.computers.get(SharedComputers.key(session, id));
    if (!entry || !this.sessionLive(session) || !/^[a-f0-9]{64}$/.test(secret) || !timingSafeEqual(Buffer.from(secret), Buffer.from(entry.secret))) throw failure("Shared computer is disconnected or not authorized", 403);
    return entry;
  }
  lender(id: string, session: string, secret: string, person: string): { id: string; name: string; actions: ReadonlySet<string> } | null {
    let entry: Computer;
    try { entry = this.authorize(id, session, secret); } catch { return null; }
    if (entry.registration.home !== true || entry.owner.person !== person || !this.online(entry)) return null;
    return { id: entry.registration.id, name: entry.registration.name, actions: entry.actions ?? FIRST_ACTIONS };
  }
  advertises(principal: string | null, computerId: string, action: string): boolean {
    if (!principal) return false;
    return [...this.computers.values()].some(entry => entry.owner.person === principal && entry.registration.id === computerId && this.online(entry) && entry.actions?.has(action) === true);
  }
  nudge(principal: string | null): void {
    if (!principal) return;
    for (const entry of this.computers.values()) {
      if (entry.owner.person !== principal) continue;
      if (entry.wake) entry.wake();
      else entry.nudged = true;
    }
  }
  list(principal: string | null) {
    if (!principal) return [];
    return [...this.computers.values()].filter(entry => entry.owner.person === principal && this.online(entry)).map(entry => entry.registration);
  }
  status(principal: string | null): SharedComputerStatus[] {
    if (!principal) return [];
    this.reap();
    return [...this.computers.values()].filter(entry => entry.owner.person === principal).map(entry => ({
      id: entry.registration.id, name: entry.registration.name, online: this.online(entry), busy: [...entry.jobs.values()].some(job => job.operation.action !== SCREEN_FRAME), lastSeenAt: entry.seen,
      scopes: {
        folders: entry.registration.folders.map(({ id, name, write }) => ({ id, name, write })),
        terminal: entry.registration.terminal, screen: entry.registration.computer,
      },
    }));
  }
  async poll(id: string, session: string, secret: string, gone?: AbortSignal) {
    const entry = this.authorize(id, session, secret);
    const turn = ++entry.polls;
    entry.wake?.();
    const returned = this.heard(entry);
    this.arrived(entry.owner.person);
    if (returned) this.presenceChanged();
    const unheard = () => [...entry.jobs.values()].filter(job => job.sent && !job.leased);
    const dueIn = (job: Job) => job.confirming || REPEATABLE_ACTIONS.has(job.operation.action) ? 0 : Math.max(0, (job.sentAt ?? 0) + UNCONFIRMED_WAIT_MS - Date.now());
    const offerAgain = () => { for (const job of unheard()) if (dueIn(job) === 0) job.sent = false; };
    offerAgain();
    const next = () => {
      for (const job of entry.jobs.values()) {
        if (!job.active()) { this.finish(entry, job, failure("The requesting turn ended")); continue; }
        if (!job.sent) { job.sent = true; job.sentAt = Date.now(); job.confirming = entry.confirms === true; return { id: job.id, operation: job.operation, ...(job.by ? { by: job.by } : {}) }; }
      }
      return null;
    };
    if (gone?.aborted) return null;
    const queued = next();
    if (queued) return queued;
    if (entry.nudged) { entry.nudged = false; return null; }
    await new Promise<void>(resolve => {
      const wake = () => { clearTimeout(timer); gone?.removeEventListener("abort", wake); if (entry.wake === wake) entry.wake = undefined; resolve(); };
      const timer = setTimeout(wake, Math.min(20_000, ...unheard().map(dueIn)));
      entry.wake = wake;
      gone?.addEventListener("abort", wake, { once: true });
    });
    if (gone?.aborted) return null;
    this.authorize(id, session, secret);
    if (entry.polls !== turn) return null;
    if (this.heard(entry)) this.presenceChanged();
    offerAgain();
    return next();
  }
  liveJob(id: string, session: string, secret: string, jobId: string) {
    const entry = this.authorize(id, session, secret);
    if (this.heard(entry)) this.presenceChanged();
    const job = entry.jobs.get(jobId);
    if (job?.sent !== true || !job.active()) return false;
    job.leased = true;
    return true;
  }
  complete(id: string, session: string, secret: string, jobId: string, result: unknown) {
    const entry = this.authorize(id, session, secret);
    const job = entry.jobs.get(jobId);
    if (!job || !job.sent) throw failure("This computer operation expired; it will not be replayed");
    this.finish(entry, job, job.active() ? null : failure("The requesting turn ended"), result);
  }
  disconnect(id: string, session: string, secret: string) {
    const entry = this.authorize(id, session, secret);
    this.computers.delete(SharedComputers.key(session, id)); entry.wake?.(); clearTimeout(entry.offline);
    this.forget(entry => entry.session === session && entry.id === id);
    for (const job of entry.jobs.values()) this.finish(entry, job, failure("Computer disconnected. An in-flight action may have completed; inspect before retrying."));
    this.presenceChanged();
  }
  request(requested: SharedComputerOperation, principal: string | null, active: () => boolean, by?: string): Promise<unknown> {
    const refused = (error: Error) => Promise.reject(unrun(error));
    let registration: Registration | null;
    try { registration = this.pick(principal, requested.computer_id); } catch (error) { return refused(error as Error); }
    const entry = registration && [...this.computers.values()].find(candidate => candidate.registration === registration);
    if (!entry) return refused(failure(OFFLINE));
    const operation: SharedComputerOperation = completeSharedOperation(entry.registration, requested);
    delete operation.shown;
    const refusal = sharedComputerScopeRefusal(entry.registration, operation);
    if (refusal) return refused(failure(refusal, 403));
    if (!(entry.actions ?? FIRST_ACTIONS).has(operation.action)) return refused(failure(macTooOld(operation.action)));
    if (entry.jobs.size >= SHARED_JOBS_PER_COMPUTER) return refused(failure("This shared computer is busy with other actions. Wait a moment and try again."));
    if (!active()) return refused(failure("The requesting turn ended", 401));
    return this.enqueue(entry, operation, active, by);
  }
  private screenEntry(principal: string | null, computerId: string): Computer | undefined {
    let registration: Registration | null;
    try { registration = this.pick(principal, computerId); } catch { return undefined; }
    const entry = registration && [...this.computers.values()].find(candidate => candidate.registration === registration);
    return entry && entry.registration.computer && entry.actions?.has(SCREEN_FRAME) ? entry : undefined;
  }
  canShowScreen(principal: string | null, computerId: string): boolean {
    return Boolean(this.screenEntry(principal, computerId));
  }
  screenFrame(principal: string | null, computerId: string, active: () => boolean): Promise<unknown> {
    const entry = this.screenEntry(principal, computerId);
    if (!entry) return Promise.reject(failure(OFFLINE));
    if (entry.jobs.size >= SHARED_JOBS_PER_COMPUTER) return Promise.reject(failure("This shared computer is busy with other actions."));
    if (!active()) return Promise.reject(failure("The requesting turn ended", 401));
    return this.enqueue(entry, { action: SCREEN_FRAME, computer_id: entry.registration.id }, active);
  }
  private enqueue(entry: Computer, operation: Operation | FrameOperation, active: () => boolean, by?: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const lapsed = () => this.finish(entry, job, failure(neverTaken(job) && !REPEATABLE_ACTIONS.has(operation.action)
        ? NEVER_CONFIRMED
        : "Computer action timed out. Its outcome is unknown; inspect before retrying."));
      const job: Job = { id, operation, ...(by ? { by: by.slice(0, 60) } : {}), active, sent: false, leased: false, resolve, reject, timer: setTimeout(lapsed, 45_000) };
      entry.jobs.set(id, job); entry.wake?.();
    });
  }
  close() {
    for (const entry of this.computers.values()) {
      entry.wake?.(); clearTimeout(entry.offline);
      for (const job of entry.jobs.values()) this.finish(entry, job, failure("Workspace stopped. Inspect any in-flight action before retrying."));
    }
    this.computers.clear();
    for (const waiter of this.waiters) waiter.done(false);
  }
  private remember(registration: Registration, owner: SharedComputerOwner) {
    if (!this.file) return;
    const now = Date.now();
    const kept = this.remembered.filter(entry =>
      entry.session !== owner.session && !(entry.person === owner.person && entry.id === registration.id)
      && this.sessionLive(entry.session) && now - entry.lastSeenAt < RETAIN_MS);
    this.remembered = [...kept, { id: registration.id, name: registration.name, person: owner.person, session: owner.session, home: registration.home === true, lastSeenAt: now }].slice(-TOTAL);
    this.save();
  }
  private forget(match: (entry: KnownComputer) => boolean) {
    if (!this.file) return;
    const kept = this.remembered.filter(entry => !match(entry));
    if (kept.length === this.remembered.length) return;
    this.remembered = kept;
    this.save();
  }
  private load(): KnownComputer[] {
    if (!this.file || !existsSync(this.file)) return [];
    try {
      const stat = lstatSync(this.file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 200_000) return [];
      return knownFile.parse(JSON.parse(readFileSync(this.file, "utf8"))).computers;
    } catch (error) {
      console.warn(`shared computers: could not read known computers: ${(error as Error).message}`);
      return [];
    }
  }
  private save() {
    if (!this.file) return;
    try { writeFileAtomic(this.file, JSON.stringify({ version: 1, computers: this.remembered }), { mode: 0o600 }); }
    catch (error) { console.warn(`shared computers: could not save known computers: ${(error as Error).message}`); }
  }
  private finish(entry: Computer, job: Job, error: Error | null, result?: unknown) {
    clearTimeout(job.timer); entry.jobs.delete(job.id);
    if (error) job.reject(neverTaken(job) ? unrun(error) : error); else job.resolve(result);
  }
}
