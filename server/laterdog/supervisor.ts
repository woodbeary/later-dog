import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { activeJob, createJobSchema, repositorySchema, scopesOverlap, type BackendId, type CreateJob, type Job, type JobTrace, type Profile, type WorkspaceSnapshot } from "../../shared/laterdog.ts";
import { MAX_ACTIVITY_PAGE_BYTES, cloudTaskSummary, parseCloudTaskSteps, patchChanges, type CloudTaskActivityPage, type CloudTaskSummary } from "../../shared/cloud-task.ts";
import { CodexCloudAdapter, SubmissionUnknown, type ExecutionAdapter, type JobContext } from "./codex-cloud.ts";
import { ClaudeCloudAdapter, CLAUDE_CLOUD_CAPABILITIES } from "./claude-cloud.ts";
import { DEFAULT_CLAUDE_TOKEN_ENV, LaterdogCloudAdapter, LATERDOG_CLOUD_CAPABILITIES } from "./laterdog-cloud.ts";
import type { UsageLimit } from "./usage-limit.ts";
import { GitHubPublisher } from "./github.ts";
import { GitHubDeviceLogin } from "./github-login.ts";
import { WorkspaceStore } from "./store.ts";
import { measuredOutcomes } from "./observations.ts";
import { deliverOutbox } from "./notifications.ts";
import { clampComputerSize, computerCeiling } from "./job-defaults.ts";
import { LocalTraceStore, jobTraceStoreFromEnv, readableTraceStream, traceExpired, traceRetentionDays, type JobTraceStore, type TraceCapture } from "./job-trace.ts";
import type { Readable } from "node:stream";

export interface SupervisorOptions {
  dataDir: string;
  profiles: Profile[];
  concurrency: number;
  publishingHost: "local" | "remote";
  pollIntervalMs?: number;
  adapter?: (profile: Profile) => ExecutionAdapter;
  publisher?: GitHubPublisher;
  githubLogin?: GitHubDeviceLogin;
  workspaceUrl?: string;
  workspaceTokenFile?: string;
  traces?: { primary: JobTraceStore; local: LocalTraceStore };
  traceRetentionDays?: number;
  traceRetryMs?: number[];
  traceBudgetMs?: number;
  traceStopCapMs?: number;
  traceSweepMs?: number;
  wakesItself?: boolean;
}

export function correctionTitle(brief: string): string {
  const first = brief.trim().split(/(?<=[.!?])\s|\n/)[0]?.trim() ?? "";
  const line = first.length > 120 ? `${first.slice(0, 119).trimEnd()}…` : first;
  return `Correct: ${line || "address the review"}`;
}

const TRACE_BUDGET_MS = 30_000;
const TRACE_STOP_CAP_MS = 5_000;
const UNKNOWN_RESET_MS = 60 * 60_000;
const MODEL_LIMITS = new Set(["opus", "sonnet", "haiku", "fable"]);
const MAX_BLIND_WAITS = 5;
const DELETING = "Deleting the task's computer";
const MAX_RESUME_TRIES = 8;
const RESUME_RETRY_MS = 60_000;
const RESUME_RETRY_CAP_MS = 30 * 60_000;
const UNTIMED_LIMIT = "Claude kept saying its usage limit is used up without saying when it resets, so this stopped trying. Its work is still on its computer. Delegate it again later.";

export function wakesItself(env: NodeJS.ProcessEnv): boolean {
  return env.LATERDOG_STATE_URL !== "http://state.r2" || env.LATERDOG_RESUME_WAKE === "1";
}

function knownZone(zone: string | undefined): string | undefined {
  if (!zone) return undefined;
  try { return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone; } catch { return undefined; }
}

function limitName(kind: string): string {
  if (kind === "session") return "5-hour";
  return MODEL_LIMITS.has(kind) ? `${kind.charAt(0).toUpperCase()}${kind.slice(1)}` : kind;
}

function limitWords(hold: { until: string; kind: string }, timeZone = "UTC", wakes: boolean): string {
  const when = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date(hold.until));
  return wakes
    ? `Claude's ${limitName(hold.kind)} limit is used up. This starts again by itself on ${when}.`
    : `Claude's ${limitName(hold.kind)} limit is used up and resets on ${when}. This carries on the next time cloud tasks are used after that.`;
}

function settleWithin<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  work.catch(() => undefined);
  const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`${what} took longer than ${Math.max(Math.round(ms / 1000), 1)} s`)), ms); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

function inherited(parent: Job): Pick<CreateJob, "model" | "effort" | "account" | "computerSize"> {
  return { ...(parent.model ? { model: parent.model } : {}), ...(parent.effort ? { effort: parent.effort } : {}), ...(parent.account ? { account: parent.account } : {}), ...(parent.computerSize ? { computerSize: parent.computerSize } : {}) };
}

