
import { DETACHED_JOB_PROBE } from "./detached-jobs";
import { BOOT_TIMEOUT_MS, PATIENT_BOOT_MS, bootLimit } from "./boot-limit";
import { type RetireClaim, claimLine, claimRetire } from "./retire-claim";
import { DurableObject } from "cloudflare:workers";
import type { Refusal } from "./auth";
import { DESKTOP_LINK_TTL_SECONDS, signDesktopToken, verifyDesktopToken } from "./desktop-token";
import { BROWSER_DEFAULT_SCRIPT } from "./browser-default";
import {
  CARRY_HOME,
  CARRY_MAX_BYTES,
  CARRY_TIMEOUT_MS,
  type Carry,
  PACK_SCRIPT,
  PRE_SLEEP_TRIM_SCRIPT,
  PRE_SLEEP_TRIM_TIMEOUT_MS,
  UNPACK_SCRIPT,
  carryPartKey,
  formatPreSleepTrimLine,
  parsePreSleepTrim,
  partsStream,
  storeParts,
} from "./carry";
import {
  BUILD_STUCK_MS,
  type BuildReport,
  type EnvironmentPlan,
  type EnvironmentSnapshot,
  type EnvironmentView,
  MAINTENANCE_SCRIPT,
  MAINTENANCE_TIMEOUT_MS,
  type Maintenance,
  REGISTER_SCRIPT,
  SETUP_BUDGET_MS,
  builderName,
  environmentEnv,
  maintenanceFrom,
  setupCommand,
  setupRunKey,
} from "./environments";
import { type Collected, STOPPED_MIDWAY, collect, json, outputText, within } from "./http";
import { withoutFolderProgress } from "./folder-progress";
import { type IdlePolicy, MINUTE, QUIET_LIMIT_MS, type SleepReason, decideIdle, idlePolicy, inactivityTimeoutMs } from "./idle";
import { KEEP_LIMIT_MS, KEPT_START_TRIES, STOP_NOTE_SCRIPT, keepAt, stopNote, stopNoteName } from "./keep";
import { type ExecInput, FILE_MAX_BYTES, SIZES, type Size, type SizeInstance, commandEnv, containerInstance, describeInstance, redact, sameInstance } from "./inputs";
import { route } from "./routes";
import { engineRelayPath, serveProcessStream } from "./process-stream";
import { trialListing, trialPolicy } from "./trial";
import { OWNER_BOX } from "./box-sleep";
import { machineSpend } from "./usage-cost";
import { trials } from "./trial-registry";
import { timeWords } from "./time-words";
import { QUIT_BROWSER_SCRIPT, QUIT_BROWSER_WAIT_MS } from "./quit-browser";
import { DESKTOP_GRACE_MS, DESKTOP_SCRIPT, PAINT_GRACE_MS, READY_POLL_MS, type Upstream, answersRfb, desktopFromExit, holdUpstream } from "./ready";
import { messagePage, newNonce, pageHeaders, viewerPage } from "./viewer";
import { placedObject, reportPlacement } from "../../../../shared/placement";

export type State = "starting" | "running" | "sleeping" | "stopping" | "error";

export interface ComputerView {
  durableJobs?: true;
  kind?: typeof TASK_KIND;
  id: string;
  name: string;
  size: Size;
  state: State;
  desktopAvailable?: boolean;
  createdAt: string;
  lastActiveAt: string;
  snapshotAt?: string;
  error?: string;
  lastStart?: Omit<StartRecord, "at"> & { at: string };
  environment?: { repository: string; restoredFrom?: string; maintenance?: Maintenance & { at: string; ms: number } };
}

export interface StartRecord {
  at: number;
  generation: number;
  from: "snapshot" | "environment" | "image";
  awake?: true;
  patient?: true;
  restoreBytes?: number;
  outcome: "starting" | "ready" | "failed";
  ms?: number;
  reason?: string;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type Result<T> = { ok: true; value: T } | { ok: false; refusal: Refusal };

export const TASK_KIND = "task";
export const TASK_MAX_AWAKE_MS = 72 * 60 * MINUTE;
export const TASK_RETRY_MS = 5 * MINUTE;
export const TASK_SAVE_TRIES = (24 * 60 * MINUTE) / TASK_RETRY_MS;
export const TASK_BACKSTOP_MS = 15 * MINUTE;
export const JOB_IDLE_LOAD = 0.25;

export interface TaskMachineInput {
  id: string;
  name: string;
  size: Size;
  line: string;
  idleMinutes: number;
}

interface ComputerRecord {
  id: string;
  name: string;
  size: Size;
  activeInstance?: SizeInstance;
  state: State;
  kind?: typeof TASK_KIND;
  line?: string;
  idleMinutes?: number;
  retireFailures?: number;
  desktopDrawn?: boolean;
  readyAt?: number;
  createdAt: number;
  lastActiveAt: number;
  generation: number;
  awakeSince?: number;
  snapshot?: { id: string; size: number; name?: string };
  snapshotAt?: number;
  kept?: { id: string; size: number; name?: string; at: number; failedStarts?: number };
  keptTriedAt?: number;
  stop?: { at: number; note?: string; settled?: boolean };
  image?: string;
  carry?: Carry;
  error?: string;
  lastStart?: StartRecord;
  registry?: string;
  trial?: string;
  fullAllowance?: boolean;
  budgetEndsAt?: number;
  chargedUntil?: number;
  meteredUntil?: number;
  jobQuietSince?: number;
  unchargedMs?: number;
  environment?: RecordEnvironment;
  maintenance?: Maintenance & { at: number; ms: number; exitCode: number };
  builder?: BuildJob;
  bootWaitMs?: number;
  retiring?: RetireClaim;
}

interface RecordEnvironment {
  repository: string;
  key: string;
  pending?: { snapshot: EnvironmentSnapshot; image: string };
  restoredFrom?: string;
  restoredIn?: number;
  restoreFailed?: boolean;
}

export interface BuildJob {
  key: string;
  repository: string;
  script: string;
  registry: string;
  image: string;
}

const RECORD = "computer";
const DESKTOP_PORT = 6080;
const DOG = "1000:1000";
const DOG_HOME = "/home/dog";
const DOG_ENV: Record<string, string> = {
  HOME: DOG_HOME,
  USER: "dog",
  LOGNAME: "dog",
  SHELL: "/bin/bash",
  LANG: "C.UTF-8",
  TZ: "UTC",
  DISPLAY: ":0",
  XDG_RUNTIME_DIR: "/run/user/1000",
  DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
  NO_AT_BRIDGE: "1",
};
export const START_LOST = "The computer did not finish starting.";
const STOPPED_GRACE_MS = 30_000;
const VIEWER_HOLD_MS = 20_000;
const VIEWER_ATTEMPT_MS = 3_000;
const EXEC_OUTPUT_CAP = 1024 * 1024;
const ACTIVITY_WRITE_MS = 30_000;
const BUDGET_GRACE_MS = 10 * MINUTE;

const READ_SCRIPT = `f=$1; [ -f "$f" ] || exit 44; size=$(stat -c %s -- "$f") || exit 1; [ "$size" -le ${FILE_MAX_BYTES} ] || exit 45; exec cat -- "$f"`;
const WRITE_SCRIPT = `f=$1; [ ! -d "$f" ] || exit 48; mkdir -p -- "$(dirname -- "$f")" || exit 47; cat > "$f"`;
const SCREENSHOT_SCRIPT = `f=$(mktemp --suffix=.jpg) || exit 1; trap 'rm -f "$f"' EXIT; scrot --overwrite --pointer --quality 75 "$f" >/dev/null && cat -- "$f"`;

const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const fail = (status: number, code: string, message: string): Result<never> => ({ ok: false, refusal: { status, code, message } });
const notFound = () => fail(404, "not_found", "No computer with that id.");
const UPDATING = fail(409, "updating", "The computer is still updating. Try again in a minute.");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const describeError = (error: unknown) => (error instanceof Error ? error.message : String(error));
const iso = (ms: number) => new Date(ms).toISOString();

function hasDurableJobs(record: ComputerRecord): boolean {
  return !record.trial || record.fullAllowance === true;
}

function view(record: ComputerRecord): ComputerView {
  return {
    id: record.id,
    name: record.name,
    size: record.size,
    state: record.state,
    ...(record.kind ? { kind: record.kind } : {}),
    ...(hasDurableJobs(record) ? { durableJobs: true } : {}),
    desktopAvailable: record.state === "running" && record.desktopDrawn !== false,
    createdAt: iso(record.createdAt),
    lastActiveAt: iso(record.lastActiveAt),
    ...(record.snapshotAt === undefined ? {} : { snapshotAt: iso(record.snapshotAt) }),
    ...(record.state === "error" && record.error ? { error: record.error } : {}),
    ...(record.lastStart ? { lastStart: { ...record.lastStart, at: iso(record.lastStart.at) } } : {}),
    ...(record.environment ? { environment: environmentOf(record) } : {}),
  };
}

function environmentOf(record: ComputerRecord): NonNullable<ComputerView["environment"]> {
  const environment = record.environment!;
  const maintenance = record.maintenance;
  return {
    repository: environment.repository,
    ...(environment.restoredFrom ? { restoredFrom: environment.restoredFrom } : {}),
    ...(maintenance ? { maintenance: { fetched: maintenance.fetched, installed: maintenance.installed, at: iso(maintenance.at), ms: maintenance.ms } } : {}),
  };
}

export const REASON_MAX_CHARS = 300;
const stored = (reason: string) => (reason.length <= REASON_MAX_CHARS ? reason : `${reason.slice(0, REASON_MAX_CHARS - 1)}…`);

function startLine(start: StartRecord | undefined): string {
  if (!start) return "";
  const restored = start.restoreBytes === undefined ? "" : ` of ${start.restoreBytes} bytes`;
  return ` (generation ${start.generation}, from ${start.from}${restored}, ${start.ms ?? 0} ms after start)`;
}

function awakeSave(record: ComputerRecord): ComputerRecord["kept"] {
  const kept = record.kept;
  if (!kept || kept.at <= (record.snapshotAt ?? 0)) return undefined;
  return record.snapshot && (kept.failedStarts ?? 0) >= KEPT_START_TRIES ? undefined : kept;
}

function countFailedStart(record: ComputerRecord, generation: number): void {
  if (!record.kept || record.lastStart?.generation !== generation) return;
  if (record.lastStart.awake) record.kept.failedStarts = (record.kept.failedStarts ?? 0) + 1;
  else delete record.kept.failedStarts;
}

function startedFrom(record: ComputerRecord): string {
  if (record.snapshot || record.kept) return "from snapshot";
  if (record.environment?.restoredIn === record.generation) return `from environment ${record.environment.key}`;
  return "from image";
}

function closeQuietly(socket: WebSocket, code: number, reason: string): void {
  const sendable = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
  try {
    socket.close(sendable, reason.slice(0, 120));
  } catch {}
}

interface RunOptions {
  timeoutMs: number;
  cap: number;
  user?: string;
  cwd?: string;
  stdin?: ReadableStream;
  env?: Record<string, string>;
}

interface RunResult {
  exitCode: number;
  stdout: Collected;
  stderr: Collected;
  timedOut: boolean;
}

export const FOLDER_FLUSH_LIMIT_MS = 20 * MINUTE;
export const SLEEP_SAVE_LIMIT_MS = FOLDER_FLUSH_LIMIT_MS + 10 * MINUTE;

export class DogComputer extends DurableObject<Env> {
  private readonly policy = idlePolicy(this.env);
  private readonly trialIdle: IdlePolicy = { ...idlePolicy(this.env), idleSleepMs: trialPolicy(this.env).idleSleepMs };
  private readonly viewers = new Map<WebSocket, WebSocket>();
  private inFlight = 0;
  private engineStreams = 0;
  private replacing = false;
  private deletingNow = false;

  private get deleting(): boolean {
    return this.deletingNow || Boolean(this.load()?.retiring);
  }

  private set deleting(value: boolean) {
    this.deletingNow = value;
  }
  private lifecycle: Promise<unknown> = Promise.resolve();
  private lastActivityWrite = 0;
  private lastPublished = 0;
  private watchingStart = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    reportPlacement(ctx, "computer");
    const container = ctx.container;
    if (container?.running) {
      const timeoutMs = inactivityTimeoutMs(this.policyFor(this.load()));
      void ctx.blockConcurrencyWhile(async () => {
        try {
          await container.setInactivityTimeout(timeoutMs);
        } catch (error) {
          console.error(`laterdog computers: could not re-arm the inactivity timeout: ${describeError(error)}`);
        }
      });
    }
  }

  async init(input: { id: string; name: string; size: Size; registry?: string; trial?: string; fullAllowance?: boolean; repository?: string }): Promise<Result<ComputerView>> {
    return this.serially(async () => {
      const existing = this.load();
      if (existing) return ok(view(existing));
      const now = Date.now();
      this.save({
        id: input.id,
        name: input.name,
        size: input.size,
        state: "starting",
        createdAt: now,
        lastActiveAt: now,
        generation: 0,
        ...(input.registry === undefined ? {} : { registry: input.registry }),
        ...(input.trial === undefined ? {} : { trial: input.trial }),
        ...(input.fullAllowance ? { fullAllowance: true } : {}),
      });
      await this.offerEnvironment(input.repository);
      const booted = await this.boot();
      return booted.ok ? ok(view(this.load()!)) : booted;
    });
  }

  async initTask(input: TaskMachineInput): Promise<Result<ComputerView>> {
    return this.serially(async () => {
      const existing = this.load();
      if (existing && existing.kind !== TASK_KIND) return fail(409, "not_a_task_machine", "That id belongs to a computer that is not a task machine.");
      if (existing && (existing.state === "running" || existing.state === "starting") && this.ctx.container?.running) {
        this.update((r) => {
          r.idleMinutes = input.idleMinutes;
          delete r.retireFailures;
        });
        return ok(view(this.markActive()!));
      }
      if (!existing) {
        const now = Date.now();
        this.save({
          id: input.id,
          name: input.name,
          size: input.size,
          state: "starting",
          kind: TASK_KIND,
          line: input.line,
          idleMinutes: input.idleMinutes,
          createdAt: now,
          lastActiveAt: now,
          generation: 0,
          fullAllowance: true,
        });
        console.log(`laterdog computers: [task] ${input.id} created for the task line (${input.size}, idle ${input.idleMinutes} min)`);
      }
      const booted = await this.boot();
      return booted.ok ? ok(view(this.load()!)) : booted;
    });
  }

  async retire(reason: "line" | SleepReason | "request" = "request"): Promise<Result<{ retired: true }>> {
    const outcome = await this.serially(async (): Promise<Result<{ retired: true; id: string; line?: string }>> => {
      const record = this.load();
      if (!record) return notFound();
      if (record.kind !== TASK_KIND) return fail(409, "not_a_task_machine", "Only a task machine is retired; this computer sleeps instead.");
      const container = this.ctx.container;
      const previous = record.state;
      this.update((r) => {
        r.state = "stopping";
      });
      this.closeViewers(4001, "The task machine stopped.");
      if (container?.running) {
        const started = Date.now();
        let unsaved: string | undefined;
        try {
          await this.run(["sync"], { timeoutMs: 30_000, cap: 1024 }).catch(() => undefined);
          await this.flushWorkFolders();
        } catch (error) {
          unsaved = describeError(error);
        }
        if (unsaved === undefined) console.log(`laterdog computers: [task] ${record.id} saved its folders in ${Date.now() - started} ms (${reason})`);
        else {
          const failures = (record.retireFailures ?? 0) + 1;
          if (failures < TASK_SAVE_TRIES) {
            this.update((r) => {
              r.state = previous === "stopping" ? "running" : previous;
              r.retireFailures = failures;
            });
            await this.ctx.storage.setAlarm(Date.now() + TASK_RETRY_MS);
            console.error(`laterdog computers: [task] ${record.id} kept running because its folders could not be saved (${reason}, try ${failures} of ${TASK_SAVE_TRIES}): ${unsaved}`);
            return fail(502, "save_failed", `The task machine's folders could not be saved, so it was left running: ${unsaved}`);
          }
          const kept = await within(container.snapshotContainer({ name: `${record.id}-unsaved` }), SLEEP_SAVE_LIMIT_MS).then(
            (snapshot) => (snapshot ? `snapshot ${snapshot.id} of ${snapshot.size} bytes keeps its disk` : "its disk could not be kept: the snapshot ran past its time limit"),
            (error: unknown) => `its disk could not be kept: ${describeError(error)}`,
          );
          console.error(`laterdog computers: [task] ${record.id} retired without saving its folders after ${failures} failed saves, a day of tries (${reason}); ${kept}. The last save said: ${unsaved}`);
        }
        await container.destroy().catch((error) => console.error(`laterdog computers: [task] ${record.id} stop failed: ${describeError(error)}`));
      }
      this.deleting = true;
      try {
        await this.charge(true);
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
      } finally {
        this.deleting = false;
      }
      console.log(`laterdog computers: [task] ${record.id} retired (${reason}) after ${Math.round((Date.now() - record.createdAt) / 1000)} s`);
      return ok({ retired: true as const, id: record.id, ...(record.line ? { line: record.line } : {}) });
    });
    if (!outcome.ok) return outcome;
    const { id, line } = outcome.value;
    if (line && reason !== "line") {
      await placedObject(this.env.TASK_LINE, `task-line:${line}`)
        .machineGone(id)
        .catch((error) => console.error(`laterdog computers: [task] could not tell the task line a machine retired: ${describeError(error)}`));
    }
    return ok({ retired: true as const });
  }

  async buildEnvironment(job: BuildJob): Promise<Result<{ started: boolean }>> {
    return this.serially(async () => {
      if (this.load()?.builder) return ok({ started: false });
      const now = Date.now();
      this.save({
        id: builderName(job.registry, job.key),
        name: `environment ${job.repository}`,
        size: "standard",
        state: "starting",
        createdAt: now,
        lastActiveAt: now,
        generation: 0,
        registry: job.registry,
        builder: job,
      });
      const image = this.ctx.container?.images?.desktop;
      const booted: Result<void> = image === job.image ? await this.boot() : fail(409, "image_changed", "The computers image changed while the environment was being planned.");
      if (!booted.ok) {
        await this.finishBuild({ key: job.key, outcome: "failed", setupMs: 0, error: booted.refusal.message });
        return booted;
      }
      return ok({ started: true });
    });
  }

  async prepareEnvironment(input: { repository: string; setupScript?: string | null; registry: string }): Promise<Result<EnvironmentView>> {
    if (input.setupScript !== undefined) {
      await placedObject(this.env.REGISTRY, input.registry).setEnvironmentScript({ repository: input.repository, script: input.setupScript });
    }
    const plan = await this.planEnvironment(input.repository, input.registry);
    if (!plan) return fail(503, "not_configured", 'No "desktop" image is configured for this Worker.');
    return ok(plan.view);
  }

  async describe(): Promise<Result<ComputerView>> {
    if (!this.load() || this.deleting) return notFound();
    await this.reconcile();
    const current = this.load();
    return current && !this.deleting ? ok(view(current)) : notFound();
  }

  async rename(name: string): Promise<Result<ComputerView>> {
    return this.change({ name });
  }