export class Supervisor {
  readonly owner = randomUUID();
  private readonly adapters = new Map<string, ExecutionAdapter>();
  private readonly inFlight = new Set<string>();
  private readonly deleting = new Set<string>();
  private readonly lastPolled = new Map<string, number>();
  private recovered = false;
  private stopped = false;
  private lastHeadCheck = 0;
  private headCursor = 0;
  private readonly publisher: GitHubPublisher;
  private readonly githubLogin: GitHubDeviceLogin;
  private readonly artifactDir: string;
  private readonly traces: { primary: JobTraceStore; local: LocalTraceStore };
  private lastTraceSweep = 0;
  private readonly wakes: boolean;
  private readonly tracing = new Map<string, Promise<void>>();
  private readonly uploads = new Set<Promise<void>>();
  readonly store: WorkspaceStore;
  readonly options: SupervisorOptions;
  constructor(store: WorkspaceStore, options: SupervisorOptions) {
    this.store = store; this.options = options;
    if (!Number.isInteger(options.concurrency) || options.concurrency < 1 || options.concurrency > 100) throw new Error("Concurrency must be 1–100");
    this.artifactDir = join(options.dataDir, "artifacts"); mkdirSync(this.artifactDir, { recursive: true, mode: 0o700 });
    this.traces = options.traces ?? jobTraceStoreFromEnv(process.env, options.dataDir);
    this.publisher = options.publisher ?? new GitHubPublisher(join(options.dataDir, "checkouts"));
    this.githubLogin = options.githubLogin ?? new GitHubDeviceLogin();
    this.wakes = options.wakesItself ?? wakesItself(process.env);
    for (const profile of options.profiles) this.adapters.set(profile.id, options.adapter?.(profile) ?? (profile.backend === "claude-cloud"
      ? new ClaudeCloudAdapter(profile, { cwd: options.dataDir }) : profile.backend === "laterdog-cloud" ? new LaterdogCloudAdapter(profile)
        : new CodexCloudAdapter(profile, undefined, { cwd: options.dataDir })));
  }
  private context(job: Job): JobContext {
    return { jobId: job.id, repository: job.repository, sourceRef: job.sourceRef, baseSha: job.baseSha, createdAt: job.createdAt,
      ...(job.model ? { model: job.model } : {}), ...(job.effort ? { effort: job.effort } : {}), ...(job.account ? { account: job.account } : {}), ...(job.computerSize ? { computerSize: job.computerSize } : {}), ...(job.parks ? { round: job.parks } : {}) };
  }
  create(input: unknown, how: { profileDefaulted?: boolean; timeZone?: string } = {}): Job {
    const parsed = createJobSchema.parse(input);
    const adapter = this.adapters.get(parsed.profileId); if (!adapter) throw new Error("Unknown account profile");
    const backend = adapter.capabilities.id as BackendId;
    const profile = this.options.profiles.find((candidate) => candidate.id === parsed.profileId);
    const cloud = backend === "laterdog-cloud";
    const { model, effort, computerSize, ...rest } = parsed;
    const sizing = cloud && computerSize ? clampComputerSize(computerSize, computerCeiling(profile)) : undefined;
    const request: CreateJob = cloud ? { ...rest, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(sizing ? { computerSize: sizing.size } : {}) } : rest;
    const job = this.store.create(request, backend);
    const timeZone = knownZone(how.timeZone);
    if (timeZone && !job.timeZone) job.timeZone = this.store.touch(job.id, { timeZone }).timeZone;
    const recorded = (type: string) => this.store.events(job.id).some((event) => event.type === type);
    if (sizing?.clamped && !recorded("computer_size_clamped")) {
      this.store.update(job.id, {}, "computer_size_clamped", `Asked for a ${computerSize} computer; ran on ${sizing.size} (this profile allows up to ${sizing.size})`);
    }
    if (!cloud && (model || effort || computerSize) && !recorded("choices_ignored")) {
      this.store.update(job.id, {}, "choices_ignored", "This backend does not take a model, effort or computer size, so they were not applied");
    }
    if (how.profileDefaulted && cloud && request.account && profile && profile.account !== request.account && profile.id !== request.account && !recorded("account_differs")) {
      this.store.update(job.id, {}, "account_differs", `Asked for account ${request.account}; no cloud profile is signed in to it, so this runs on ${profile.label}`);
    }
    return job;
  }
  correction(id: string, brief: string, requestKey: string, writeScopes?: string[]): Job {
    const parent = this.store.job(id);
    if (parent.state === "merged" || parent.state === "cancelled") throw new Error("Create a new implementation job after the parent PR has shipped or been cancelled");
    if (!parent.prUrl || !parent.headSha) throw new Error("Publish the result branch before requesting a correction");
    return this.create({ requestKey, repository: parent.repository, title: correctionTitle(brief), brief,
      standingInstructions: parent.standingInstructions, writeScopes: writeScopes ?? parent.writeScopes, dependencies: [id],
      profileId: parent.profileId, kind: "repair", parentId: id, conversationId: parent.conversationId, botId: parent.botId, ...inherited(parent) }, { timeZone: parent.timeZone });
  }
  review(id: string, requestKey: string, profileId?: string): Job {
    const parent = this.store.job(id);
    if (!parent.headSha || !parent.prUrl) throw new Error("Publish the result before requesting independent review");
    const brief = `Independently review PR ${parent.prUrl} at commit ${parent.headSha}. Read the change, requirements, tests and relevant surrounding code. Do not edit product code. Write one new root file .laterdog-review.json with JSON: {"headSha":"${parent.headSha}","verdict":"pass" or "changes_requested","summary":"concrete findings and what you actually checked"}. This file is collected as review evidence and is not published to the product branch.\n\nRequirements:\n${parent.brief}`;
    return this.create({ requestKey, repository: parent.repository, title: `Review: ${parent.title}`, brief, standingInstructions: parent.standingInstructions,
      writeScopes: [".laterdog-review.json"], dependencies: [id], profileId: profileId ?? parent.profileId, kind: "review", parentId: id, conversationId: parent.conversationId, botId: parent.botId, ...(profileId ? {} : inherited(parent)) }, { timeZone: parent.timeZone });
  }
  snapshot(): WorkspaceSnapshot {
    const jobs = this.store.jobs(); const prs = new Map<string, Job[]>();
    const resumeAt = jobs.flatMap((job) => job.state === "queued" && job.resumeAt ? [job.resumeAt] : []).sort()[0];
    for (const job of jobs) if (job.prUrl) prs.set(job.prUrl, [...(prs.get(job.prUrl) ?? []), job]);
    return { jobs, repositories: this.store.repositories(), profiles: this.options.profiles.map(({ id, label }) => ({ id, label })),
      backends: this.backends(), concurrency: this.options.concurrency,
      active: jobs.filter(activeJob).length, publishingHost: this.options.publishingHost, wakeupsConfigured: Boolean(this.options.workspaceUrl), ...(resumeAt ? { resumeAt } : {}),
      measurements: measuredOutcomes(this.store),
      metrics: { prOpened: prs.size, verified: [...prs.values()].filter((group) => group.some((j) => j.verification?.verdict === "passed" && j.verification.headSha === group[0].headSha)).length,
        merged: new Set(jobs.filter((j) => j.state === "merged").map((j) => j.prUrl)).size,
        needsAttention: jobs.filter((j) => j.state === "needs_attention" || j.state === "submission_unknown").length,
        repairs: jobs.filter((j) => j.kind === "repair").length } };
  }
  private backends(): WorkspaceSnapshot["backends"] {
    const configured = new Map<string, WorkspaceSnapshot["backends"][number]>();
    for (const adapter of this.adapters.values()) configured.set(adapter.capabilities.id, adapter.capabilities);
    if (!configured.has(CLAUDE_CLOUD_CAPABILITIES.id)) configured.set(CLAUDE_CLOUD_CAPABILITIES.id, { ...CLAUDE_CLOUD_CAPABILITIES, enabled: false, limitation: `Add an account profile with backend "claude-cloud", a routine token environment variable and a per-repository routine ID to enable it. ${CLAUDE_CLOUD_CAPABILITIES.limitation}` });
    if (!configured.has(LATERDOG_CLOUD_CAPABILITIES.id)) configured.set(LATERDOG_CLOUD_CAPABILITIES.id, { ...LATERDOG_CLOUD_CAPABILITIES, enabled: false, limitation: `Add an account profile with backend "laterdog-cloud", set CLAUDE_CODE_OAUTH_TOKEN on the supervisor, give it the computers service (the hosted supervisor's COMPUTERS binding, or LATERDOG_COMPUTERS_URL and LATERDOG_COMPUTERS_KEY), and set each repository's laterdog-cloud setup command (or "none") to enable it. ${LATERDOG_CLOUD_CAPABILITIES.limitation}` });
    return [...configured.values(),
      { id: "cursor-cloud", label: "Cursor Cloud", enabled: false, submission: false, continuation: false, cancellation: false, activity: "polled", billing: "api-and-compute", limitation: "Adapter workflow is not yet qualified. Conversation providers remain available independently." },
      { id: "cloudflare-sandbox", label: "Cloudflare sandbox runner", enabled: false, submission: false, continuation: false, cancellation: false, activity: "streamed", billing: "api-and-compute", limitation: "Hosting the supervisor on Cloudflare is supported; running agents inside Cloudflare's Sandbox SDK is not, because only API-key billing is documented there and subscription authentication inside a sandbox is unqualified. No paid fallback is enabled. later.dog Cloud (laterdog-cloud) runs Claude Code on the owner's own later.dog computers instead." },
      { id: "claude-managed-agents", label: "Claude Managed Agents", enabled: false, submission: false, continuation: false, cancellation: false, activity: "polled", billing: "api-and-compute", limitation: "Has a real session API but bills Claude Platform usage, not the subscription; not qualified." },
    ];
  }
  private remote(): void {
    if (this.options.publishingHost !== "remote") throw Object.assign(new Error("Publishing and repository verification require a remote supervisor. Connect one; heavy work will not fall back to this Mac."), { status: 409 });
  }
  async inspectProfile(id: string): Promise<unknown> {
    const adapter = this.adapters.get(id); if (!adapter) throw new Error("Unknown account profile");
    return adapter.doctor ? { ...await adapter.doctor(), allowance: null, environmentCompatibility: "Requires a complete round trip for the configured environment" } : { limitation: "This adapter cannot inspect authentication or allowances" };
  }
  async inspectGitHub() { return { ...await this.publisher.access(), signIn: this.githubLogin.status() }; }
  loginGitHub() { return this.githubLogin.start(); }
  async listProfileTasks(id: string): Promise<unknown> {
    const adapter = this.adapters.get(id); if (!adapter) throw new Error("Unknown account profile"); return adapter.list();
  }
  async loginProfile(id: string): Promise<unknown> {
    const adapter = this.adapters.get(id); if (!adapter) throw new Error("Unknown account profile");
    if (!adapter.login) throw new Error("This adapter cannot start a login; sign in with the provider's own tooling");
    return adapter.login();
  }
  private adapter(job: Job): ExecutionAdapter {
    const adapter = this.adapters.get(job.profileId); if (!adapter) throw new Error("Account profile is unavailable"); return adapter;
  }
  async reconcile(id: string, taskId: string): Promise<Job> {
    const job = this.store.job(id);
    if (job.state !== "submission_unknown" && job.state !== "needs_attention") throw new Error("Only an uncertain or blocked job can be attached to a provider task");
    const adapter = this.adapter(job);
    const taskUrl = adapter.describeTask?.(taskId).taskUrl ?? "";
    await adapter.inspect(taskId, this.context(job));
    const stopping = Boolean(job.cancelRequested && adapter.cancel && (job.state === "submission_unknown" || (job.resumeTries && job.taskId === taskId)));
    return this.store.update(id, { taskId, taskUrl, state: stopping ? "queued" : "running", blocker: undefined, finishedAt: undefined, resumeTries: undefined }, "reconciled", "Explicit provider task identity attached; no resubmission");
  }
  cancel(id: string, acknowledgeUnknown = false): Job {
    const job = this.store.job(id);
    if (["queued","ready","needs_attention"].includes(job.state)) return this.store.update(id, { state: "cancelled" }, "cancelled");
    if (job.state === "submission_unknown") {
      if (!acknowledgeUnknown) throw new Error("This submission is uncertain: investigate with the provider task list, reconcile if a task exists, or cancel with acknowledgeUnknown after confirming none does");
      return this.store.update(id, { state: "cancelled", cancelRequested: true }, "cancelled", "Operator confirmed no provider task exists for this uncertain submission; execution slot released");
    }
    if (job.state === "merged" || job.state === "cancelled") return job;
    return this.store.update(id, { cancelRequested: true }, "cancel_requested", "Native cloud cancellation is unavailable; the provider task may still be running");
  }
  private tokenName(profileId: string): string {
    return this.options.profiles.find((profile) => profile.id === profileId)?.claudeTokenEnv ?? DEFAULT_CLAUDE_TOKEN_ENV;
  }
  private held(profileId: string, model?: string) {
    const token = this.tokenName(profileId);
    return this.store.held(token) ?? (model ? this.store.held(`${token} ${model}`) : undefined);
  }
  private holdForLimit(job: Job, limit: UsageLimit): boolean {
    const known = limit.resetsAt && Date.parse(limit.resetsAt) > Date.now() ? limit.resetsAt : undefined;
    const until = known ?? new Date(Date.now() + UNKNOWN_RESET_MS).toISOString();
    const kind = limit.kind ?? "usage";
    const token = this.tokenName(job.profileId);
    this.store.hold(MODEL_LIMITS.has(kind) && job.model ? `${token} ${job.model}` : token, until, kind);
    const blindWaits = known ? 0 : (job.blindWaits ?? 0) + 1;
    if (blindWaits > MAX_BLIND_WAITS) return false;
    this.store.update(job.id, { state: "queued", blocker: undefined, resumeAt: until, stage: undefined, lastStep: undefined, parks: (job.parks ?? 0) + 1, blindWaits }, "usage_limit", limitWords({ until, kind }, job.timeZone, this.wakes));
    return true;
  }
  private async keepStopped(job: Job): Promise<void> {
    const cap = this.options.traceStopCapMs ?? TRACE_STOP_CAP_MS;
    await Promise.all([settleWithin(this.keepActivity(job), cap, "Keeping the progress log").catch(() => undefined), this.keepTrace(job, cap)]);
  }
  private async abandon(job: Job): Promise<void> {
    await this.keepStopped(job);
    await this.adapter(job).cancel?.(job.taskId!);
    if (this.store.job(job.id).state !== "cancelled") this.store.update(job.id, { state: "cancelled", blocker: undefined }, "cancelled", "Stopped; its computer was deleted");
  }
  private retryResume(job: Job, error: unknown): void {
    const current = this.store.job(job.id);
    const tries = (current.resumeTries ?? 0) + 1;
    const what = current.cancelRequested ? "delete its computer" : "start its computer again";
    if (tries >= MAX_RESUME_TRIES) {
      this.store.update(job.id, { state: "needs_attention", blocker: `later.dog tried ${tries} times to ${what} and stopped trying. ${message(error)}`, resumeAt: undefined, resumeTries: tries }, "preparation_blocked");
      return;
    }
    const words = `Could not ${what} yet (try ${tries} of ${MAX_RESUME_TRIES}). later.dog tries again ${this.wakes ? "by itself" : "the next time cloud tasks are used"}. ${message(error)}`;
    const resumeAt = new Date(Date.now() + Math.min(RESUME_RETRY_MS * 2 ** (tries - 1), RESUME_RETRY_CAP_MS)).toISOString();
    this.store.update(job.id, { state: "queued", blocker: words, resumeAt, resumeTries: tries }, "poll_failed", words);
  }
  private soonestRoom(job: Job): string | undefined {
    return this.options.profiles.filter((profile) => this.adapters.get(profile.id)?.capabilities.id === "laterdog-cloud")
      .flatMap((profile) => this.held(profile.id, job.model)?.until ?? []).sort()[0];
  }
  private async profileWithRoom(job: Job): Promise<Profile | undefined> {
    for (const profile of this.options.profiles) {
      const adapter = this.adapters.get(profile.id);
      if (adapter?.capabilities.id !== "laterdog-cloud" || this.tokenName(profile.id) === this.tokenName(job.profileId) || this.held(profile.id, job.model)) continue;
      try { if ((await adapter.doctor?.())?.authenticated) return profile; }
      catch { continue; }
    }
    return undefined;
  }
  private async keepActivity(job: Job): Promise<void> {
    const adapter = this.adapters.get(job.profileId);
    if (!adapter?.transcript || !job.taskId) return;
    try {
      const transcript = await adapter.transcript(job.taskId);
      if (!transcript.trim()) return;
      const activityArtifact = join(this.artifactDir, `${job.id}.activity.jsonl`); writeFileSync(activityArtifact, transcript, { mode: 0o600 });
      this.store.touch(job.id, { activityArtifact });
    } catch (error) { console.warn(`later.dog kept no progress log for job ${job.id}: ${message(error)}`); }
  }
  private keepTrace(job: Job, capMs = this.options.traceBudgetMs ?? TRACE_BUDGET_MS): Promise<void> {
    const running = this.tracing.get(job.id);
    const work = running ?? this.captureTrace(job, this.options.traceBudgetMs ?? TRACE_BUDGET_MS).finally(() => this.tracing.delete(job.id));
    if (!running) this.tracing.set(job.id, work);
    return settleWithin(work, capMs, "Keeping the trace").catch(() => undefined);
  }
  private async captureTrace(job: Job, budgetMs: number): Promise<void> {
    const adapter = this.adapters.get(job.profileId);
    if (!adapter?.trace || !job.taskId || this.store.job(job.id).trace) return;
    const started = Date.now();
    let reason: string;
    try {
      const captured = await settleWithin(adapter.trace(job.taskId, budgetMs), budgetMs, "Capturing the trace");
      if (!captured) reason = "The computer had no event stream to keep";
      else { await this.storeTrace(job.id, captured, Math.max(budgetMs - (Date.now() - started), 1_000)); return; }
    } catch (error) { reason = message(error); }
    console.warn(`later.dog kept no trace for job ${job.id}: ${reason}`);
    this.store.update(job.id, {}, "trace_not_kept", reason);
  }
  private async storeTrace(jobId: string, captured: TraceCapture, remainingMs: number): Promise<void> {
    const upload = { retentionDays: this.options.traceRetentionDays ?? traceRetentionDays(process.env), truncated: captured.truncated };
    let localFailure: string | undefined;
    let kept = "";
    try { kept = this.store.touch(jobId, { trace: await this.traces.local.put(jobId, captured.gz, upload) }).trace!.storedAt; }
    catch (error) { localFailure = message(error); }
    if (this.traces.primary.where === "local") {
      if (localFailure) throw new Error(localFailure);
      return;
    }
    if (localFailure === undefined) { this.promoteTrace(jobId, captured.gz, upload, kept); return; }
    try { this.store.touch(jobId, { trace: await settleWithin(this.uploadTrace(jobId, captured.gz, upload), remainingMs, "Uploading the trace") }); }
    catch (error) { throw new Error(`${message(error)}; and the supervisor's own disk refused it: ${localFailure}`); }
  }
  private async uploadTrace(jobId: string, gz: Buffer, upload: { retentionDays: number; truncated: boolean }): Promise<JobTrace> {
    const waits = this.options.traceRetryMs ?? [1_000, 4_000];
    const signal = AbortSignal.timeout(this.options.traceBudgetMs ?? TRACE_BUDGET_MS);
    for (let attempt = 0; ; attempt += 1) {
      try { return await this.traces.primary.put(jobId, gz, { ...upload, signal }); }
      catch (error) {
        if (attempt >= waits.length || signal.aborted) throw error;
        await new Promise((resolve) => setTimeout(resolve, waits[attempt]));
      }
    }
  }
  private promoteTrace(jobId: string, gz: Buffer, upload: { retentionDays: number; truncated: boolean }, kept: string): void {
    const run: Promise<void> = this.uploadTrace(jobId, gz, upload)
      .then((trace) => { if (this.store.job(jobId).trace?.storedAt !== kept) return; this.store.touch(jobId, { trace }); this.traces.local.forget(jobId); })
      .catch((error: unknown) => { this.store.update(jobId, {}, "trace_kept_locally", `The trace store refused it (${message(error)}); kept on this supervisor's disk instead`); })
      .finally(() => { this.uploads.delete(run); });
    this.uploads.add(run);
  }
  async trace(id: string): Promise<{ stream: Readable; filename: string; expiresAt: string; truncated: boolean }> {
    const job = this.store.job(id);
    if (!job.trace) throw Object.assign(new Error("No trace was kept for this job."), { status: 404 });
    if (traceExpired(job.trace)) throw Object.assign(new Error(`This job's trace expired ${job.trace.expiresAt.slice(0, 10)}.`), { status: 410 });
    const store = job.trace.where === "local" ? this.traces.local : this.traces.primary;
    const stored = await store.open(id);
    if (!stored) throw Object.assign(new Error("This job's trace is no longer in the store."), { status: 410 });
    return { stream: readableTraceStream(stored), filename: `laterdog-job-${id}-trace.jsonl`, expiresAt: job.trace.expiresAt, truncated: job.trace.truncated };
  }
  private sweepTraces(): void {
    if (Date.now() - this.lastTraceSweep < (this.options.traceSweepMs ?? 3_600_000)) return;
    this.lastTraceSweep = Date.now();
    const keep = new Set(this.store.jobs().filter((job) => job.trace?.where === "local" && !traceExpired(job.trace)).map((job) => job.id));
    try { this.traces.local.sweep(keep); } catch (error) { console.warn(`later.dog could not sweep local traces: ${message(error)}`); }
  }
  private async collectFailedCheckpoint(job: Job, adapter: ExecutionAdapter): Promise<void> {
    const eligible = () => {
      const current = this.store.job(job.id);
      return current.state === "needs_attention" && !current.cancelRequested && current.taskId === job.taskId &&
        current.attempt === job.attempt && current.finishedAt === job.finishedAt && current.blocker === job.blocker && !current.patchArtifact &&
        !current.headSha && !current.verification && !current.review;
    };
    if (job.backend !== "laterdog-cloud" || adapter.capabilities.id !== "laterdog-cloud" || job.kind === "review" || !eligible()) return;
    const attempt = job.taskId!;
    if (this.store.db.prepare("SELECT 1 FROM events WHERE job_id=? AND type=? AND detail=? LIMIT 1").get(job.id, "failed_checkpoint_started", attempt)) return;
    this.store.event(job.id, "failed_checkpoint_started", attempt);
    if (!adapter.collectPartial) {
      this.store.event(job.id, "failed_checkpoint_unavailable", "Adapter does not support failed checkpoints; original failure retained");
      return;
    }
    try {
      const patch = await adapter.collectPartial(job.taskId!, this.context(job));
      if (!eligible()) return;
      if (!patch.trim()) {
        this.store.event(job.id, "failed_checkpoint_unavailable", "No source diff in the failed computer; original failure retained");
        return;
      }
      const changes = patchChanges(patch);
      const patchArtifact = join(this.artifactDir, `${job.id}.patch`);
      writeFileSync(patchArtifact, patch, { mode: 0o600, flag: "wx" });
      this.store.update(job.id, { patchArtifact, changes }, "failed_checkpoint_collected", "Source checkpoint retained from failed task; unverified, computer kept, original provider failure retained");
    } catch {
      if (eligible()) this.store.event(job.id, "failed_checkpoint_unavailable", "Failed checkpoint collection unavailable or failed; inspect the retained computer. Original provider failure retained");
    }
  }
  private async collect(job: Job): Promise<void> {
    const patch = await this.adapter(job).collect(job.taskId!, this.context(job));
    const patchArtifact = join(this.artifactDir, `${job.id}.patch`); writeFileSync(patchArtifact, patch, { mode: 0o600 });
    const changes = patchChanges(patch);
    const cancelled = this.store.job(job.id).cancelRequested;
    if (cancelled && this.adapter(job).cancel) {
      this.store.update(job.id, { state: "queued", patchArtifact, changes }, "cancel_requested", DELETING);
      try { await this.adapter(job).cancel?.(job.taskId!); }
      catch (error) { this.retryResume(job, error); return; }
    }
    this.store.update(job.id, { state: cancelled ? "cancelled" : "ready", patchArtifact, changes, finishedAt: new Date().toISOString(), blocker: patch.trim() ? undefined : "Cloud task finished without a diff; inspect it before deciding the next step" }, "collected", "Provider diff retained; completion is not verification");
    if (cancelled) return;
    if (job.kind === "review" && job.parentId) {
      const files = [...patch.matchAll(/^diff --git a\/(.+) b\/(.+)$/gm)];
      if (files.length !== 1 || files[0][2] !== ".laterdog-review.json") throw new Error("Reviewer returned no review manifest or changed files outside review scope");
      const additions = patch.split("\n").filter((line) => line.startsWith("+") && !line.startsWith("+++")).map((line) => line.slice(1)).join("\n");
      const report: unknown = JSON.parse(additions);
      if (!report || typeof report !== "object" || !("headSha" in report) || !("verdict" in report) || !("summary" in report) ||
        typeof report.summary !== "string" || report.summary.length > 50_000 || !["pass", "changes_requested"].includes(String(report.verdict))) throw new Error("Invalid independent review manifest");
      const parent = this.store.job(job.parentId);
      if (report.headSha !== job.baseSha || parent.headSha !== job.baseSha) throw new Error("Review is stale; the parent PR commit changed");
      this.store.update(parent.id, { review: { headSha: job.baseSha!, reviewerJobId: job.id, verdict: report.verdict as "pass" | "changes_requested", summary: report.summary, at: new Date().toISOString() } }, "reviewed", String(report.verdict));
    }
  }
  private async operation<T>(id: string, run: () => Promise<T>): Promise<T> {
    if (this.stopped || !this.store.lease(this.owner)) throw new Error("Another controller owns this workspace");
    if (this.inFlight.has(id)) throw new Error("This job already has an operation in progress");
    const job = this.store.job(id);
    const active = this.store.jobs().filter((other) => activeJob(other) && other.id !== id);
    if (active.length >= this.options.concurrency) throw new Error("All execution slots are occupied; retry after another job settles");
    if (active.some((other) => other.repository === job.repository && (other.outputBranch === job.outputBranch || scopesOverlap(other.writeScopes,job.writeScopes)))) throw new Error("Conflicting repository work is still active");
    this.inFlight.add(id);
    try { return await run(); } finally { this.inFlight.delete(id); }
  }
  private failedCheckpointCause(job: Job): string | undefined {
    const checkpoint = this.store.db.prepare("SELECT sequence FROM events WHERE job_id=? AND type='failed_checkpoint_collected' ORDER BY sequence DESC LIMIT 1").get(job.id) as { sequence: number } | undefined;
    if (!checkpoint) return undefined;
    const failure = this.store.db.prepare("SELECT detail FROM events WHERE job_id=? AND type='provider_failed' AND sequence<? ORDER BY sequence DESC LIMIT 1").get(job.id, checkpoint.sequence) as { detail: string } | undefined;
    return failure?.detail && failure.detail !== "needs_attention" ? failure.detail : job.blocker ?? "Provider failed before source checkpoint; verification required";
  }
  private lastEvent(id: string, ...types: string[]): { type: string; detail: string } | undefined {
    return this.store.db.prepare(`SELECT type,detail FROM events WHERE job_id=? AND type IN (${types.map(() => "?").join(",")}) ORDER BY sequence DESC LIMIT 1`).get(id, ...types) as { type: string; detail: string } | undefined;
  }
  private collected(job: Job): boolean {
    return Boolean(job.patchArtifact) && !this.failedCheckpointCause(job) && this.lastEvent(job.id, "collected", "reconciled")?.type !== "reconciled";
  }
  private hasCurrentVerification(job: Job, headSha = job.headSha): boolean {
    return Boolean(headSha && job.verification?.headSha === headSha && job.verification.verdict === "passed");
  }
  async publish(id: string, summary?: string): Promise<Job> { return this.operation(id,() => this.publishResult(id,summary)); }
  private async publishResult(id: string, summary?: string): Promise<Job> {
    this.remote(); const job = this.store.job(id);
    if (job.cancelRequested || job.kind === "review" || !["ready", "needs_attention"].includes(job.state) || !job.patchArtifact) throw new Error("Collect an implementation diff before publishing");
    const checkpointCause = this.failedCheckpointCause(job);
    this.store.update(id, { state: "publishing", blocker: checkpointCause }, "publishing");
    try {
      const result = await this.publisher.publish(job, this.store.repository(job.repository), readFileSync(job.patchArtifact, "utf8"), summary, checkpointCause ? "failed-checkpoint" : undefined);
      if (job.parentId) this.store.update(job.parentId, { verification: undefined, review: undefined }, "evidence_invalidated", "Correction published a new PR commit");
      const unverifiedCheckpoint = checkpointCause && !this.hasCurrentVerification(job, result.headSha);
      return this.store.update(id, { ...result, state: unverifiedCheckpoint ? "needs_attention" : result.merged ? "merged" : "ready",
        blocker: unverifiedCheckpoint ? checkpointCause : undefined,
        ...(checkpointCause && result.headSha !== job.headSha ? { verification: undefined, review: undefined } : {}) }, "published", result.prUrl);
    } catch (error) { this.store.update(id, { state: "needs_attention", blocker: checkpointCause ?? message(error) }, "publication_blocked", checkpointCause ? "Failed checkpoint publication blocked; original provider failure retained" : undefined); throw error; }
  }
  async verify(id: string): Promise<Job> { return this.operation(id,() => this.verifyResult(id)); }
  private async verifyResult(id: string): Promise<Job> {
    this.remote(); const job = this.store.job(id);
    if (!["ready","needs_attention"].includes(job.state)) throw new Error("Job must be ready before verification");
    const checkpointCause = this.failedCheckpointCause(job);
    this.store.update(id, { state: "verifying" }, "verifying");
    try {
      const verification = await this.publisher.verify(job, this.store.repository(job.repository), this.artifactDir);
      const changed = job.headSha !== verification.headSha;
      const unverifiedCheckpoint = checkpointCause && verification.verdict !== "passed";
      return this.store.update(id, { state: unverifiedCheckpoint ? "needs_attention" : "ready", headSha: verification.headSha, verification, ...(changed ? { review: undefined } : {}),
        blocker: verification.verdict === "passed" ? undefined : checkpointCause ?? `Verification ${verification.verdict}; evidence retained` }, "verified", verification.verdict);
    } catch (error) { this.store.update(id, { state: checkpointCause ? "needs_attention" : job.state, blocker: checkpointCause ?? (job.state === "needs_attention" ? job.blocker ?? message(error) : message(error)) }, "verification_blocked", checkpointCause ? "Failed checkpoint verification unavailable; original provider failure retained" : undefined); throw error; }
  }
  async merge(id: string): Promise<Job> { return this.operation(id,() => this.mergeResult(id)); }
  private async mergeResult(id: string): Promise<Job> {
    this.remote(); const job = this.store.job(id);
    if (this.failedCheckpointCause(job) && !this.hasCurrentVerification(job)) throw new Error("Failed checkpoint requires current-head passed verification before merging");
    if (job.state !== "ready" || job.cancelRequested) throw new Error("Settle the active job before merging");
    if (!this.store.repository(job.repository).merge) throw new Error("Merge authority has not been granted for this repository");
    await this.publisher.merge(job);
    return this.store.update(id, { state: "merged" }, "merged", job.prUrl);
  }
  async tick(): Promise<void> {
    if (this.stopped || !this.store.lease(this.owner)) return;
    if (!this.recovered) {
      for (const job of this.store.jobs()) {
        if (job.state === "submitting" && !job.taskId) this.store.update(job.id, { state: "submission_unknown", blocker: "Supervisor restarted during submission; reconcile before retrying" }, "recovered");
        else if (job.state === "collecting") this.store.update(job.id, { state: "running" }, "recovered");
        else if (job.state === "publishing" || job.state === "verifying") this.store.update(job.id, { state: "needs_attention", blocker: "Supervisor restarted during a repository operation; retained checkout and evidence need reconciliation" }, "recovered");
        else if (job.state === "running" && job.cancelRequested && job.taskId && this.adapters.get(job.profileId)?.cancel
          && (this.lastEvent(job.id, "cancel_requested", "collecting", "reconciled")?.detail ?? DELETING) === DELETING) this.store.update(job.id, { state: "queued" }, "recovered");
      }
      this.recovered = true;
    }
    if (this.options.publishingHost === "remote" && Date.now() - this.lastHeadCheck > 30_000) {
      this.lastHeadCheck = Date.now();
      const published = this.store.jobs().filter((j) => j.prNumber && j.headSha && !["merged","cancelled"].includes(j.state));
      const window = [...published.slice(this.headCursor), ...published.slice(0,this.headCursor)].slice(0,20);
      this.headCursor = published.length ? (this.headCursor + window.length) % published.length : 0;
      for (const job of window) {
        if (this.inFlight.has(job.id)) continue;
        this.inFlight.add(job.id);
        try {
          const { headSha, state } = await this.publisher.inspectPublished(job);
          if (this.store.job(job.id).state === "queued") continue;
          if (state === "MERGED") { this.store.update(job.id,{ state: "merged", headSha, ...(headSha !== job.headSha ? { verification: undefined, review: undefined } : {}) },"merged","Observed the merge on GitHub"); continue; }
          if (state === "CLOSED") { const blocker = "The PR was closed on GitHub; decide whether to start new work"; if (job.blocker !== blocker) this.store.update(job.id,{ state: "needs_attention", blocker },"publication_blocked"); continue; }
          if (headSha !== job.headSha) this.store.update(job.id,{ headSha, verification: undefined, review: undefined, ...(this.failedCheckpointCause(job) ? { state: "needs_attention", blocker: this.failedCheckpointCause(job) } : {}) },"evidence_invalidated","PR head changed; previous verdicts no longer apply");
        } catch {}
        finally { this.inFlight.delete(job.id); }
      }
    }
    const pollInterval = this.options.pollIntervalMs ?? 0;
    for (const job of this.store.jobs().filter((j) => j.state === "running")) {
      if (this.inFlight.has(job.id)) continue;
      const interval = job.backend === "laterdog-cloud" ? Math.min(pollInterval, 10_000) : pollInterval;
      if (interval > 0 && Date.now() - (this.lastPolled.get(job.id) ?? 0) < interval) continue;
      this.lastPolled.set(job.id, Date.now());
      this.inFlight.add(job.id);
      let collecting = false;
      try {
        const adapter = this.adapter(job);
        const state = await adapter.inspect(job.taskId!, this.context(job));
        const seen = adapter.progress?.(job.taskId!);
        if (seen && (seen.stage !== job.stage || JSON.stringify(seen.lastStep) !== JSON.stringify(job.lastStep))) {
          this.store.touch(job.id, { ...(seen.stage ? { stage: seen.stage } : {}), ...(seen.lastStep ? { lastStep: seen.lastStep } : {}) });
        }
        const stopping = Boolean(job.cancelRequested && adapter.cancel);
        if (state === "failed" && !stopping) {
          this.lastPolled.delete(job.id);
          const current = this.store.job(job.id);
          if (current.state !== "running" || current.taskId !== job.taskId || current.attempt !== job.attempt || current.updatedAt !== job.updatedAt) continue;
          const limit = adapter.limit?.(job.taskId!);
          if (current.cancelRequested) this.store.update(job.id, { state: "cancelled", finishedAt: new Date().toISOString() }, "cancelled", "Stopped; the provider task ended");
          else if (limit && this.holdForLimit(current, limit)) {
            await this.keepActivity(current);
            await this.keepTrace(current);
          } else {
            const reason = (limit ? UNTIMED_LIMIT : adapter.failure?.(job.taskId!)) ?? "Provider reports this task failed; an agent can investigate and choose a repair";
            const failed = this.store.update(job.id, { state: "needs_attention", finishedAt: new Date().toISOString(), blocker: reason }, "provider_failed", reason);
            await this.keepActivity(failed);
            await this.keepTrace(failed);
            await this.collectFailedCheckpoint(failed, adapter);
          }
        }
        else if (state === "ready" || state === "failed") {
          this.lastPolled.delete(job.id);
          const current = this.store.job(job.id);
          if (current.state !== "running" || current.taskId !== job.taskId || current.attempt !== job.attempt || current.updatedAt !== job.updatedAt) continue;
          collecting = true;
          this.store.update(job.id, { state: "collecting" }, "collecting");
          await this.keepActivity(job);
          await this.keepTrace(job);
          await this.collect(job);
        }
      } catch (error) {
        const blocker = message(error);
        const current = this.store.job(job.id);
        if (collecting || (job.cancelRequested && current.state === "running" && this.adapters.get(job.profileId)?.cancel)) this.store.update(job.id, { state: "needs_attention", blocker }, "collection_blocked");
        else if (current.blocker !== blocker) this.store.update(job.id, { blocker }, "poll_failed", "Task identity retained; no duplicate submission");
      } finally { this.inFlight.delete(job.id); }
    }
    for (let job of this.store.jobs().reverse().filter((j) => j.state === "queued" || j.state === "preparing")) {
      if (this.stopped || this.inFlight.has(job.id) || this.deleting.has(job.id) || !this.store.lease(this.owner)) continue;
      job = this.store.job(job.id);
      if (job.state !== "queued" && job.state !== "preparing") continue;
      if (job.resumeTries && job.resumeAt && Date.parse(job.resumeAt) > Date.now()) continue;
      const stopping = Boolean(job.cancelRequested && job.taskId);
      const jobs = this.store.jobs(); const active = jobs.filter((j) => activeJob(j) && j.id !== job.id);
      const dependency = job.dependencies.map(id => this.store.job(id)).find(other => !["ready","merged"].includes(other.state));
      const conflict = active.find(other => other.repository === job.repository && (other.outputBranch === job.outputBranch || scopesOverlap(other.writeScopes,job.writeScopes)));
      const waiting = stopping ? undefined : dependency ? `Waiting for dependency ${dependency.id} (${dependency.state}); inspect that job before proceeding` : active.length >= this.options.concurrency ? "All configured execution slots are occupied" : conflict ? `Waiting for conflicting writer ${conflict.id} to settle` : undefined;
      if (waiting) { if (job.blocker !== waiting) this.store.update(job.id,{ blocker: waiting, resumeAt: undefined },"waiting",waiting); continue; }
      const hold = !stopping && job.backend === "laterdog-cloud" ? this.held(job.profileId, job.model) : undefined;
      if (hold) {
        const other = await this.profileWithRoom(job);
        if (this.store.job(job.id).updatedAt !== job.updatedAt) continue;
        if (!other) {
          const until = this.soonestRoom(job) ?? hold.until;
          const words = limitWords({ until, kind: hold.kind }, job.timeZone, this.wakes);
          const told = this.store.events(job.id).some((event) => event.type === "limit_wait");
          if (job.blocker !== words) this.store.update(job.id, { state: "queued", blocker: words, resumeAt: until, resumeTries: undefined }, told ? "waiting" : "limit_wait", words);
          continue;
        }
        job = this.store.update(job.id, { profileId: other.id, askedProfileId: job.askedProfileId ?? job.profileId }, "account_moved", `Claude's ${limitName(hold.kind)} limit is used up on ${this.accountLabel(job)}, so this moved to ${other.label}`);
      }
      this.inFlight.add(job.id);
      try {
        this.store.update(job.id, { state: "preparing", blocker: undefined, resumeAt: undefined }, "preparing");
        const access = await this.adapter(job).doctor?.();
        if (access && !access.authenticated) {
          if (job.backend === "laterdog-cloud") console.warn("[cloud tasks] later.dog Cloud needs CLAUDE_CODE_OAUTH_TOKEN and the computers service (COMPUTERS binding, or LATERDOG_COMPUTERS_URL with LATERDOG_COMPUTERS_KEY) on this supervisor");
          throw new Error(job.backend === "laterdog-cloud"
            ? "Cloud tasks aren't set up on this later.dog yet, so this one can't start. The dog can do it here in the chat instead."
            : "Cloud tasks here run on Codex Cloud, which needs your ChatGPT account. Sign in to ChatGPT in Settings, then try again.");
        }
        if (job.taskId) {
          if (this.store.job(job.id).cancelRequested) { await this.abandon(job); continue; }
          const carried = await this.adapter(job).resume?.(job.taskId, this.context(job));
          if (this.store.job(job.id).cancelRequested) { await this.abandon(job); continue; }
          if (!carried) { this.store.update(job.id, { state: "needs_attention", blocker: "This task was waiting out a usage limit and its cloud computer is gone, so it cannot carry on. Delegate it again." }, "preparation_blocked"); continue; }
          this.store.update(job.id, { state: "running", resumeTries: undefined, activityArtifact: undefined, trace: undefined }, "resumed", "Carrying on in the same computer"); continue;
        }
        const repository = this.store.repository(job.repository);
        const environment = repository.environments[job.backend] ?? (job.backend === "codex-cloud" ? repository.environmentId : job.backend === "laterdog-cloud" ? "auto" : "");
        if (!environment) throw new Error(`${repository.slug} isn't connected to ${job.backend === "codex-cloud" ? "Codex Cloud" : "cloud tasks"} yet. Connect it there, then try again.`);
        const prepared = await this.publisher.prepare(job, repository, job.parentId ? this.store.job(job.parentId) : undefined);
        if (this.stopped || this.store.job(job.id).cancelRequested) {
          this.store.update(job.id,{ ...prepared, state: "cancelled" },"cancelled","Stopped before provider submission"); continue;
        }
        this.store.update(job.id, { ...prepared, state: "submitting" }, "submitting", "Starting ref is pinned; it is not the output branch");
        const delivery = job.backend === "claude-cloud"
          ? "Push only to the branch named in the routine payload and open no pull request; later.dog collects your diff from that branch."
          : job.backend === "laterdog-cloud"
            ? "Leave your changes in this checkout. Do not push, open pull requests, merge, deploy, or access unrelated credentials; later.dog collects your diff from this computer."
            : "Do not push, merge, deploy, or access unrelated credentials. later.dog collects your diff.";
        const prompt = `[later.dog job ${job.id}]\n${job.brief}\n\nStanding instructions:\n${job.standingInstructions}\n\nWrite only these relative path prefixes: ${job.writeScopes.join(", ")}. Verify the real behavior. ${delivery} Report exact checks and limitations.`;
        const submitted = await this.adapter(job).submit(environment, prepared.sourceRef, prompt, this.context({ ...job, ...prepared }));
        const stopNow = Boolean(this.store.job(job.id).cancelRequested && this.adapter(job).cancel);
        const started = this.store.update(job.id, { ...submitted, state: stopNow ? "queued" : "running", startedAt: new Date().toISOString() }, "submitted", submitted.taskId);
        if (stopNow) await this.abandon(started).catch((error: unknown) => this.retryResume(started, error));
      } catch (error) {
        if (job.taskId) {
          const failure = this.store.job(job.id).cancelRequested ? await this.abandon(job).then(() => undefined, (cause: unknown) => cause) : error;
          if (failure) this.retryResume(job, failure);
          continue;
        }
        const uncertain = error instanceof SubmissionUnknown || this.store.job(job.id).state === "submitting";
        this.store.update(job.id, { state: uncertain ? "submission_unknown" : "needs_attention", blocker: message(error) }, uncertain ? "submission_unknown" : "preparation_blocked");
      } finally { this.inFlight.delete(job.id); }
    }
    this.sweepTraces();
    if (this.options.workspaceUrl) await deliverOutbox(this.store,this.options.workspaceUrl,this.options.workspaceTokenFile);
  }
  preferredProfile(account?: string): string {
    const cloud = this.options.profiles.filter((profile) => this.adapters.get(profile.id)?.capabilities.id === "laterdog-cloud");
    const named = account ? cloud.find((profile) => profile.account === account || profile.id === account) : undefined;
    if (named) return named.id;
    for (const [id, adapter] of this.adapters) if (adapter.capabilities.id === "laterdog-cloud") return id;
    return "default";
  }
  private accountLabel(job: Job): string | undefined { return this.options.profiles.find((profile) => profile.id === job.profileId)?.label; }
  summaries(query: { ids?: string[]; botId?: string; limit?: number }): CloudTaskSummary[] {
    const jobs = this.store.jobs();
    if (query.ids) {
      const byId = new Map(jobs.map((job) => [job.id, job]));
      return query.ids.flatMap((id) => { const job = byId.get(id); return job ? [cloudTaskSummary(job, this.accountLabel(job))] : []; });
    }
    return jobs.filter((job) => !query.botId || job.botId === query.botId).slice(0, query.limit ?? 20).map((job) => cloudTaskSummary(job, this.accountLabel(job)));
  }
  async activity(id: string, after: number): Promise<CloudTaskActivityPage> {
    if (!Number.isSafeInteger(after) || after < 0) throw Object.assign(new Error("after must be a byte offset"), { status: 400 });
    const job = this.store.job(id);
    if (job.activityArtifact && existsSync(job.activityArtifact)) {
      const log = readFileSync(job.activityArtifact);
      const start = Math.min(after, log.length);
      const { steps, consumedBytes } = parseCloudTaskSteps(log.subarray(start, start + MAX_ACTIVITY_PAGE_BYTES).toString("utf8"));
      return { steps, cursor: start + consumedBytes, live: false, available: true };
    }
    const adapter = this.adapters.get(job.profileId);
    if (!adapter?.activity) return { steps: [], cursor: after, live: false, available: false, reason: "This backend does not report progress steps." };
    if (!job.taskId) return { steps: [], cursor: after, live: job.state === "queued" || activeJob(job), available: false, reason: job.state === "queued" ? "Waiting to start." : activeJob(job) ? "Starting." : "This task never started." };
    try {
      const page = await adapter.activity(job.taskId, after);
      return job.state === "running" || job.state === "collecting" ? page : { ...page, live: false };
    } catch (error) {
      if (job.state !== "running") return { steps: [], cursor: after, live: false, available: false, reason: "This task's progress log was not kept." };
      throw error;
    }
  }
  async screen(id: string): Promise<{ url: string; expiresAt: number | string }> {
    const job = this.store.job(id);
    const adapter = this.adapters.get(job.profileId);
    if (!adapter?.screen || !job.taskId) throw Object.assign(new Error("This task has no screen to watch."), { status: 409 });
    if (job.state !== "running") throw Object.assign(new Error("A task's computer is only kept while it runs, so there is no screen to watch now."), { status: 409 });
    return adapter.screen(job.taskId);
  }
  async stopJob(id: string, acknowledgeUnknown = false): Promise<Job> {
    const job = this.store.job(id);
    const adapter = this.adapters.get(job.profileId);
    const collected = this.collected(job);
    const left = (job.state === "needs_attention" && Boolean(job.resumeTries)) || (collected && (job.state === "ready" || job.state === "needs_attention"));
    if ((job.state !== "running" && job.state !== "queued" && !left) || !job.taskId || !adapter?.cancel) return this.cancel(id, acknowledgeUnknown);
    if (this.deleting.has(id) || (job.state === "running" && job.cancelRequested)) return job;
    this.store.update(id, { state: "queued", cancelRequested: true, blocker: undefined, resumeAt: undefined, resumeTries: undefined, finishedAt: collected ? job.finishedAt : undefined }, "cancel_requested", DELETING);
    this.deleting.add(id);
    try {
      await this.keepStopped(job);
      await adapter.cancel(job.taskId);
    } catch (error) {
      this.retryResume(job, error);
      throw error;
    } finally { this.deleting.delete(id); }
    const current = this.store.job(id);
    if (this.inFlight.has(id) || current.state === "cancelled") return current;
    return this.store.update(id, { state: "cancelled", blocker: undefined }, "cancelled", "Stopped; its computer was deleted");
  }
  async ensureRepository(request: unknown): Promise<void> {
    const parsed = createJobSchema.safeParse(request);
    if (!parsed.success || this.store.hasRepository(parsed.data.repository)) return;
    if (this.adapters.get(parsed.data.profileId)?.capabilities.id !== "laterdog-cloud") return;
    const baseRef = await this.publisher.defaultBranch(parsed.data.repository);
    this.store.saveRepository(repositorySchema.parse({ slug: parsed.data.repository, environmentId: "none", environments: { "laterdog-cloud": "auto" }, baseRef, publish: true, merge: false }));
  }
  async drain(): Promise<void> { await Promise.allSettled([...this.tracing.values(), ...this.uploads]); while (this.inFlight.size) { this.store.lease(this.owner); await new Promise((resolve) => setTimeout(resolve,20)); } this.store.release(this.owner); }
  stop(): void { this.stopped = true; }
}
export function message(error: unknown): string { return error instanceof Error ? error.message : "Operation failed"; }
export type { CreateJob };