  async change(input: { name?: string; size?: Size }): Promise<Result<ComputerView>> {
    let instanceChanged: { from: SizeInstance; to: SizeInstance; deferred: boolean } | undefined;
    const record = this.update((r) => {
      if (input.name !== undefined) r.name = input.name;
      if (input.size !== undefined) {
        const previous = SIZES[r.size];
        const next = SIZES[input.size];
        if (!sameInstance(previous, next)) {
          instanceChanged = {
            from: previous,
            to: next,
            deferred: (r.state === "running" || r.state === "starting") && !sameInstance(r.activeInstance ?? previous, next),
          };
        }
        r.size = input.size;
      }
    });
    if (!record) return notFound();
    if (instanceChanged) {
      console.log(
        `laterdog computers: ${record.id} instance changed from ${describeInstance(instanceChanged.from)} to ${describeInstance(instanceChanged.to)}${instanceChanged.deferred ? " (takes effect on next start)" : ""}`,
      );
    }
    await this.publish();
    return ok(view(record));
  }

  async wake(input: { fullAllowance?: boolean; repository?: string; patientBoot?: boolean } = {}): Promise<Result<ComputerView>> {
    return this.serially(async () => {
      await this.recoverStart();
      await this.reconcile();
      const found = this.load();
      if (!found || found.builder) return notFound();
      const record = this.withAllowance(found, input);
      if ((record.state === "running" || record.state === "starting") && this.ctx.container?.running) {
        return ok(view(this.markActive()!));
      }
      this.update((r) => {
        if (input.patientBoot) r.bootWaitMs = PATIENT_BOOT_MS;
        else delete r.bootWaitMs;
      });
      await this.offerEnvironment(input.repository);
      const booted = await this.boot();
      return booted.ok ? ok(view(this.load()!)) : booted;
    });
  }

  async reset(input: { fullAllowance?: boolean } = {}): Promise<Result<ComputerView>> {
    return this.serially(async () => {
      const found = this.load();
      if (!found) return notFound();
      if (found.carry) return UPDATING;
      const record = this.withAllowance(found, input);
      this.closeViewers(4004, "The computer was reset.");
      return this.replacingContainer(async () => {
        this.update((r) => {
          delete r.kept;
        });
        if (this.ctx.container?.running) {
          await this.container().destroy().catch((error) => console.error(`laterdog computers: ${record.id} stop before reset failed: ${describeError(error)}`));
        }
        await this.charge(true);
        console.log(`laterdog computers: ${record.id} resetting to ${record.snapshot ? `snapshot ${record.snapshot.id}` : "a fresh image"}`);
        const booted = await this.boot();
        return booted.ok ? ok(view(this.load()!)) : booted;
      });
    });
  }

  async updateImage(input: { fullAllowance?: boolean } = {}): Promise<Result<ComputerView>> {
    return this.serially(async () => {
      const found = this.load();
      if (!found) return notFound();
      if (found.carry) return UPDATING;
      const record = this.withAllowance(found, input);
      const container = this.container();
      if (record.state !== "running" || !container.running) {
        return fail(409, "asleep", "Wake the computer before updating it, so its files can come along.");
      }
      this.closeViewers(4005, "The computer is updating.");
      await this.quitBrowser(record.id);
      await this.run(["sync"], { timeoutMs: 30_000, cap: 1024 }).catch(() => undefined);
      let before: ContainerSnapshot;
      try {
        before = await container.snapshotContainer({ name: `${record.id}-g${record.generation}-before-update` });
      } catch (error) {
        return fail(502, "snapshot_failed", `The computer could not be saved before updating, so it was left as it was: ${describeError(error)}`);
      }
      const saved = this.update((r) => {
        r.snapshot = { id: before.id, size: before.size, ...(before.name ? { name: before.name } : {}) };
        r.snapshotAt = Date.now();
        delete r.kept;
      })!;
      const packed = await this.packHome();
      if (!packed.ok) {
        this.dropCarry(packed.parts);
        return packed.tooLarge
          ? fail(413, "too_large", `Its files are larger than ${CARRY_MAX_BYTES / (1024 * 1024 * 1024)} GB, so they can't come along. Remove some, then update again.`)
          : fail(502, "pack_failed", `Its files could not be gathered, so the computer was left as it was: ${packed.why}`);
      }
      this.update((r) => {
        r.carry = { parts: packed.parts, bytes: packed.bytes, ...(saved.snapshot ? { from: saved.snapshot } : {}) };
        delete r.snapshot;
      });
      console.log(`laterdog computers: ${record.id} updating to the current image with ${packed.bytes} bytes of files in ${packed.parts} parts`);
      return this.replacingContainer(async () => {
        await container.destroy().catch((error) => console.error(`laterdog computers: ${record.id} stop before update failed: ${describeError(error)}`));
        await this.charge(true);
        const booted = await this.boot();
        if (!booted.ok) {
          this.abandonCarry();
          await this.publish();
          return booted;
        }
        return ok(view(this.load()!));
      });
    });
  }

  async sleep(reason: "request" | SleepReason = "request"): Promise<Result<ComputerView>> {
    const found = this.load();
    if (found?.kind === TASK_KIND) {
      const retired = await this.retire(reason);
      return retired.ok ? ok({ ...view(found), state: "sleeping" }) : retired;
    }
    return this.serially(async () => {
      await this.reconcile();
      const record = this.load();
      if (!record) return notFound();
      if (record.state === "sleeping") return ok(view(record));
      if (record.carry) return UPDATING;
      const container = this.container();
      const previous = record.state;
      this.update((r) => {
        r.state = "stopping";
      });
      this.closeViewers(4001, "The computer went to sleep.");
      await this.publish();
      if (container.running) {
        const started = Date.now();
        let snapshot: ContainerSnapshot;
        try {
          const saved = await within((async () => {
            await this.quitBrowser(record.id);
            await this.preSleepTrim(record.id);
            await this.run(["sync"], { timeoutMs: 30_000, cap: 1024 }).catch(() => undefined);
            await this.flushWorkFolders();
            return container.snapshotContainer({ name: `${record.id}-g${record.generation}` });
          })(), SLEEP_SAVE_LIMIT_MS);
          if (!saved) throw new Error("The computer's save before sleep ran past its time limit");
          snapshot = saved;
        } catch (error) {
          const restored = this.update((r) => {
            r.state = previous === "stopping" ? "running" : previous;
          })!;
          await this.ctx.storage.setAlarm(Date.now() + (restored.state === "starting" ? READY_POLL_MS : 5 * MINUTE));
          await this.publish();
          console.error(`laterdog computers: ${record.id} snapshot failed (${reason}): ${describeError(error)}`);
          return fail(502, "snapshot_failed", `The snapshot failed, so the computer was left running: ${describeError(error)}`);
        }
        console.log(`laterdog computers: ${record.id} snapshot ${snapshot.id} of ${snapshot.size} bytes took ${Date.now() - started} ms (${reason})`);
        this.update((r) => {
          r.snapshot = { id: snapshot.id, size: snapshot.size, ...(snapshot.name ? { name: snapshot.name } : {}) };
          r.snapshotAt = Date.now();
          delete r.kept;
        });
        try {
          await container.destroy();
        } catch (error) {
          console.error(`laterdog computers: ${record.id} stop after snapshot failed: ${describeError(error)}`);
        }
      }
      await this.charge(true);
      const slept = this.update((r) => {
        r.state = "sleeping";
        delete r.awakeSince;
        delete r.error;
      })!;
      await this.ctx.storage.deleteAlarm();
      await this.publish();
      return ok(view(slept));
    });
  }

  async remove(): Promise<Result<{ deleted: true }>> {
    return this.serially(async () => {
      const found = this.load();
      if (!found) return notFound();
      let line = "";
      const record = this.update((r) => { const claimed = claimRetire(r); line = claimLine(r.id, claimed.claim, claimed.resumed); })!;
      console.log(line);
      await this.ctx.storage.setAlarm(Date.now() + MINUTE);
      this.deleting = true;
      try {
        this.closeViewers(4002, "The computer was deleted.");
        const container = this.container();
        if (container.running) await container.destroy();
        await this.charge(true);
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
      } finally {
        this.deleting = false;
      }
      console.log(`laterdog computers: ${record.id} deleted`);
      await placedObject(this.env.REGISTRY, record.registry ?? "registry").remove(record.id)
        .catch((error) => console.error(`laterdog computers: ${record.id} could not leave its listing after its delete: ${describeError(error)}`));
      if (record.kind === TASK_KIND && record.line) {
        await placedObject(this.env.TASK_LINE, `task-line:${record.line}`)
          .machineGone(record.id)
          .catch((error) => console.error(`laterdog computers: [task] could not tell the task line ${record.id} was deleted: ${describeError(error)}`));
      }
      return ok({ deleted: true as const });
    });
  }

  async meter(): Promise<void> {
    await this.charge();
  }

  async process(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("Expected a WebSocket upgrade.", { status: 426 });
    const record = this.load();
    if (!record || this.deleting) return json({ error: { code: "not_found", message: "No such computer." } }, 404);
    if (record.state !== "running" || !this.ctx.container?.running) return json({ error: { code: "asleep", message: "The computer is not running." } }, 409);
    this.inFlight += 1;
    this.markActive();
    let engineRunning = false;
    return serveProcessStream(request, {
      canKeepEngine: input => (!record.trial || Boolean(record.fullAllowance)) && Boolean(engineRelayPath(input)),
      start: (input, stdin, ongoingEngine) => {
        const relay = ongoingEngine && engineRelayPath(input);
        if (relay) { engineRunning = true; this.engineStreams += 1; }
        return this.container().exec(relay ? ["node", relay] : ["timeout", "--kill-after=5", "7200s", "bash", "-lc", input.command], {
          env: commandEnv(DOG_ENV, input.env), user: DOG, cwd: input.cwd ?? DOG_HOME, stdin,
        });
      },
      active: () => this.markActive(),
      finished: () => {
        if (engineRunning) this.engineStreams -= 1;
        this.inFlight -= 1;
        this.markActive();
      },
    });
  }

  async exec(input: ExecInput): Promise<Result<ExecResult>> {
    return this.using(async () => {
      const env = commandEnv(DOG_ENV, input.env);
      let result: RunResult;
      try {
        result = await this.run(["bash", "-lc", input.command], { timeoutMs: input.timeoutMs, cap: EXEC_OUTPUT_CAP, user: DOG, cwd: input.cwd ?? DOG_HOME, env });
      } catch (error) {
        if (!input.env) throw error;
        throw new Error(redact(describeError(error), Object.values(input.env)));
      }
      return ok({ exitCode: result.exitCode, stdout: outputText(result.stdout), stderr: outputText(result.stderr), timedOut: result.timedOut });
    });
  }

  async readFile(path: string): Promise<Result<Uint8Array>> {
    return this.using(async () => {
      const result = await this.run(["bash", "-c", READ_SCRIPT, "laterdog-read", path], { timeoutMs: 60_000, cap: FILE_MAX_BYTES + 1, user: DOG, cwd: DOG_HOME });
      if (result.exitCode === 44) return fail(404, "file_not_found", `No file at ${path}.`);
      if (result.exitCode === 45 || result.stdout.total > FILE_MAX_BYTES) return fail(413, "too_large", `The file is larger than ${FILE_MAX_BYTES} bytes.`);
      if (result.exitCode !== 0) return fail(502, "read_failed", `Reading ${path} failed: ${outputText(result.stderr).trim() || `exit ${result.exitCode}`}`);
      return ok(result.stdout.bytes);
    });
  }

  async writeFile(path: string, bytes: Uint8Array): Promise<Result<{ ok: true }>> {
    return this.using(async () => {
      const stdin = new Blob([bytes]).stream();
      const result = await this.run(["bash", "-c", WRITE_SCRIPT, "laterdog-write", path], { timeoutMs: 60_000, cap: 4096, user: DOG, cwd: DOG_HOME, stdin });
      if (result.exitCode === 48) return fail(409, "is_directory", `${path} is a directory.`);
      if (result.exitCode === 47) return fail(409, "invalid_parent", `Could not create the folders for ${path}: ${outputText(result.stderr).trim()}`);
      if (result.exitCode !== 0) return fail(502, "write_failed", `Writing ${path} failed: ${outputText(result.stderr).trim() || `exit ${result.exitCode}`}`);
      return ok({ ok: true as const });
    });
  }

  async screenshot(): Promise<Result<Uint8Array>> {
    return this.using(async () => {
      await this.untilDesktop();
      const result = await this.run(["bash", "-c", SCREENSHOT_SCRIPT], { timeoutMs: 20_000, cap: FILE_MAX_BYTES, user: DOG, cwd: DOG_HOME });
      if (result.exitCode !== 0 || result.stdout.bytes.byteLength === 0) {
        return fail(502, "screenshot_failed", `The screenshot failed: ${outputText(result.stderr).trim() || `exit ${result.exitCode}`}`);
      }
      return ok(result.stdout.bytes);
    });
  }

  async desktopLink(origin: string): Promise<Result<{ url: string; expiresAt: string }>> {
    const secret = this.env.DESKTOP_SIGNING_KEY;
    if (!secret) return fail(503, "not_configured", "The DESKTOP_SIGNING_KEY secret is not set on this Worker.");
    return this.using(async (record) => {
      const expiresAt = Math.floor(Date.now() / 1000) + DESKTOP_LINK_TTL_SECONDS;
      const token = await signDesktopToken(secret, record.id, record.generation, expiresAt);
      return ok({ url: `${origin}/desktop/${record.id}/${token}/`, expiresAt: iso(expiresAt * 1000) });
    }, { whileStarting: true });
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const target = route(request.method, url.pathname);
    if (target.kind === "computer" && target.op === "process" && target.id === this.load()?.id) return this.process(request);
    if (target.kind !== "desktop") return new Response("Not found", { status: 404 });
    const nonce = newNonce();
    const page = (status: number, title: string, message: string) =>
      new Response(messagePage({ title, message, nonce }), { status, headers: pageHeaders(url, nonce) });
    const gone = () => page(404, "No such computer", "This computer does not exist any more.");
    const record = this.load();
    if (!record || this.deleting || record.id !== target.id) return gone();
    const secret = this.env.DESKTOP_SIGNING_KEY;
    if (!secret) return page(503, "Not configured", "The DESKTOP_SIGNING_KEY secret is not set on this Worker.");
    const verdict = await verifyDesktopToken(secret, record.id, record.generation, target.token, Math.floor(Date.now() / 1000));
    if (verdict !== "valid") {
      const title = verdict === "expired" ? "This link has expired" : "This link has ended";
      if (target.resource.type !== "page") return json({ error: { code: `link_${verdict}`, message: title } }, 403);
      return page(403, title, "Desktop links last two hours and end when the computer sleeps. Open the desktop again from later.dog.");
    }
    await this.reconcile();
    const current = this.load();
    if (!current || this.deleting) return gone();
    const awake = (current.state === "running" || current.state === "starting") && this.ctx.container?.running === true;
    switch (target.resource.type) {
      case "status":
        return json({ state: current.state, name: current.name });
      case "page": {
        if (!awake) return page(409, "The computer is asleep", "Wake it from later.dog, then open the desktop again.");
        this.markActive();
        const expiresAtMs = Number(target.token.split(".")[0]) * 1000;
        return new Response(viewerPage({ name: current.name, expiresAtMs, nonce }), { headers: pageHeaders(url, nonce) });
      }
      case "socket":
        if (!awake) return new Response("The computer is asleep.", { status: 409 });
        return this.openViewer(request, url, current.state === "starting");
    }
  }

  private async connectViewer(starting: boolean): Promise<Upstream | null> {
    return holdUpstream(this.container().getTcpPort(DESKTOP_PORT), {
      holdMs: starting ? VIEWER_HOLD_MS : 0,
      attemptMs: VIEWER_ATTEMPT_MS,
      stillWanted: () => this.load()?.state === "starting" && !this.deleting,
    });
  }

  private async openViewer(request: Request, url: URL, starting: boolean): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade.", { status: 426, headers: { upgrade: "websocket" } });
    }
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== url.origin) return new Response("Cross-origin viewers are refused.", { status: 403 });
    const connected = await this.connectViewer(starting);
    if (!connected) return new Response("The desktop did not answer.", { status: 502 });
    const { socket: upstream, first } = connected;
    const pair = new WebSocketPair();
    const [client, browser] = [pair[0], pair[1]];
    browser.binaryType = "arraybuffer";
    browser.accept();
    this.viewers.set(browser, upstream);
    this.markActive();
    browser.send(first.data);
    const drop = () => {
      if (this.viewers.delete(browser)) this.markActive();
    };
    browser.addEventListener("message", (event) => {
      this.noteViewerActivity();
      try {
        upstream.send(event.data);
      } catch {}
    });
    upstream.addEventListener("message", (event) => {
      try {
        browser.send(event.data);
      } catch {}
    });
    browser.addEventListener("close", (event) => {
      closeQuietly(upstream, event.code, event.reason);
      drop();
    });
    upstream.addEventListener("close", (event) => {
      closeQuietly(browser, event.code, event.reason);
      drop();
    });
    browser.addEventListener("error", () => {
      closeQuietly(upstream, 1011, "viewer error");
      drop();
    });
    upstream.addEventListener("error", () => {
      closeQuietly(browser, 1011, "desktop error");
      drop();
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  private closeViewers(code: number, reason: string): void {
    for (const [browser, upstream] of this.viewers) {
      closeQuietly(browser, code, reason);
      closeQuietly(upstream, 1000, reason);
    }
    this.viewers.clear();
  }

  override async alarm(): Promise<void> {
    const record = this.load();
    if (!record) return;
    if (record.retiring) {
      const removed = await this.remove().catch((error) => ({ ok: false as const, refusal: { status: 500, code: "remove_failed", message: describeError(error) } }));
      if (!removed.ok && this.load()) await this.ctx.storage.setAlarm(Date.now() + MINUTE);
      return;
    }
    try {
      if (record.builder && record.state !== "starting") await this.finishBuild({ key: record.builder.key, outcome: "failed", setupMs: 0, error: "The setup stopped before it finished." });
      else if (record.state === "starting") await this.watchStart(record.generation);
      else if (record.state === "running" && record.desktopDrawn === false) await this.awaitDesktop(record.generation);
      else if (record.state === "running") await this.watch();
      else if (record.state === "stopping") await this.sleep("idle");
    } catch (error) {
      console.error(`laterdog computers: alarm for ${record.id} failed: ${describeError(error)}`);
      if (this.load()) await this.ctx.storage.setAlarm(Date.now() + MINUTE);
    }
  }

  private async watchStart(generation: number): Promise<void> {
    this.watchingStart = true;
    try {
      await this.awaitReady(generation);
    } finally {
      this.watchingStart = false;
    }
  }

  private async recoverStart(): Promise<void> {
    const record = this.load();
    if (!record || this.deleting || record.state !== "starting" || this.watchingStart) return;
    if (Date.now() - (record.awakeSince ?? record.createdAt) > bootLimit(record) + MINUTE) {
      await this.failBoot(record.generation, START_LOST);
      return;
    }
    if ((await this.ctx.storage.getAlarm()) !== null) return;
    console.warn(`laterdog computers: ${record.id} was starting with nothing watching its start (generation ${record.generation}); watching it again`);
    await this.ctx.storage.setAlarm(Date.now() + READY_POLL_MS);
  }

  private async awaitReady(generation: number): Promise<void> {
    const container = this.container();
    const begun = this.load()?.awakeSince ?? Date.now();
    for (;;) {
      const record = this.load();
      if (!record || this.deleting || record.generation !== generation || record.state !== "starting") return;
      const elapsed = Date.now() - begun;
      if (elapsed > bootLimit(record)) return this.failBoot(generation, `The desktop did not become ready within ${bootLimit(record) / MINUTE} minutes.`);
      if (!container.running && elapsed > STOPPED_GRACE_MS) {
        return this.failBoot(generation, record.snapshot || record.kept ? "The computer stopped while restoring its snapshot." : "The computer stopped while starting.");
      }
      if (container.running && (await answersRfb(container.getTcpPort(DESKTOP_PORT)))) {
        if (record.carry && !(await this.unpackHome(record))) return;
        await this.noteStop();
        const now = Date.now();
        const ready = this.update((r) => {
          if (r.generation === generation && r.state === "starting") {
            r.state = "running";
            r.readyAt = now;
            r.lastActiveAt = now;
            if (r.lastStart?.awake) delete r.kept?.failedStarts;
            if (r.lastStart?.generation === generation) Object.assign(r.lastStart, { outcome: "ready", ms: now - begun });
          }
        });
        if (ready?.state === "running" && ready.generation === generation) {
          console.log(`laterdog computers: ${ready.id} screen answering ${now - begun} ms after start (generation ${generation}, ${startedFrom(ready)}${ready.lastStart?.restoreBytes === undefined ? "" : `, ${ready.lastStart.restoreBytes} bytes restored`})`);
          if (ready.builder) return this.runBuild(generation);
          await this.ctx.storage.setAlarm(Date.now() + READY_POLL_MS);
          await this.publish();
          await this.awaitDesktop(generation);
          await this.maintain(generation);
        }
        return;
      }
      await sleep(READY_POLL_MS);
    }
  }

  private async awaitDesktop(generation: number): Promise<void> {
    let unpaintedSince: number | undefined;
    for (;;) {
      const record = this.load();
      if (!record || this.deleting || record.generation !== generation || record.state !== "running" || record.desktopDrawn !== false) return;
      const now = Date.now();
      const readyAt = record.readyAt ?? now;
      const seen = this.ctx.container?.running ? await this.desktop() : "missing";
      if (seen === "unpainted") unpaintedSince ??= now;
      const gaveUp = seen === "missing" ? now - readyAt >= DESKTOP_GRACE_MS : seen === "unpainted" && now - unpaintedSince! >= PAINT_GRACE_MS;
      if (seen === "drawn" || gaveUp) {
        const drawn = this.update((r) => {
          if (r.generation === generation && r.state === "running") r.desktopDrawn = true;
        });
        if (drawn?.desktopDrawn) {
          const how = seen === "drawn" ? "drawn" : seen === "unpainted" ? "up but never painted" : "never drew";
          console.log(`laterdog computers: ${drawn.id} desktop ${how} ${Date.now() - (drawn.awakeSince ?? readyAt)} ms after start (generation ${generation})`);
          await this.publish();
          await this.setBrowserDefault(drawn.id);
          await this.scheduleWatch();
        }
        return;
      }
      await sleep(READY_POLL_MS);
    }
  }

  private async untilDesktop(): Promise<void> {
    for (;;) {
      const record = this.load();
      if (!record || this.deleting || record.state !== "running" || record.desktopDrawn !== false) return;
      if (Date.now() - (record.readyAt ?? Date.now()) >= DESKTOP_GRACE_MS) return;
      await sleep(READY_POLL_MS);
    }
  }

  private async quitBrowser(id: string): Promise<void> {
    try {
      const result = await this.run(["bash", "-c", QUIT_BROWSER_SCRIPT], { timeoutMs: QUIT_BROWSER_WAIT_MS + 4_000, cap: 1024, user: DOG });
      if (result.exitCode !== 0) console.warn(`laterdog computers: ${id} browser did not quit before the snapshot (exit ${result.exitCode})`);
    } catch (error) {
      console.warn(`laterdog computers: ${id} browser did not quit before the snapshot: ${describeError(error)}`);
    }
  }

  private async preSleepTrim(id: string): Promise<void> {
    try {
      const result = await within(
        this.run(["bash", "-c", PRE_SLEEP_TRIM_SCRIPT], { timeoutMs: PRE_SLEEP_TRIM_TIMEOUT_MS, cap: 4096, user: DOG, cwd: CARRY_HOME }),
        PRE_SLEEP_TRIM_TIMEOUT_MS + 12_000,
      );
      if (!result || result.timedOut) {
        console.warn(`laterdog computers: ${id} pre-sleep trim timed out after ${PRE_SLEEP_TRIM_TIMEOUT_MS} ms; continuing to snapshot`);
        return;
      }
      if (result.exitCode !== 0) {
        const detail = outputText(result.stderr).trim();
        console.warn(`laterdog computers: ${id} pre-sleep trim failed (exit ${result.exitCode}${detail ? `: ${detail.slice(-200)}` : ""}); continuing to snapshot`);
        return;
      }
      const report = parsePreSleepTrim(outputText(result.stdout));
      if (report) console.log(formatPreSleepTrimLine(id, report));
    } catch (error) {
      console.warn(`laterdog computers: ${id} pre-sleep trim failed: ${describeError(error)}; continuing to snapshot`);
    }
  }

  private async setBrowserDefault(id: string): Promise<void> {
    try {
      const result = await this.run(["bash", "-c", BROWSER_DEFAULT_SCRIPT], { timeoutMs: 5_000, cap: 1024, user: DOG });
      if (result.exitCode !== 0) console.warn(`laterdog computers: ${id} browser default not set (exit ${result.exitCode})`);
    } catch (error) {
      console.warn(`laterdog computers: ${id} browser default not set: ${describeError(error)}`);
    }
  }

  private async desktop(): Promise<"drawn" | "unpainted" | "missing"> {
    try {
      const result = await this.run(["bash", "-c", DESKTOP_SCRIPT], { timeoutMs: 5_000, cap: 1024, user: DOG });
      return desktopFromExit(result.exitCode);
    } catch {
      return "missing";
    }
  }

  private async failBoot(generation: number, why: string): Promise<void> {
    const failed = this.update((r) => {
      if (r.generation === generation && r.state === "starting") {
        r.state = "error";
        r.error = stored(why);
        if (r.environment?.restoredIn === generation) r.environment.restoreFailed = true;
        countFailedStart(r, generation);
        if (r.lastStart?.generation === generation) Object.assign(r.lastStart, { outcome: "failed", ms: Date.now() - r.lastStart.at, reason: stored(why) });
      }
    });
    if (failed?.carry && failed.generation === generation) this.abandonCarry();
    console.error(`laterdog computers: ${failed?.id} failed to boot: ${why}${startLine(failed?.lastStart)}`);
    if (this.ctx.container?.running) await this.ctx.container.destroy().catch(() => undefined);
    if (failed?.builder) return this.finishBuild({ key: failed.builder.key, outcome: "failed", setupMs: 0, error: why });
    await this.charge(true);
    await this.publish();
  }

  private async offerEnvironment(repository: string | undefined): Promise<void> {
    const record = this.load();
    if (!repository || !record || record.snapshot || record.kept || record.carry || record.builder || (record.trial && !record.fullAllowance)) return;
    if (record.environment?.repository === repository && record.environment.restoreFailed) return;
    let plan: EnvironmentPlan | undefined;
    try {
      plan = await this.planEnvironment(repository, record.registry ?? "registry");
    } catch (error) {
      console.error(`laterdog computers: ${record.id} could not look up the environment for ${repository}: ${describeError(error)}`);
      return;
    }
    const snapshot = plan?.snapshot;
    if (!plan || !snapshot) return;
    const key = plan.key;
    const image = plan.image;
    this.update((r) => {
      r.environment = { repository, key, pending: { snapshot, image } };
    });
  }

  private async planEnvironment(repository: string, registry: string): Promise<EnvironmentPlan | undefined> {
    const image = this.ctx.container?.images?.desktop;
    if (!image) return undefined;
    const plan = await placedObject(this.env.REGISTRY, registry).environmentPlan({ repository, image });
    if (plan.decision.build && plan.script !== undefined) {
      const job: BuildJob = { key: plan.key, repository, script: plan.script, registry, image };
      try {
        const started = await placedObject(this.env.COMPUTER, builderName(registry, plan.key)).buildEnvironment(job);
        if (!started.ok) console.error(`laterdog computers: the environment for ${repository} could not start building: ${started.refusal.message}`);
      } catch (error) {
        console.error(`laterdog computers: the environment for ${repository} could not start building: ${describeError(error)}`);
        await placedObject(this.env.REGISTRY, registry)
          .environmentBuilt({ key: plan.key, outcome: "failed", setupMs: 0, error: describeError(error) })
          .catch(() => undefined);
      }
    }
    return plan;
  }

  private async runBuild(generation: number): Promise<void> {
    const record = this.load();
    const job = record?.builder;
    if (!record || !job || record.generation !== generation) return;
    await this.ctx.storage.setAlarm(Date.now() + BUILD_STUCK_MS);
    const env = { ...DOG_ENV, ...environmentEnv(job.repository, await setupRunKey(job.repository)) };
    const started = Date.now();
    let report: BuildReport;
    try {
      const setup = await this.run(["bash", "-lc", setupCommand(job.script)], { timeoutMs: SETUP_BUDGET_MS, cap: 64 * 1024, user: DOG, cwd: DOG_HOME, env });
      const setupMs = Date.now() - started;
      if (setup.timedOut || setupMs > SETUP_BUDGET_MS) {
        report = { key: job.key, outcome: "uncached", setupMs, error: `The setup took longer than ${SETUP_BUDGET_MS / MINUTE} minutes, so it was not saved. Each computer sets this repository up itself.` };
      } else if (setup.exitCode !== 0) {
        const tail = (outputText(setup.stderr).trim() || outputText(setup.stdout).trim()).slice(-600);
        report = { key: job.key, outcome: "failed", setupMs, error: `The setup failed (exit ${setup.exitCode})${tail ? `: ${tail}` : "."}` };
      } else {
        await this.run(["bash", "-lc", REGISTER_SCRIPT], { timeoutMs: 60_000, cap: 4096, user: DOG, cwd: DOG_HOME, env });
        await this.quitBrowser(record.id);
        await this.run(["sync"], { timeoutMs: 30_000, cap: 1024 }).catch(() => undefined);
        const snapshot = await this.container().snapshotContainer({ name: job.key });
        report = { key: job.key, outcome: "ready", setupMs, snapshot: { id: snapshot.id, size: snapshot.size, ...(snapshot.name ? { name: snapshot.name } : {}) } };
      }
    } catch (error) {
      report = { key: job.key, outcome: "failed", setupMs: Date.now() - started, error: describeError(error) };
    }
    await this.finishBuild(report);
  }

  private async finishBuild(report: BuildReport): Promise<void> {
    const record = this.load();
    const job = record?.builder;
    if (!record || !job) return;
    try {
      await placedObject(this.env.REGISTRY, job.registry).environmentBuilt(report);
    } catch (error) {
      console.error(`laterdog computers: the environment ${job.key} could not be recorded: ${describeError(error)}`);
    }
    console.log(`laterdog computers: environment ${job.key} for ${job.repository}: ${report.outcome} after ${report.setupMs} ms of setup${report.error ? ` (${report.error})` : ""}`);
    if (this.ctx.container?.running) await this.ctx.container.destroy().catch(() => undefined);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  private async maintain(generation: number): Promise<void> {
    const record = this.load();
    const environment = record?.environment;
    if (!record || !environment || record.generation !== generation || record.state !== "running" || !this.ctx.container?.running) return;
    const started = Date.now();
    this.inFlight += 1;
    try {
      const env = { ...DOG_ENV, ...environmentEnv(environment.repository, await setupRunKey(environment.repository)) };
      const result = await this.run(["bash", "-lc", MAINTENANCE_SCRIPT], { timeoutMs: MAINTENANCE_TIMEOUT_MS, cap: 4096, user: DOG, cwd: DOG_HOME, env });
      const seen: Maintenance = maintenanceFrom(outputText(result.stdout)) ?? { fetched: "no", installed: result.timedOut ? "failed" : "no" };
      const ms = Date.now() - started;
      this.update((r) => {
        if (r.generation === generation) r.maintenance = { ...seen, at: Date.now(), ms, exitCode: result.exitCode };
      });
      console.log(`laterdog computers: ${record.id} maintained ${environment.repository} in ${ms} ms (fetched ${seen.fetched}, installed ${seen.installed})`);
    } catch (error) {
      console.warn(`laterdog computers: ${record.id} maintenance of ${environment.repository} failed: ${describeError(error)}`);
    } finally {
      this.inFlight -= 1;
    }
    await this.publish();
  }

  private async watch(): Promise<void> {
    if (await this.reconcile()) return;
    await this.charge();
    await this.refreshBudget();
    const record = this.load();
    if (!record || record.state !== "running") return;
    if (record.kind === TASK_KIND && record.retireFailures && this.inFlight === 0 && this.engineStreams === 0 && this.viewers.size === 0 && Date.now() - record.lastActiveAt >= (record.idleMinutes ?? 5) * MINUTE) {
      await this.retire("idle");
      return;
    }
    const decision = this.idleDecision(record);
    if (!decision.sleep) {
      if (!(await this.keepDisk(record.generation, false))) return;
      const next = this.nextKeepAt(false);
      await this.ctx.storage.setAlarm(next === undefined ? decision.checkAt : Math.min(decision.checkAt, Math.max(next, Date.now() + MINUTE)));
      return;
    }
    const budgetEndsAt = record.budgetEndsAt ?? Infinity;
    if (decision.reason !== "budget" && hasDurableJobs(record) && Date.now() < budgetEndsAt && await this.hasDetachedJob()) {
      if (!(await this.detachedJobWaitsOnNothing(record))) {
        if (await this.keepDisk(record.generation, true)) await this.ctx.storage.setAlarm(Math.min(Date.now() + MINUTE, budgetEndsAt));
        return;
      }
      console.log(`laterdog computers: ${record.id} sleeps with a background job still running: the computer did almost nothing for ${Math.round(QUIET_LIMIT_MS / 3_600_000)} h and nobody asked it anything`);
    }
    console.log(`laterdog computers: ${record.id} is going to sleep (${decision.reason})`);
    const slept = await this.sleep(decision.reason);
    if (slept.ok) return;
    const overdue = decision.reason === "budget" && Date.now() - (record.budgetEndsAt ?? Date.now()) >= BUDGET_GRACE_MS;
    if (overdue) await this.stopUnsaved(timeWords(Boolean(record.fullAllowance)).unsaved);
    else if (await this.keepDisk(record.generation, false)) await this.ctx.storage.setAlarm(Date.now() + 5 * MINUTE);
  }

  private nextKeepAt(job: boolean): number | undefined {
    const record = this.load();
    if (!record || record.state !== "running" || record.carry || record.builder || record.kind === TASK_KIND) return undefined;
    const since = Math.max(record.readyAt ?? record.awakeSince ?? record.createdAt, record.snapshotAt ?? 0, record.keptTriedAt ?? 0);
    return keepAt({ lastActiveAt: record.lastActiveAt, since, inFlight: this.inFlight + this.engineStreams, job });
  }

  private keepDue(job: boolean): boolean {
    const at = this.nextKeepAt(job);
    return at !== undefined && at <= Date.now() && this.ctx.container?.running === true;
  }

  private async keepDisk(generation: number, job: boolean): Promise<boolean> {
    if (this.keepDue(job)) {
      await this.serially(async () => {
        if (!this.keepDue(job)) return;
        const started = Date.now();
        const record = this.update((r) => {
          r.keptTriedAt = started;
        })!;
        try {
          await this.run(["sync"], { timeoutMs: 30_000, cap: 1024 }).catch(() => undefined);
          const snapshot = await within(this.container().snapshotContainer({ name: `${record.id}-g${record.generation}-awake` }), KEEP_LIMIT_MS);
          if (!snapshot) throw new Error("it ran past its time limit");
          this.update((r) => {
            r.kept = { id: snapshot.id, size: snapshot.size, ...(snapshot.name ? { name: snapshot.name } : {}), at: started };
          });
          console.log(`laterdog computers: ${record.id} saved its disk while awake: snapshot ${snapshot.id} of ${snapshot.size} bytes took ${Date.now() - started} ms`);
        } catch (error) {
          console.warn(`laterdog computers: ${record.id} could not save its disk while awake: ${describeError(error)}`);
        }
      });
    }
    const after = this.load();
    return (after?.state === "running" || after?.state === "stopping") && after.generation === generation;
  }

  private async noteStop(): Promise<void> {
    const record = this.load();
    if (!record?.stop?.note || record.builder) return;
    const written = await this.run(["bash", "-c", STOP_NOTE_SCRIPT, "laterdog-stopped", stopNoteName(record.stop.at), record.stop.note], { timeoutMs: 15_000, cap: 1024, user: DOG, cwd: DOG_HOME }).then(
      (result) => (result.exitCode === 0 ? undefined : `exit ${result.exitCode}`),
      (error: unknown) => describeError(error),
    );
    if (written !== undefined) console.warn(`laterdog computers: ${record.id} could not leave the note about its stop: ${written}`);
    this.update((r) => {
      if (written === undefined) delete r.stop;
      else if (r.stop) r.stop.settled = true;
    });
  }

  private async detachedJobWaitsOnNothing(record: ComputerRecord): Promise<boolean> {
    const now = Date.now();
    const load = now - record.lastActiveAt < QUIET_LIMIT_MS ? null : await this.recentLoad();
    if (load === null || load >= JOB_IDLE_LOAD) {
      if (record.jobQuietSince !== undefined) this.update((r) => { delete r.jobQuietSince; });
      return false;
    }
    if (record.jobQuietSince === undefined) {
      this.update((r) => { r.jobQuietSince = now; });
      return false;
    }
    return now - record.jobQuietSince >= QUIET_LIMIT_MS;
  }

  private async recentLoad(): Promise<number | null> {
    try {
      const result = await this.run(["cat", "/proc/loadavg"], { user: DOG, cwd: DOG_HOME, timeoutMs: 10_000, cap: 128 });
      const load = Number(outputText(result.stdout).trim().split(/\s+/)[2]);
      return result.exitCode === 0 && Number.isFinite(load) ? load : null;
    } catch {
      return null;
    }
  }

  private async hasDetachedJob(): Promise<boolean> {
    try {
      const result = await this.run(["python3", "-c", DETACHED_JOB_PROBE], { user: DOG, cwd: DOG_HOME, timeoutMs: 10_000, cap: 64 });
      if (result.exitCode === 0) return outputText(result.stdout).trim() === "running";
      throw new Error(`exit ${result.exitCode}`);
    } catch (error) {
      console.warn(`laterdog computers: will recheck detached jobs before sleeping: ${describeError(error)}`);
      return true;
    }
  }

  private idleDecision(record: ComputerRecord) {
    return decideIdle({
      ...this.policyFor(record),
      now: Date.now(),
      lastActiveAt: record.lastActiveAt,
      awakeSince: record.awakeSince ?? record.lastActiveAt,
      viewers: this.viewers.size,
      inFlight: this.inFlight,
      engineRunning: this.engineStreams > 0,
      ...(record.budgetEndsAt === undefined ? {} : { budgetEndsAt: record.budgetEndsAt }),
    });
  }

  private policyFor(record: ComputerRecord | undefined): IdlePolicy {
    if (record?.kind === TASK_KIND) return { idleSleepMs: (record.idleMinutes ?? 5) * MINUTE + TASK_BACKSTOP_MS, maxAwakeMs: TASK_MAX_AWAKE_MS };
    return record?.trial && !record.fullAllowance ? this.trialIdle : this.policy;
  }

  private async scheduleWatch(): Promise<void> {
    const record = this.load();
    if (!record || record.state !== "running") return;
    const decision = this.idleDecision(record);
    await this.ctx.storage.setAlarm(decision.sleep ? Date.now() : decision.checkAt);
  }

  private async reconcile(): Promise<boolean> {
    await this.recoverStart();
    const record = this.load();
    if (!record || this.deleting || this.replacing || record.state !== "running" || this.ctx.container?.running) return false;
    this.update((r) => {
      r.state = "error";
      r.stop = { at: Date.now() };
      r.error = awakeSave(r)
        ? "The computer stopped unexpectedly. It comes back from its last save; changes after that are gone."
        : "The computer stopped unexpectedly, so changes since it last went to sleep are gone.";
    });
    this.closeViewers(4003, "The computer stopped.");
    console.error(`laterdog computers: ${record.id} stopped unexpectedly`);
    await this.charge(true);
    await this.publish();
    return true;
  }

  private async budget(): Promise<Result<number | undefined>> {
    const record = this.load();
    if (!record?.trial) return ok(undefined);
    await this.charge(true);
    const words = timeWords(Boolean(record.fullAllowance));
    let left: number | null;
    try {
      left = await trials(this.env).budgetLeft(record.trial);
    } catch (error) {
      console.error(`laterdog computers: ${record.id} could not read its trial: ${describeError(error)}`);
      return fail(503, "trial_unavailable", words.unread);
    }
    if (left === null) return fail(409, "trial_ended", words.ended);
    const usable = left - (this.load()?.unchargedMs ?? 0);
    if (usable < MINUTE) return fail(409, "trial_used_up", words.spent);
    return ok(usable);
  }

  private async refreshBudget(): Promise<void> {
    const record = this.load();
    if (!record?.trial || record.budgetEndsAt === undefined) return;
    let left: number | null;
    try {
      left = await trials(this.env).budgetLeft(record.trial);
    } catch (error) {
      console.error(`laterdog computers: ${record.id} could not re-read its trial: ${describeError(error)}`);
      return;
    }
    const now = Date.now();
    const usable = (left ?? 0) - (record.unchargedMs ?? 0);
    this.update((r) => {
      if (r.budgetEndsAt === undefined) return;
      r.budgetEndsAt = usable > 0 ? now + usable : Math.min(r.budgetEndsAt, now);
    });
  }

  private async recordRunningCost(stop: boolean): Promise<void> {
    const now = Date.now();
    let seconds = 0;
    let instance: SizeInstance | undefined;
    const record = this.update((r) => {
      if (r.meteredUntil === undefined) return;
      const ms = Math.max(0, now - r.meteredUntil);
      seconds = stop ? Math.round(ms / 1000) : Math.floor(ms / 1000);
      instance = r.activeInstance ?? SIZES[r.size];
      if (stop) {
        delete r.meteredUntil;
        delete r.activeInstance;
      } else {
        r.meteredUntil += seconds * 1000;
      }
    });
    const spend = record && instance ? machineSpend(seconds, instance, 0) : null;
    if (!record || !spend) return;
    try {
      await trials(this.env).recordPersonSpend({ person: record.trial ? trialListing(record.trial) : OWNER_BOX, spend });
    } catch (error) {
      console.error(`laterdog computers: ${record.id} could not record its running cost: ${describeError(error)}`);
    }
  }

  private async charge(stop = false): Promise<void> {
    await this.recordRunningCost(stop);
    if (!this.load()?.trial) return;
    const now = Date.now();
    let ms = 0;
    const record = this.update((r) => {
      if (r.chargedUntil !== undefined) {
        ms = Math.max(0, now - r.chargedUntil);
        r.chargedUntil = now;
      }
      ms += r.unchargedMs ?? 0;
      delete r.unchargedMs;
      if (stop) {
        delete r.chargedUntil;
        delete r.budgetEndsAt;
      }
    })!;
    if (ms <= 0) return;
    try {
      await trials(this.env).charge(record.trial!, ms);
    } catch (error) {
      this.update((r) => {
        r.unchargedMs = (r.unchargedMs ?? 0) + ms;
      });
      console.error(`laterdog computers: ${record.id} could not charge its trial: ${describeError(error)}`);
    }
  }

  private async replacingContainer<T>(work: () => Promise<T>): Promise<T> {
    this.replacing = true;
    try {
      return await work();
    } finally {
      this.replacing = false;
    }
  }

  private async stopUnsaved(why: string): Promise<void> {
    await this.serially(async () => {
      this.closeViewers(4001, "The computer was stopped.");
      const stopped = await this.replacingContainer(async () => {
        if (this.ctx.container?.running) await this.ctx.container.destroy().catch(() => undefined);
        await this.charge(true);
        return this.update((r) => {
          r.state = "error";
          r.error = stored(why);
          r.stop = { at: Date.now() };
          delete r.awakeSince;
        });
      });
      if (!stopped) return;
      console.error(`laterdog computers: ${stopped.id} stopped without a snapshot: ${why}`);
      await this.ctx.storage.deleteAlarm();
      await this.publish();
    });
  }

  private async boot(): Promise<Result<void>> {
    const container = this.container();
    if (container.running) {
      await container.destroy().catch((error) => console.error(`laterdog computers: clearing the old container failed: ${describeError(error)}`));
    }
    const budget = await this.budget();
    if (!budget.ok) {
      const stopped = this.update((r) => {
        if (r.state !== "running" && r.state !== "starting") return;
        r.state = "sleeping";
        delete r.awakeSince;
      });
      if (stopped?.state === "sleeping") {
        await this.ctx.storage.deleteAlarm();
        await this.publish();
      }
      return budget;
    }
    const now = Date.now();
    let instance!: ReturnType<typeof containerInstance>;
    const record = this.update((r) => {
      instance = containerInstance(r.size);
      r.activeInstance = instance;
      r.generation += 1;
      r.state = "starting";
      r.desktopDrawn = false;
      delete r.readyAt;
      r.awakeSince = now;
      r.lastActiveAt = now;
      delete r.jobQuietSince;
      r.meteredUntil = now;
      delete r.error;
      if (budget.value !== undefined) {
        r.budgetEndsAt = now + budget.value;
        r.chargedUntil = now;
      }
      const kept = awakeSave(r);
      const resume = kept ?? r.snapshot;
      const from = resume ? "snapshot" : r.environment?.pending ? "environment" : "image";
      const last = r.lastStart;
      const slow = (last?.ms ?? 0) >= BOOT_TIMEOUT_MS && !(last?.patient && last.outcome === "failed");
      if (slow && !r.trial) r.bootWaitMs = PATIENT_BOOT_MS;
      r.lastStart = {
        at: now,
        generation: r.generation,
        from,
        ...(kept ? { awake: true as const } : {}),
        ...(r.bootWaitMs ? { patient: true as const } : {}),
        ...(resume ? { restoreBytes: resume.size } : {}),
        outcome: "starting",
      };
      if (r.carry) delete r.stop;
      else if (r.stop && !r.stop.settled) {
        r.stop.note = stopNote(r.stop.at, kept ? { from: "awake", at: kept.at } : from === "snapshot" ? { from: "sleep", at: r.snapshotAt } : { from });
      }
    })!;
    const common = {
      enableInternet: true,
      instance,
      env: { LATERDOG_COMPUTER_ID: record.id, ...(this.env.DESKTOP_TREE === "true" ? { LATERDOG_DESKTOP_TREE: "true" } : {}) },
      labels: { computer: record.id, generation: String(record.generation) },
    };
    const kept = record.lastStart?.awake ? record.kept : undefined;
    const resume = kept ?? record.snapshot;
    const pending = resume ? undefined : record.environment?.pending;
    try {
      if (resume) {
        container.start({ ...common, containerSnapshot: { id: resume.id } });
      } else if (pending) {
        container.start({ ...common, containerSnapshot: { id: pending.snapshot.id } });
        this.update((r) => {
          r.image = pending.image;
          if (!r.environment) return;
          delete r.environment.pending;
          r.environment.restoredFrom = pending.snapshot.id;
          r.environment.restoredIn = r.generation;
        });
        await placedObject(this.env.REGISTRY, record.registry ?? "registry")
          .environmentRestored(record.environment!.key)
          .catch((error) => console.error(`laterdog computers: ${record.id} could not note its environment restore: ${describeError(error)}`));
      } else {
        const image = record.kind === TASK_KIND ? (container.images.task ?? container.images.desktop) : container.images.desktop;
        if (!image) throw new Error(`No "${record.kind === TASK_KIND ? "task" : "desktop"}" image is configured for this Worker.`);
        container.start({ ...common, image });
        this.update((r) => {
          r.image = image;
        });
      }
    } catch (error) {
      const why = `The computer could not start: ${describeError(error)}`;
      const failed = this.update((r) => {
        r.state = "error";
        r.error = stored(why);
        countFailedStart(r, r.generation);
        if (r.lastStart?.generation === r.generation) Object.assign(r.lastStart, { outcome: "failed", ms: Date.now() - r.lastStart.at, reason: stored(why) });
      });
      console.error(`laterdog computers: ${record.id} failed to boot: ${why}${startLine(failed?.lastStart)}`);
      await this.charge(true);
      await this.publish();
      return fail(502, "start_failed", why);
    }
    try {
      await container.setInactivityTimeout(inactivityTimeoutMs(this.policyFor(record)));
    } catch (error) {
      console.error(`laterdog computers: ${record.id} could not set the inactivity timeout: ${describeError(error)}`);
    }
    console.log(
      `laterdog computers: ${record.id} starting (generation ${record.generation}, ${describeInstance(instance)}, ${resume ? `${kept ? "awake save" : "snapshot"} ${resume.id} of ${resume.size} bytes` : pending ? `environment ${record.environment!.key}` : "fresh image"}); running=${container.running}`,
    );
    await this.ctx.storage.setAlarm(Date.now() + READY_POLL_MS);
    await this.publish();
    return ok(undefined);
  }

  private withAllowance(found: ComputerRecord, input: { fullAllowance?: boolean }): ComputerRecord {
    if (input.fullAllowance === undefined || input.fullAllowance === Boolean(found.fullAllowance)) return found;
    return this.update((r) => { if (input.fullAllowance) r.fullAllowance = true; else delete r.fullAllowance; })!;
  }

  private async packHome(): Promise<{ ok: true; parts: number; bytes: number } | { ok: false; parts: number; tooLarge: boolean; why: string }> {
    const child = await this.container().exec(["timeout", "--kill-after=5", `${CARRY_TIMEOUT_MS / 1000}s`, "bash", "-c", PACK_SCRIPT], { env: DOG_ENV, cwd: CARRY_HOME });
    const exit = child.exitCode;
    exit.catch(() => undefined);
    const stderr = collect(child.stderr as ReadableStream<Uint8Array> | null, 4096);
    let parts = 0;
    try {
      const stored = await storeParts(child.stdout as ReadableStream<Uint8Array> | null, (key, part) => {
        parts += 1;
        this.ctx.storage.kv.put(key, part);
      });
      if (!stored.ok) {
        try { child.kill(9); } catch {}
        return { ok: false, parts, tooLarge: true, why: "too large" };
      }
      const code = (await within(exit, CARRY_TIMEOUT_MS + 10_000)) ?? -1;
      if (code !== 0) return { ok: false, parts, tooLarge: false, why: outputText(await stderr.settle(2_000)).trim() || `exit ${code}` };
      return { ok: true, parts: stored.parts, bytes: stored.bytes };
    } catch (error) {
      return { ok: false, parts, tooLarge: false, why: describeError(error) };
    }
  }

  private async unpackHome(record: ComputerRecord): Promise<boolean> {
    const carry = record.carry!;
    let why: string | undefined;
    try {
      const child = await this.container().exec(["timeout", "--kill-after=5", `${CARRY_TIMEOUT_MS / 1000}s`, "bash", "-c", UNPACK_SCRIPT], {
        env: DOG_ENV,
        cwd: CARRY_HOME,
        stdin: partsStream(carry.parts, (key) => this.ctx.storage.kv.get<Uint8Array>(key)),
      });
      const stderr = collect(child.stderr as ReadableStream<Uint8Array> | null, 4096);
      const code = (await within(child.exitCode, CARRY_TIMEOUT_MS + 10_000)) ?? -1;
      if (code !== 0) why = outputText(await stderr.settle(2_000)).trim() || `exit ${code}`;
    } catch (error) {
      why = describeError(error);
    }
    if (why === undefined) {
      await this.run(["sync"], { timeoutMs: 30_000, cap: 1024 }).catch(() => undefined);
      try {
        const after = await this.container().snapshotContainer({ name: `${record.id}-g${record.generation}-after-update` });
        const kept = this.update((r) => {
          if (r.generation !== record.generation || !r.carry) return;
          r.snapshot = { id: after.id, size: after.size, ...(after.name ? { name: after.name } : {}) };
          r.snapshotAt = Date.now();
          delete r.kept;
          delete r.carry;
        });
        if (kept?.generation !== record.generation || kept.carry) return false;
      } catch (error) {
        why = `the updated computer could not be saved: ${describeError(error)}`;
      }
    }
    if (why === undefined) {
      this.dropCarry(carry.parts);
      console.log(`laterdog computers: ${record.id} brought ${carry.bytes} bytes of files to the current image and saved it`);
      return true;
    }
    console.error(`laterdog computers: ${record.id} could not bring its files to the current image, so it goes back to how it was: ${why}`);
    await this.serially(async () => {
      const current = this.load();
      if (!current || this.deleting || current.generation !== record.generation || !current.carry) return;
      await this.container().destroy().catch(() => undefined);
      this.abandonCarry();
      await this.boot();
    });
    return false;
  }

  private abandonCarry(): void {
    const record = this.load();
    if (!record?.carry) return;
    const carry = record.carry;
    this.dropCarry(carry.parts);
    this.update((r) => {
      if (carry.from) r.snapshot = carry.from;
      delete r.carry;
    });
  }

  private dropCarry(parts: number): void {
    for (let index = 0; index < parts; index++) this.ctx.storage.kv.delete(carryPartKey(index));
  }

  private async using<T>(work: (record: ComputerRecord) => Promise<Result<T>>, options: { whileStarting?: boolean } = {}): Promise<Result<T>> {
    const record = this.load();
    if (!record || this.deleting) return notFound();
    const usable = record.state === "running" || (options.whileStarting === true && record.state === "starting");
    if (!usable || !this.ctx.container?.running) {
      await this.reconcile();
      const current = this.load() ?? record;
      const hint = current.state === "starting" ? "it is still starting; try again shortly" : `it is ${current.state}; wake it first`;
      return fail(409, "asleep", `The computer is not running (${hint}).`);
    }
    this.inFlight += 1;
    this.markActive();
    try {
      return await work(record);
    } catch (error) {
      await this.reconcile();
      const after = this.load()?.state;
      if (after !== "running" && !(options.whileStarting === true && after === "starting")) return fail(409, "asleep", STOPPED_MIDWAY);
      console.error(`laterdog computers: ${record.id} operation failed: ${describeError(error)}`);
      return fail(502, "container_error", describeError(error));
    } finally {
      this.inFlight -= 1;
      this.markActive();
      if (Date.now() - this.lastPublished > MINUTE) await this.publish();
    }
  }

  private async flushWorkFolders(): Promise<void> {
    const script = 'set -u; d=/home/dog/.laterdog-engine/work-folders; if test -d "$d" && compgen -G "$d/*/grant.json" >/dev/null; then if test -x "$d/helper-native" && ! test -e "$d/helper-native.off"; then "$d/helper-native" flush-all; c=$?; if test $c -le 1; then exit $c; fi; echo "folder tool stopped with exit $c; this save runs on node" >&2; fi; exec node "$d/helper.mjs" flush-all; fi';
    const child = await this.container().exec(["bash", "-c", script], {env:DOG_ENV,user:DOG,cwd:DOG_HOME});
    const stdout = collect(child.stdout as ReadableStream<Uint8Array> | null, 1024);
    let activeAt = Date.now();
    const progress = (child.stderr as ReadableStream<Uint8Array> | null)?.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({transform(chunk,controller){activeAt=Date.now();const said=withoutFolderProgress(chunk);if(said)controller.enqueue(said);}}));
    const stderr = collect(progress, 4096);
    const exit = child.exitCode;
    const stallMs = 3 * MINUTE;
    const giveUpAt = Date.now() + FOLDER_FLUSH_LIMIT_MS;
    let code: number | undefined;
    while (code === undefined) {
      const left = Math.min(activeAt + stallMs, giveUpAt) - Date.now();
      if (left <= 0) {
        try {child.kill(9);} catch {}
        throw new Error(Date.now() >= giveUpAt ? "The assigned working folder save ran past its time limit before sleep" : "The assigned working folder stopped making progress before sleep");
      }
      code = await within(exit,left);
    }
    const [, said] = await Promise.all([stdout.settle(2_000),stderr.settle(2_000)]);
    const told = outputText(said).trim();
    if (code !== 0) throw new Error(`The assigned working folder could not be committed to durable storage${told ? `: ${told.slice(-600)}` : ""}`);
    if (told) console.warn(`laterdog computers: ${this.load()?.id ?? "computer"} folder save: ${told.slice(-600)}`);
  }

  private async run(argv: string[], options: RunOptions): Promise<RunResult> {
    const started = Date.now();
    const child = await this.container().exec(["timeout", "--kill-after=5", `${(options.timeoutMs / 1000).toFixed(3)}s`, ...argv], {
      env: options.env ?? DOG_ENV,
      ...(options.user ? { user: options.user } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.stdin ? { stdin: options.stdin } : {}),
    });
    let exited = false;
    const exit = child.exitCode.finally(() => {
      exited = true;
    });
    exit.catch(() => undefined);
    const stdout = collect(child.stdout as ReadableStream<Uint8Array> | null, options.cap);
    const stderr = collect(child.stderr as ReadableStream<Uint8Array> | null, EXEC_OUTPUT_CAP);
    let exitCode = await within(exit, options.timeoutMs + 10_000);
    if (exitCode === undefined) {
      if (!exited) {
        try {
          child.kill(9);
        } catch {}
      }
      exitCode = (await within(exit, 5_000)) ?? -1;
    }
    const [out, err] = await Promise.all([stdout.settle(2_000), stderr.settle(2_000)]);
    return { exitCode, stdout: out, stderr: err, timedOut: (exitCode === 124 || exitCode === 137) && Date.now() - started >= options.timeoutMs };
  }

  private container(): Container {
    const container = this.ctx.container;
    if (!container) throw new Error("This Durable Object has no container; check the containers entry in wrangler.jsonc.");
    return container;
  }

  private load(): ComputerRecord | undefined {
    return this.ctx.storage.kv.get<ComputerRecord>(RECORD);
  }

  private save(record: ComputerRecord): void {
    this.ctx.storage.kv.put(RECORD, record);
  }

  private update(mutate: (record: ComputerRecord) => void): ComputerRecord | undefined {
    const record = this.load();
    if (!record) return undefined;
    mutate(record);
    this.save(record);
    return record;
  }

  private markActive(): ComputerRecord | undefined {
    const now = Date.now();
    this.lastActivityWrite = now;
    return this.update((r) => {
      r.lastActiveAt = now;
    });
  }

  private noteViewerActivity(): void {
    if (Date.now() - this.lastActivityWrite >= ACTIVITY_WRITE_MS) this.markActive();
  }

  private serially<T>(work: () => Promise<T>): Promise<T> {
    const next = this.lifecycle.then(work, work);
    this.lifecycle = next.catch(() => undefined);
    return next;
  }

  private async publish(): Promise<void> {
    const record = this.load();
    if (!record) return;
    this.lastPublished = Date.now();
    try {
      await placedObject(this.env.REGISTRY, record.registry ?? "registry").update(view(record));
    } catch (error) {
      console.error(`laterdog computers: registry update for ${record.id} failed: ${describeError(error)}`);
    }
  }
}
