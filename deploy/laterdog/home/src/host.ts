import type { ReverseRequest } from "./work-folder-reverse.ts";
import { WorkFolderCutover, cutoverMutable, type CutoverRequest } from "./work-folder-cutover.ts";
import { workFolderCensus, type FolderCensusRequest } from "./work-folder-census.ts";
import { handleWorkFolderPlacement, previousBackupVerification, workFolderControlPath } from "./work-folder-placement.ts";
import { handleWorkFolder } from "./work-folder-store.ts";
import { WORK_FOLDER_ROUTE } from "../../../../shared/work-folder-store.ts";
import { Container } from "@cloudflare/containers";
import type { DurableObject } from "cloudflare:workers";
import { parseActivity, restartCutsWork, signedActivityRequest, sleepDecision, type HomeActivity } from "./activity.ts";
import { clearToRestart, personActs, settingsFingerprint, settingsWaiting } from "./settings-restart.ts";
import { grantRequest, granted, includedKeyDue, includedName, ownerAccount } from "./included.ts";
import { hex, randomToken, sha256 } from "./encoding.ts";
import { bootstrapSecret, type HomeIdentity } from "./identity.ts";
import { parsePairingGrant, signedPairingRequest, type PairingGrant } from "./pairing.ts";
import { handleOwnerEmail, type OwnerMail } from "./email.ts";
import { GOOGLE_HOST, handleGoogle, type GoogleAccounts } from "./google.ts";
import { composioEnvironment, composioRoute, installComposioHome, type ComposioHomes } from "./composio.ts";
import { Handover, type HandoverPeer, type HomeStanding } from "./handover.ts";
import type { MachineContext, MachineWait } from "./machine-host.ts";
import { cloudHomeListed, mutationHost } from "./home-routing.ts";
import { mergedTimes, mergedById, type HandoverReport, type PortableHome } from "./home-move.ts";
import { homeNamespace, largeHomeAccounts, otherSize, type HomeSize } from "./size.ts";
import { liveStatusKey, type LiveStatusKeyEnv } from "./live-status.ts";
import { fetchThroughRestart } from "./connect-retry.ts";
import { authorizedState, EMAIL_HOST, forgetHomeState, handleState, STATE_HOST, stateOwner } from "./state.ts";
import { devCodeOn, handleDevCode } from "./dev-code.ts";
import { alwaysOn, KEEP_UP_EVERY_S, personSleepAfter, RESTART_AFTER_STOP_S } from "./always-on.ts";
import { afterCheck, ANSWER_CHECK_TIMEOUT_MS, answeredWithin, awaitingFirstAnswer, NOT_ANSWERED_YET, stuckLine, within, type AnswerRecord } from "./hang-watch.ts";
import {
  answerHeldQueueAsk, DESK_KEPT_MS, DESK_SAVE_EVERY_MS, deliveryOutcome, deskAnswerWithQueue, deskKey, deskKind, deskLimit, deskPrefix, deskSend, droppedStillKept, forgetScope, heldAnswersAnswer, heldAnswersAsk, heldForSameCard, heldQueueAsk, sameCardReceipt, heldSendsAnswer, heldSendsAsk, queuedReceipt, queuedSend, sendIdOf, withoutDropped,
  refusedSend, saveAnswer, savable, savedAnswer, withDropped, withQueued, type DeskBucket, type DeskKind, type DroppedSend, type QueuedSend,
} from "./desk.ts";
import { isBackground, startFailure, wakeResponse, type HomeWake } from "./waking.ts";
import { answerable, answerOnDesk, deskConversation, deskReplyHeaders, parseBrain, sentText, signedBrainRequest, type DeskBrain, type DeskDog } from "./desk-answer.ts";
import {
  DESK_PING_EVERY_TICKS, DESK_STREAM_TICK_MS, deskEvents, deskFrame, deskHello, deskPing, deskReplyId, deskReplyLine, deskRuntime, deskStreamResponse,
  deskUserLine, type DeskStream,
} from "./desk-stream.ts";
import {
  hookAccepted,
  remember,
  remembered,
  seenLongAgo,
  sessionCheck,
  sessionCheckOutcome,
  type CheckOutcome,
  wakeCredential,
  wakeGuard,
  wakerKey,
  type WakeCredential,
  type Wakers,
} from "./wake-guard.ts";
import { objectIdFor, placedObject, reportPlacement } from "../../../../shared/placement.ts";

export const HOME_PORT = 8080;
const RECORD_KEY = "home";
const SLOW_SETUP_MS = 3 * 60_000;
export const BOOT_PORT_TIMEOUT_MS = 20 * 60_000;
export const HOME_READ_TIMEOUT_MS = 30_000;
export const DELIVERY_WAIT_MS = 30_000;
export const STOP_GRACE_MS = 5 * 60_000;
export const PAIR_WAKE_WAIT_MS = 15_000;
const BUSY_MEMORY_MS = 10_000;
const STARTED_KEY = "started-included-key";
const STARTED_SETTINGS_KEY = "started-settings";
const STANDING_KEY = "standing";
const REMOVED_KEY = "removed";
const REMOVED = "This home was removed.";
const WAKERS_KEY = "wakers";
const OUTBOX_KEY = "desk-outbox";
const DROPPED_KEY = "desk-dropped";
const DESK_DEVICES_KEY = "desk-devices";
const OWNER_KEYS_KEY = "owner-keys";
const DESK_DEVICES_KEPT = 50;
const DESK_RETRY_S = 5;
const DESK_GIVE_UP_MS = 60 * 60 * 1000;
const BRAIN_KEY = "desk-brain";
const BRAIN_REFRESH_MS = 5 * 60 * 1000;
const PAIRING_OPEN_KEY = "pairing-open-until";
const STATE_ROUTE_DEV_CODE_KEY = "state-route-machine-and-dev-code";
const GOOGLE_ROUTE_KEY = "google-route";
const COMPOSIO_ROUTE_KEY = "composio-route";
const ANSWER_KEY = "answering";
const KEEP_UP_DUE_KEY = "keep-up-due";
const REFUSED_KEPT = 256;
const CHECKS_AT_ONCE = 4;
export const PERSON_SLEEP_AFTER = "30m";
export const ROUTINE_SLEEP_AFTER = "15m";
export const MAINTAIN_EVERY_S = 6 * 60 * 60;

export type HomeState = "setting_up" | "ready" | "failed";
export type SetupStep = "reserving" | "storage" | "starting" | "checking";

export interface HomeActivityReport {
  machineId: string;
  running: boolean;
  busy: boolean | null;
  why?: string;
}

export interface HomeSummary {
  state: HomeState;
  origin: string;
  setup?: { step: SetupStep; slow?: true };
}

export interface HomeRecord extends HomeIdentity {
  createdAt: number;
  stateToken: string;
  emailToken?: string;
  googleToken?: string;
  includedKey?: string;
  includedAt?: number;
  includedHome?: true;
  includedOwner?: true;
  includedName?: string;
  readyAt?: number;
}

export type PairOutcome =
  | ({ ok: true; origin: string } & PairingGrant)
  | { ok: false; summary: HomeSummary | null; status?: number };

type MachineState = "stopped" | "starting" | "serving";

interface WakerList {
  knowsWaker(key: string): Promise<boolean>;
  forgetWaker(key: string): Promise<void>;
}

export interface HomePeer extends HandoverPeer, WakerList {
  portable(): Promise<PortableHome | null>;
  handedOver(outbox: string[], dropped: string[]): Promise<void>;
}

export interface HomeMachine {
  defaultPort?: number;
  sleepAfter: string | number;
  enableInternet: boolean;
  envVars?: Record<string, string>;
  getState(): Promise<{ status: string }>;
  setOutboundByHost(host: string, method: string, params?: unknown): Promise<void>;
  startAndWaitForPorts(port?: number, options?: MachineWait): Promise<void>;
  containerFetch(request: Request, port?: number): Promise<Response>;
  fetch(request: Request): Promise<Response>;
  stop(): Promise<void>;
  destroy(): Promise<void>;
  schedule(when: Date | number, callback: string): Promise<unknown>;
  deleteSchedules(callback: string): void;
  renewActivityTimeout(): void;
  onActivityExpired(): Promise<void>;
  onStop(ended: { exitCode: number; reason: string }): void | Promise<void>;
}

export type HomeMachineBase = abstract new (...args: any[]) => DurableObject<Env> & HomeMachine;

export function homeHost<Base extends HomeMachineBase>(base: Base) {
abstract class HomeHost extends base {
  defaultPort = HOME_PORT;
  sleepAfter: string | number = PERSON_SLEEP_AFTER;
  enableInternet = true;
  readonly size: HomeSize = "standard";
  protected record: HomeRecord | null = null;
  protected booting: Promise<void> | null = null;
  private lastStart: { wake: HomeWake; at: number } | null = null;
  private storedStanding: HomeStanding | null = null;
  private signalledAt: number | null = null;
  private serverUp = false;
  protected removed = false;
  private wakers: Wakers = {};
  private lastPersonAt = Date.now();
  private ownerKeys: Record<string, number> = {};
  private outbox: QueuedSend[] = [];
  private dropped: DroppedSend[] = [];
  private deskDevices: Record<string, number> = {};
  private delivering: Promise<void> | null = null;
  private brain: DeskBrain | null = null;
  private brainLearnedAt = 0;
  private readonly answering = new Set<string>();
  private readonly deskChains = new Map<string, Promise<void>>();
  private readonly streams = new Set<DeskStream>();
  private readonly streamName = `desk-${randomToken(6)}`;
  private streamSeq = 0;
  private streamTicks = 0;
  private streamTimer: ReturnType<typeof setInterval> | null = null;
  private readonly lastSaved = new Map<string, { digest: string; at: number }>();
  private pairingOpenUntil = 0;
  private readonly checking = new Map<string, Promise<void>>();
  private readonly refused = new Set<string>();
  private readonly refusedMidCheck = new Map<string, () => void>();
  private admittedRequests = 0;
  private readonly cutover = new WorkFolderCutover({
    bucket: this.env.STATE,
    physicalId: this.ctx.id.toString(),
    configuredImage: () => this.configuredImageDigest(),
    disk: () => this.ctx.container,
    cold: () => !this.ctx.container?.running && !this.booting && !this.admittedRequests && !this.delivering && !this.outbox.length && !this.answering.size,
    stop: () => {
      if (this.signalledAt !== null) return;
      this.signalledAt = Date.now();
      this.ctx.waitUntil(this.stop().catch(error => { this.signalledAt = null; throw error; }));
    },
    storage: this.ctx.storage,
    idle: async () => Boolean(this.record && !this.booting && !this.delivering && !this.outbox.length &&
      !this.admittedRequests && !this.answering.size && (await this.activity(this.record))?.busy === false),
    schedule: async () => {
      this.deleteSchedules("recoverWorkFolderCutover");
      await this.schedule(15, "recoverWorkFolderCutover");
    },
    writerEpoch: async () => hex(await sha256(this.record?.stateToken ?? "")),
    revokeWriter: async original => {
      if (!this.record) throw Error("The original home has no owner");
      const next = hex(await sha256(this.record.stateToken)) === original ? { ...this.record, stateToken: randomToken(32) } : this.record;
      await this.ctx.storage.put(RECORD_KEY, next);
      this.record = next;
      await this.routeState(next, { always: true });
      this.envVars = await this.environment(next);
    },
    retire: async originalDisk => {
      if (originalDisk && this.ctx.container?.running) await this.destroy();
    },
  });
  protected readonly handover = new Handover({
    standing: () => this.storedStanding ?? this.defaultStanding(),
    stand: async (standing) => {
      this.storedStanding = standing;
      await this.ctx.storage.put(STANDING_KEY, standing);
    },
    running: () => this.ctx.container?.running === true,
    quiet: () => this.quiet(),
    sibling: () => this.sibling(),
  });

  protected defaultStanding(): HomeStanding {
    return this.size === "standard" ? "holding" : "released";
  }

  protected frontDoor(record: HomeRecord): boolean {
    if (cloudHomeListed(this.env, record.accountId)) return false;
    return (this.size === "large") === largeHomeAccounts(this.env.LARGE_HOME_ACCOUNTS).includes(record.accountId);
  }

  protected configuredImageDigest(): string | null {
    try {
      return this.ctx.container?.images.base?.match(/(?:^|@)sha256:([a-f0-9]{64})$/)?.[1] ?? null;
    } catch { return null; }
  }

  override onStop({ exitCode, reason }: { exitCode: number; reason: string }): void {
    this.serverUp = false;
    this.ctx.waitUntil(this.awaitFirstAnswer());
    console.error(`laterdog home ${this.record?.machineId ?? "unknown"}: stopped (${reason}, exit ${exitCode})`);
    const record = this.record;
    if (record && !this.removed && this.handover.holds() && alwaysOn(this.env.ALWAYS_ON_ACCOUNTS, record.accountId)) {
      this.ctx.waitUntil(this.schedule(RESTART_AFTER_STOP_S, "keepUp"));
    }
  }

  constructor(...args: any[]) {
    super(...args);
    const ctx = this.ctx;
    reportPlacement(ctx, "home");
    void ctx.blockConcurrencyWhile(async () => {
      await this.cutover.load();
      this.record = (await ctx.storage.get<HomeRecord>(RECORD_KEY)) ?? null;
      this.storedStanding = (await ctx.storage.get<HomeStanding>(STANDING_KEY)) ?? null;
      this.removed = (await ctx.storage.get<boolean>(REMOVED_KEY)) === true;
      this.wakers = (await ctx.storage.get<Wakers>(WAKERS_KEY)) ?? {};
      this.ownerKeys = (await ctx.storage.get<Record<string, number>>(OWNER_KEYS_KEY)) ?? {};
      this.outbox = (await ctx.storage.get<QueuedSend[]>(OUTBOX_KEY)) ?? [];
      this.dropped = (await ctx.storage.get<DroppedSend[]>(DROPPED_KEY)) ?? [];
      this.deskDevices = (await ctx.storage.get<Record<string, number>>(DESK_DEVICES_KEY)) ?? {};
      this.brain = (await ctx.storage.get<DeskBrain>(BRAIN_KEY)) ?? null;
      this.pairingOpenUntil = (await ctx.storage.get<number>(PAIRING_OPEN_KEY)) ?? 0;
      if (this.record) this.record = await this.routeGoogle(this.record);
      if (this.record) await this.routeComposio(this.record);
      if (this.record) this.envVars = await this.environment(this.record);
      if (this.record) await this.routeState(this.record);
    });
  }

  private async routeState(record: HomeRecord, { always = false } = {}): Promise<void> {
    const devCode = devCodeOn(this.env.DEV_CODE, record.accountId);
    if (!always && (await this.ctx.storage.get<boolean>(STATE_ROUTE_DEV_CODE_KEY)) === devCode) return;
    await this.setOutboundByHost(STATE_HOST, "state", { token: record.stateToken, machineId: record.machineId, home: this.stateHome(record.machineId), ...(devCode ? { devCode: true } : {}) });
    await this.ctx.storage.put(STATE_ROUTE_DEV_CODE_KEY, devCode);
  }

  private async routeGoogle(known: HomeRecord): Promise<HomeRecord> {
    const record = known.googleToken ? known : { ...known, googleToken: randomToken(32) };
    if (record !== known) await this.ctx.storage.put(RECORD_KEY, record);
    const routed = hex(await sha256(record.googleToken!));
    if ((await this.ctx.storage.get<string>(GOOGLE_ROUTE_KEY)) === routed) return record;
    await this.setOutboundByHost(GOOGLE_HOST, "google", { token: record.googleToken, accountId: record.accountId });
    await this.ctx.storage.put(GOOGLE_ROUTE_KEY, routed);
    return record;
  }

  private async routeComposio(record: HomeRecord): Promise<void> {
    const homes = this.env.COMPOSIO as unknown as ComposioHomes | undefined;
    const route = await composioRoute(this.env.HOME_SECRET, record.accountId, this.env.COMPOSIO_BROKER_URL);
    if (!route || !homes) return;
    if ((await this.ctx.storage.get<string>(COMPOSIO_ROUTE_KEY)) === route.tokenHash) return;
    try {
      await installComposioHome(homes, record.accountId, route);
      await this.ctx.storage.put(COMPOSIO_ROUTE_KEY, route.tokenHash);
    } catch (error) {
      console.error(`laterdog home ${record.machineId}: connected apps not set up (${error instanceof Error ? error.message : String(error)})`);
    }
  }

  protected stateHome(machineId: string): string {
    return objectIdFor(this.env.HOMES, machineId);
  }

  protected peers(machineId: string): HomePeer[] {
    const cloudHomes = (this.env as Partial<Env>).CLOUD_HOMES;
    return [
      placedObject(homeNamespace(this.env, otherSize(this.size)), machineId) as unknown as HomePeer,
      ...(cloudHomes ? [placedObject(cloudHomes, machineId) as unknown as HomePeer] : []),
    ];
  }

  private sibling(): HandoverPeer {
    const record = this.record;
    if (!record) throw new Error("This home has no owner yet.");
    const peers = this.peers(record.machineId);
    return { release: async () => (await Promise.all(peers.map((peer) => peer.release()))).every(Boolean) };
  }

  async controlWorkFolderReverse(machineId: string, nonce: string, request: ReverseRequest) {
    if (this.removed || !this.record || this.record.machineId !== machineId || !this.handover.holds()) throw Error("No mounted source home");
    return this.cutover.reverseControl(this.stateHome(machineId), machineId, nonce, request);
  }

  async controlWorkFolderCutover(machineId: string, nonce: string, request: CutoverRequest) {
    if (this.removed || !this.record || this.record.machineId !== machineId || !this.handover.holds()) throw Error("No original source home");
    return this.cutover.control(this.stateHome(machineId), machineId, nonce, request);
  }

  async recoverWorkFolderCutover() {
    await this.cutover.recover();
  }

  async mutateHomeState(stable: string, token: string, request: Request) {
    if (!this.record || stable !== this.stateHome(this.record.machineId) || !cutoverMutable(request)) {
      return new Response("Invalid home mutation", { status: 403 });
    }
    return this.cutover.mutation(request, () => this.record?.stateToken === token, () => {
      if (workFolderControlPath(new URL(request.url).pathname)) return handleWorkFolderPlacement(request, this.env.STATE, stable);
      return handleState(request, this.env.STATE, stable);
    });
  }

  async release(): Promise<boolean> {
    if (this.cutover.closed()) return false;
    const released = await this.handover.release();
    if (released) await this.cutover.drain();
    return released;
  }

  async readWorkFolderCensus(machineId: string, nonce: string, request: FolderCensusRequest): Promise<ReadableStream> {
    if (!this.record || this.record.machineId !== machineId || !this.handover.holds() || this.removed) throw new Error("No active source home");
    return workFolderCensus(this.env.STATE, this.stateHome(machineId), machineId, this.ctx.container, nonce, request);
  }

  async standing(): Promise<HomeStanding> {
    return this.handover.holds() ? "holding" : "released";
  }

  protected async quiet(): Promise<void> {
    if (this.cutover.closed()) return;
    this.deleteSchedules("maintain");
    this.deleteSchedules("wakeForRoutine");
    if (!this.ctx.container?.running) return;
    if (this.signalledAt === null) {
      this.signalledAt = Date.now();
      await this.stop();
      return;
    }
    const waited = Date.now() - this.signalledAt;
    if (waited < STOP_GRACE_MS) return;
    console.error(`laterdog home ${this.record?.machineId ?? "unknown"}: still running ${Math.round(waited / 1000)} s after it was asked to stop; ending it`);
    await this.destroy();
  }

  override startAndWaitForPorts(port?: number, options?: MachineWait): Promise<void> {
    if (this.cutover.closed()) return Promise.reject(new Error("Original home disk is held"));
    if (this.removed) return Promise.reject(new Error(REMOVED));
    return this.handover.launch(() => super.startAndWaitForPorts(port, options));
  }

  private async environment(record: HomeRecord): Promise<Record<string, string>> {
    const personAwayMs: string = this.env.HOME_PERSON_AWAY_MS;
    return {
      LATERDOG_CLOUD_ROLE: "home",
      LATERDOG_CLOUD_MACHINE_ID: record.machineId,
      LATERDOG_CLOUD_ADMIN_URL: this.env.ADMIN_ORIGIN,
      LATERDOG_CLOUD_BOOTSTRAP_SECRET: await bootstrapSecret(this.env.HOME_SECRET, record.machineId),
      LATERDOG_PUBLIC_URL: record.origin,
      LATERDOG_STATE_URL: `http://${STATE_HOST}`,
      LATERDOG_STATE_TOKEN: record.stateToken,
      ...(record.emailToken ? { LATERDOG_CLOUD_EMAIL_URL: `http://${EMAIL_HOST}/send`, LATERDOG_CLOUD_EMAIL_TOKEN: record.emailToken } : {}),
      ...(record.googleToken ? { LATERDOG_CLOUD_GOOGLE_URL: `http://${GOOGLE_HOST}`, LATERDOG_CLOUD_GOOGLE_TOKEN: record.googleToken } : {}),
      ...(record.includedKey ? { LATERDOG_INCLUDED_KEY: record.includedKey, LATERDOG_INCLUDED_API: this.env.INCLUDED_API } : {}),
      ...(largeHomeAccounts(this.env.CODEX_ARCHIVE_ACCOUNTS).includes(record.accountId) ? { LATERDOG_ARCHIVE_CODEX_SESSIONS: "1" } : {}),
      ...(devCodeOn(this.env.DEV_CODE, record.accountId) ? { LATERDOG_DEV_CODE: "1" } : {}),
      ...liveStatusKey(this.env as typeof this.env & LiveStatusKeyEnv, record.accountId),
      ...(personAwayMs ? { LATERDOG_PERSON_AWAY_MS: personAwayMs } : {}),
      ...composioEnvironment(
        await composioRoute(this.env.HOME_SECRET, record.accountId, this.env.COMPOSIO_BROKER_URL),
        await this.ctx.storage.get<string>(COMPOSIO_ROUTE_KEY),
      ),
    };
  }

  async bury(): Promise<void> {
    if (this.cutover.closed()) throw Error("Original home disk is held");
    this.removed = true;
    await this.ctx.storage.put(REMOVED_KEY, true);
  }

  async reopen(): Promise<void> {
    if (this.cutover.closed()) throw Error("Original home disk is held");
    this.removed = false;
    await this.ctx.storage.delete(REMOVED_KEY);
  }

  async adopt(identity: HomeIdentity): Promise<void> {
    if (this.removed) return;
    if (this.record) {
      if (this.record.machineId !== identity.machineId || this.record.accountId !== identity.accountId) throw new Error("This home belongs to another account.");
      return;
    }
    const record: HomeRecord = { ...identity, createdAt: Date.now(), stateToken: randomToken(32), emailToken: randomToken(32), googleToken: randomToken(32) };
    await this.routeState(record, { always: true });
    await this.setOutboundByHost(EMAIL_HOST, "email", { token: record.emailToken, accountId: record.accountId });
    await this.routeGoogle(record);
    await this.routeComposio(record);
    await this.ctx.storage.put(RECORD_KEY, record);
    this.record = record;
    this.envVars = await this.environment(record);
    await this.nameIncluded(await this.grantIncluded(record));
    await this.armMaintenance();
  }

  async maintain(): Promise<void> {
    if (this.cutover.closed()) return;
    const known = this.record;
    if (!known) return;
    if (!this.handover.holds()) {
      this.deleteSchedules("maintain");
      return;
    }
    await this.armMaintenance();
    const record = await this.nameIncluded(await this.grantIncluded(known));
    if (!this.ctx.container?.running) return;
    if ((await this.ctx.storage.get<string>(STARTED_KEY)) === (record.includedKey ?? "")) return;
    const activity = await this.activity(record).catch(() => null);
    if (activity && !restartCutsWork(activity)) await this.stop();
  }

  async keepUp(): Promise<void> {
    if (this.cutover.closed()) return;
    const record = this.record;
    if (!record || this.removed || !alwaysOn(this.env.ALWAYS_ON_ACCOUNTS, record.accountId)) {
      this.deleteSchedules("keepUp");
      return;
    }
    if (!this.handover.holds()) return;
    await this.armKeepUp({ again: true });
    if (!this.ctx.container?.running) {
      await this.awaitFirstAnswer();
      this.boot(record, false);
      return;
    }
    if (this.booting) return;
    if (!(await this.answers(record))) return;
    if (await this.moveWhenAway(record)) return;
    await this.restartIntoNewSettings(record);
  }

  private async answers(record: HomeRecord): Promise<boolean> {
    const previous = (await this.ctx.storage.get<AnswerRecord>(ANSWER_KEY)) ?? NOT_ANSWERED_YET;
    const answered = await this.healthy(record);
    const now = Date.now();
    const { record: next, restart } = afterCheck(previous, answered, now);
    await this.ctx.storage.put(ANSWER_KEY, next);
    if (!restart) return answered;
    console.error(stuckLine(record.machineId, { ...previous, since: previous.since ?? now, missed: previous.missed + 1 }, now));
    this.serverUp = false;
    await this.destroy().catch(() => undefined);
    this.boot(record, false);
    return false;
  }

  private async awaitFirstAnswer(): Promise<void> {
    await this.ctx.storage.put(ANSWER_KEY, awaitingFirstAnswer(await this.ctx.storage.get<AnswerRecord>(ANSWER_KEY), Date.now()));
  }

  protected async moveWhenAway(_record: HomeRecord): Promise<boolean> {
    return false;
  }

  protected async armKeepUp({ again = false } = {}): Promise<void> {
    const now = Date.now();
    const due = await this.ctx.storage.get<number>(KEEP_UP_DUE_KEY);
    if (!again && due !== undefined && due > now - KEEP_UP_EVERY_S * 1000) return;
    this.deleteSchedules("keepUp");
    await this.schedule(KEEP_UP_EVERY_S, "keepUp");
    await this.ctx.storage.put(KEEP_UP_DUE_KEY, now + KEEP_UP_EVERY_S * 1000);
  }

  private async armMaintenance(): Promise<void> {
    this.deleteSchedules("maintain");
    await this.schedule(MAINTAIN_EVERY_S, "maintain");
  }

  private async nameIncluded(record: HomeRecord): Promise<HomeRecord> {
    const name = includedName(record.machineId, String(this.env.HOME_HOST_SUFFIX));
    if (!record.includedKey || !record.includedHome || record.includedName === name) return record;
    try {
      const body = JSON.stringify({ claim: hex(await sha256(record.includedKey)), name });
      const named = await answeredWithin(async (signal) => {
        const response = await this.env.COMPUTERS.fetch(new Request("https://computers.internal/v1/homes/name", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal,
        }));
        const answer = (await response.json().catch(() => null)) as { named?: unknown } | null;
        return response.ok && answer?.named === true ? "named" : `naming answered ${response.status}`;
      }, HOME_READ_TIMEOUT_MS, `no answer within ${HOME_READ_TIMEOUT_MS / 1000} s`);
      if (named !== "named") throw new Error(named);
    } catch (error) {
      console.error(`laterdog home ${record.machineId}: not named at the computers service yet: ${error instanceof Error ? error.message : String(error)}`);
      return record;
    }
    const next: HomeRecord = { ...record, includedName: name };
    await this.ctx.storage.put(RECORD_KEY, next);
    this.record = next;
    return next;
  }

  private async grantIncluded(record: HomeRecord): Promise<HomeRecord> {
    const owner = ownerAccount(this.env.OWNER_ACCOUNTS, record.accountId);
    if (!includedKeyDue(record, Date.now(), owner)) return record;
    const key = record.includedKey ?? `ldt_${randomToken(32)}`;
    let as: { home: boolean; owner: boolean };
    try {
      const response = await this.env.COMPUTERS.fetch(new Request("https://computers.internal/v1/homes/grant", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(grantRequest(hex(await sha256(key)), owner)),
      }));
      if (!response.ok) throw new Error(`grant answered ${response.status}`);
      as = await granted(response);
    } catch (error) {
      console.error(`laterdog home ${record.machineId}: included services not granted yet: ${error instanceof Error ? error.message : String(error)}`);
      return record;
    }
    if (owner !== as.owner) console.error(`laterdog home ${record.machineId}: included services granted ${as.owner ? "as" : "without"} the owner's allowance, ${owner ? "asked as" : "asked without"} it`);
    const next: HomeRecord = { ...record, includedKey: key, includedAt: Date.now(), ...(as.home ? { includedHome: true as const } : {}) };
    if (as.owner) next.includedOwner = true;
    else delete next.includedOwner;
    await this.ctx.storage.put(RECORD_KEY, next);
    this.record = next;
    this.envVars = await this.environment(next);
    return next;
  }

  async deployActivity(): Promise<Omit<HomeActivityReport, "machineId">> {
    const running = Boolean(this.ctx.container?.running);
    if (!running) return { running, busy: false };
    if (!this.record) return { running, busy: null, why: "the home has no record" };
    const activity = await this.activity(this.record).catch(() => null);
    if (!activity) return { running, busy: null, why: "the home did not report its activity" };
    return { running, busy: restartCutsWork(activity) || this.answering.size > 0 || Boolean(this.delivering) };
  }

  async summary(): Promise<HomeSummary | null> {
    const known = this.record;
    if (!known) return null;
    const record = known.readyAt ? known : await this.grantIncluded(known);
    if (record.readyAt) return { state: "ready", origin: record.origin };
    const slow = Date.now() - record.createdAt > SLOW_SETUP_MS ? { slow: true as const } : {};
    const { status } = await this.getState();
    if (status === "running" || status === "healthy") {
      if (await this.serves(record)) {
        await this.markReady(record);
        return { state: "ready", origin: record.origin };
      }
      return { state: "setting_up", origin: record.origin, setup: { step: "checking", ...slow } };
    }
    this.boot(record, true);
    return { state: "setting_up", origin: record.origin, setup: { step: this.booting ? "starting" : "reserving", ...slow } };
  }

  async pair(input: { label: string; ttlSeconds: number }): Promise<PairOutcome> {
    if (this.cutover.closed()) throw Error("Original home disk is held");
    const record = this.record;
    const summary = await this.summary();
    if (!record || summary?.state !== "ready") return { ok: false, summary };
    if (!(await this.awake(record, PAIR_WAKE_WAIT_MS))) {
      return { ok: false, summary: { state: "setting_up", origin: record.origin, setup: { step: "starting" } }, status: 503 };
    }
    const secret = await bootstrapSecret(this.env.HOME_SECRET, record.machineId);
    const response = await this.containerFetch(await signedPairingRequest(record.origin, secret, input), HOME_PORT);
    const grant = response.ok ? parsePairingGrant(await response.json().catch(() => null), Date.now()) : null;
    if (!grant) return { ok: false, summary, status: response.status };
    await this.openPairing(grant.expiresAt);
    return { ok: true, origin: record.origin, ...grant };
  }

  async remove(): Promise<{ removed: number }> {
    if (this.cutover.closed()) throw Error("Original home disk is held");
    const home = this.record ? this.stateHome(this.record.machineId) : this.size === "standard" ? this.ctx.id.toString() : null;
    await this.bury();
    await this.silence();
    const removed = home ? await forgetHomeState(this.env.STATE, home) : 0;
    await this.erase();
    return { removed };
  }

  async forget(): Promise<void> {
    if (this.cutover.closed()) throw Error("Original home disk is held");
    await this.bury();
    await this.silence();
    await this.erase();
  }

  private async silence(): Promise<void> {
    await this.handover.release();
    await this.destroy().catch(() => undefined);
  }

  private async erase(): Promise<void> {
    await this.ctx.storage.deleteAll();
    this.record = null;
    this.brain = null;
    this.storedStanding = null;
    this.wakers = {};
    this.ownerKeys = {};
    this.pairingOpenUntil = 0;
    await this.bury();
  }

  override async onActivityExpired(): Promise<void> {
    if (this.cutover.closed()) {
      this.renewActivityTimeout();
      return;
    }
    const record = this.record;
    if (!record || !this.handover.holds()) return super.onActivityExpired();
    if (alwaysOn(this.env.ALWAYS_ON_ACCOUNTS, record.accountId)) {
      this.renewActivityTimeout();
      await this.armKeepUp();
      return;
    }
    const decision = sleepDecision(await this.activity(record).catch(() => null), Date.now());
    if (decision.stay) {
      this.renewActivityTimeout();
      return;
    }
    this.deleteSchedules("wakeForRoutine");
    if (decision.wakeAt !== null) await this.schedule(new Date(decision.wakeAt), "wakeForRoutine");
    await this.learnBrain(record);
    await super.onActivityExpired();
  }

  private async restartIntoNewSettings(record: HomeRecord): Promise<boolean> {
    if (!this.ctx.container?.running) return false;
    const startedWith = await this.ctx.storage.get<string>(STARTED_SETTINGS_KEY);
    if (!settingsWaiting(startedWith, await settingsFingerprint(this.envVars), this.lastPersonAt, Date.now())) return false;
    if (!clearToRestart(await this.activity(record).catch(() => null), Date.now())) return false;
    console.log(`laterdog home ${record.machineId}: its person has sent nothing for 30 min and no dog is working; restarting it into its new settings`);
    await this.quiet();
    return true;
  }

  async wakeForRoutine(): Promise<void> {
    if (this.cutover.closed()) return;
    if (!this.record || this.removed || !this.handover.holds()) return;
    this.sleepAfter = ROUTINE_SLEEP_AFTER;
    this.boot(this.record, false);
  }

  protected async activity(record: HomeRecord): Promise<HomeActivity | null> {
    if (!this.ctx.container?.running) return null;
    const secret = await bootstrapSecret(this.env.HOME_SECRET, record.machineId);
    const asked = await signedActivityRequest(record.origin, secret);
    return answeredWithin(async (signal) => {
      const response = await this.containerFetch(new Request(asked, { signal }), HOME_PORT);
      return response.ok ? parseActivity(await response.json().catch(() => null)) : null;
    }, HOME_READ_TIMEOUT_MS, null);
  }

  override async fetch(request: Request): Promise<Response> {
    const record = this.record;
    if (!record || this.removed) return new Response("Not found", { status: 404 });
    if (new URL(request.url).pathname.startsWith(WORK_FOLDER_ROUTE)) {
      return handleWorkFolder(request, this.env.STATE, this.stateHome(record.machineId), record.origin, await bootstrapSecret(this.env.HOME_SECRET, record.machineId));
    }
    if (this.cutover.closed()) return new Response("Working folder transfer is in progress", { status: 503, headers: { "retry-after": "5" } });
    this.admittedRequests++;
    try { return await this.serveAdmitted(request, record); }
    finally { this.admittedRequests--; }
  }

  private async serveAdmitted(request: Request, record: HomeRecord): Promise<Response> {
    const background = isBackground(request);
    const credential = background ? null : wakeCredential(request);
    const key = credential ? await wakerKey(credential) : null;
    const state = await this.machineState();
    const running = state === "serving";
    const wakes = !background && (await this.mayWake(key, !running));
    if (wakes && credential?.kind === "session" && personActs(request)) this.lastPersonAt = Date.now();
    if (wakes) this.sleepAfter = personSleepAfter(this.env.HOME_SLEEP_AFTER);
    if (wakes && alwaysOn(this.env.ALWAYS_ON_ACCOUNTS, record.accountId)) await this.armKeepUp();
    if (running) {
      if (this.streams.size && !this.answering.size) this.closeDeskStreams();
      if (this.outbox.length) await this.deliverDesk(record);
      const held = await this.answerHeld(request, key);
      if (held) {
        if (credential && key) this.learn(record, credential, key, held);
        return held;
      }
      const kind = deskKind(request);
      const again = await this.sentAgain(request);
      const response = await fetchThroughRestart(async (attempt) => wakes ? super.fetch(attempt) : this.quietly(attempt), request);
      if (again && response.ok) await this.forgetDropped(again);
      if (credential && key) this.learn(record, credential, key, response);
      return kind ? this.keepAnswer(record, kind, key, request, response) : response;
    }
    if (wakes && state === "stopped") this.boot(record, true);
    if (deskEvents(request) && key && remembered(this.wakers, key, Date.now())) return this.openDeskStream();
    const saved = await this.answerAsleep(record, request, key);
    if (saved) return saved;
    const busy = this.lastStart?.wake === "busy" && Date.now() - this.lastStart.at < BUSY_MEMORY_MS;
    return wakeResponse(request, busy ? "busy" : wakes || this.booting || state === "starting" ? "waking" : "asleep");
  }

  private desk(): DeskBucket {
    return this.env.STATE as unknown as DeskBucket;
  }

  private deskScope(kind: Exclude<DeskKind, null>, key: string | null): string | null {
    if (kind === "shell") return "ui";
    return key && this.knownDevice(key) ? key : null;
  }

  private knownDevice(key: string): boolean {
    const seen = this.deskDevices[key];
    const now = Date.now();
    return seen !== undefined && now - seen < DESK_KEPT_MS && remembered(this.wakers, key, now);
  }

  private ownersDevice(key: string): boolean {
    return this.knownDevice(key) && key in this.ownerKeys;
  }

  private async noteDevice(key: string): Promise<void> {
    const now = Date.now();
    if (now - (this.deskDevices[key] ?? 0) < 60 * 60 * 1000) return;
    const kept = Object.entries({ ...this.deskDevices, [key]: now }).sort((a, b) => b[1] - a[1]).slice(0, DESK_DEVICES_KEPT);
    this.deskDevices = Object.fromEntries(kept);
    await this.ctx.storage.put(DESK_DEVICES_KEY, this.deskDevices);
  }

  private async forgetDevice(record: HomeRecord, key: string): Promise<void> {
    if (key in this.deskDevices) {
      const { [key]: _, ...rest } = this.deskDevices;
      this.deskDevices = rest;
      await this.ctx.storage.put(DESK_DEVICES_KEY, this.deskDevices);
    }
    const prefix = deskPrefix(this.stateHome(record.machineId), key);
    for (const where of this.lastSaved.keys()) if (where.startsWith(prefix)) this.lastSaved.delete(where);
    await forgetScope(this.desk(), prefix).catch(() => 0);
  }

  private keepAnswer(record: HomeRecord, kind: Exclude<DeskKind, null>, key: string | null, request: Request, response: Response): Response {
    if (!savable(kind, response)) return response;
    if (kind === "read" && !key) return response;
    const copy = response.clone();
    this.ctx.waitUntil((async () => {
      const scope = kind === "shell" ? "ui" : (await this.confirmed(key)) ? key : null;
      if (!scope) {
        copy.body?.cancel().catch(() => undefined);
        return;
      }
      if (kind === "read") {
        await this.noteDevice(scope);
        if (Date.now() - this.brainLearnedAt > BRAIN_REFRESH_MS) {
          this.brainLearnedAt = Date.now();
          this.ctx.waitUntil(this.learnBrain(record));
        }
      }
      const where = await deskKey(this.stateHome(record.machineId), scope, request.url);
      const now = Date.now();
      const last = this.lastSaved.get(where);
      if (last && now - last.at < DESK_SAVE_EVERY_MS) {
        copy.body?.cancel().catch(() => undefined);
        return;
      }
      const bytes = new Uint8Array(await copy.arrayBuffer());
      const digest = hex(await sha256(bytes));
      if (last?.digest === digest) {
        this.lastSaved.set(where, { digest, at: now });
        return;
      }
      const stored = await saveAnswer(this.desk(), where, new Response(bytes, { headers: copy.headers }), deskLimit(kind, request), now);
      if (stored) this.lastSaved.set(where, { digest: stored, at: now });
    })().catch(() => undefined));
    return response;
  }

  private async answerHeld(request: Request, key: string | null): Promise<Response | null> {
    if (key && this.ownersDevice(key) && heldAnswersAsk(request)) {
      await this.delivering;
      return heldAnswersAnswer(this.outbox, (queued) => queued.from !== undefined && queued.from in this.ownerKeys);
    }
    const ids = key && this.knownDevice(key) ? heldSendsAsk(request) : null;
    if (ids) {
      await this.delivering;
      await this.forgetOldDropped();
      return heldSendsAnswer(this.outbox, this.dropped, ids);
    }
    if (!this.outbox.length) return null;
    const asked = key && this.knownDevice(key) ? heldQueueAsk(request) : null;
    if (asked) await this.delivering;
    const answered = asked ? answerHeldQueueAsk(this.outbox, asked, this.answering) : null;
    if (!answered) return null;
    if (answered.outbox.length !== this.outbox.length) {
      this.outbox = answered.outbox;
      await this.ctx.storage.put(OUTBOX_KEY, this.outbox);
    }
    return answered.response;
  }

  private async answerAsleep(record: HomeRecord, request: Request, key: string | null): Promise<Response | null> {
    const held = await this.answerHeld(request, key);
    if (held) return held;
    if (deskSend(request)) {
      if (!key || !this.knownDevice(key)) return null;
      const sent = await queuedSend(request.clone(), Date.now());
      if (sent === "refused") return refusedSend();
      const queued = sent ? { ...sent, from: key } : null;
      if (queued && this.outbox.some((earlier) => earlier.id === queued.id)) return queuedReceipt(queued);
      const sameCard = queued ? heldForSameCard(this.outbox, queued) : undefined;
      if (sameCard) return sameCardReceipt(sameCard, this.ownersDevice(key) || sameCard.from === key);
      const next = queued ? withQueued(this.outbox, queued) : null;
      if (!queued || !next) return null;
      const dog = record.includedKey && remembered(this.wakers, key, Date.now()) ? answerable(queued, this.brain, Date.now()) : null;
      if (dog) this.answering.add(queued.id);
      this.outbox = next;
      await this.ctx.storage.put(OUTBOX_KEY, this.outbox);
      await this.forgetDropped(queued.id);
      await this.armDesk();
      if (dog && record.includedKey) this.ctx.waitUntil(this.answerInTurn(record, record.includedKey, dog, queued));
      return queuedReceipt(queued);
    }
    const kind = deskKind(request);
    const scope = kind ? this.deskScope(kind, key) : null;
    if (!kind || !scope) return null;
    const saved = await savedAnswer(this.desk(), await deskKey(this.stateHome(record.machineId), scope, request.url), Date.now());
    if (!saved || !this.outbox.length || new URL(request.url).pathname !== "/api/bots") return saved;
    const visible = key && this.ownersDevice(key) ? this.outbox : this.outbox.filter((queued) => queued.from === key);
    return visible.length ? deskAnswerWithQueue(saved, visible, this.answering) : saved;
  }

  private async learnBrain(record: HomeRecord): Promise<void> {
    if (!this.ctx.container?.running) return;
    try {
      const secret = await bootstrapSecret(this.env.HOME_SECRET, record.machineId);
      const asked = await signedBrainRequest(record.origin, secret);
      const brain = await answeredWithin(async (signal) => {
        const response = await this.containerFetch(new Request(asked, { signal }), HOME_PORT);
        return response.ok ? parseBrain(await response.json().catch(() => null)) : null;
      }, HOME_READ_TIMEOUT_MS, null);
      if (!brain) return;
      this.brain = brain;
      this.brainLearnedAt = Date.now();
      await this.ctx.storage.put(BRAIN_KEY, brain);
    } catch (error) {
      console.error(`laterdog home ${record.machineId}: could not read the dogs' desk notes: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private answerInTurn(record: HomeRecord, key: string, dog: DeskDog, queued: QueuedSend): Promise<void> {
    const before = this.deskChains.get(dog.botId) ?? Promise.resolve();
    const turn = before.then(() => this.answerFromDesk(record, key, dog, queued)).catch(() => undefined);
    this.deskChains.set(dog.botId, turn);
    return turn.finally(() => {
      if (this.deskChains.get(dog.botId) === turn) this.deskChains.delete(dog.botId);
    });
  }

  private deskLeaf(dog: DeskDog, queued: QueuedSend): string | null {
    const earlier = this.outbox.slice(0, this.outbox.findIndex((entry) => entry.id === queued.id)).filter((entry) => entry.path === queued.path && entry.reply);
    const last = earlier.at(-1);
    const words = last ? sentText(last) : null;
    return words ? deskReplyId(words.sendId) : dog.leafId;
  }

  private async answerFromDesk(record: HomeRecord, key: string, dog: DeskDog, queued: QueuedSend): Promise<void> {
    const words = sentText(queued);
    if (!words) {
      this.answering.delete(queued.id);
      return;
    }
    const earlier = this.outbox
      .slice(0, this.outbox.findIndex((entry) => entry.id === queued.id))
      .filter((entry) => entry.path === queued.path && entry.reply)
      .flatMap((entry) => {
        const said = sentText(entry);
        return said && entry.reply ? [{ text: said.text, reply: entry.reply.text }] : [];
      });
    try {
      this.broadcast({ kind: "message", threadId: dog.threadId, message: deskUserLine({ sendId: words.sendId, text: words.text, at: queued.at, parentId: this.deskLeaf(dog, queued) }) });
      this.broadcast(deskRuntime("turn.started", dog.threadId, words.sendId));
      const outcome = await answerOnDesk({
        api: this.env.INCLUDED_API,
        key,
        dog,
        messages: deskConversation(dog, earlier, words.text),
        onText: (delta) => this.broadcast(deskRuntime("content.delta", dog.threadId, words.sendId, { streamKind: "assistant_text", delta })),
      });
      if (outcome.kind === "reply") {
        this.outbox = this.outbox.map((entry) => (entry.id === queued.id ? { ...entry, reply: { text: outcome.text, model: dog.model } } : entry));
        await this.ctx.storage.put(OUTBOX_KEY, this.outbox);
        this.broadcast({ kind: "message", threadId: dog.threadId, message: deskReplyLine({ sendId: words.sendId, text: outcome.text, at: Date.now() }) });
      } else {
        console.error(`laterdog home ${record.machineId}: left a message for the home to answer (${outcome.reason})`);
      }
    } finally {
      this.answering.delete(queued.id);
      this.broadcast(deskRuntime("turn.completed", dog.threadId, words.sendId));
    }
    if ((await this.machineState()) === "serving") await this.deliverDesk(record);
  }

  private openDeskStream(): Response {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const stream: DeskStream = { writer: writable.getWriter() };
    this.streams.add(stream);
    this.write(stream, deskHello(this.streamName, this.streamSeq));
    this.streamTimer ??= setInterval(() => this.ctx.waitUntil(this.tendDeskStreams()), DESK_STREAM_TICK_MS);
    return deskStreamResponse(readable);
  }

  private write(stream: DeskStream, bytes: Uint8Array): void {
    stream.writer.write(bytes).catch(() => this.dropDeskStream(stream));
  }

  private broadcast(payload: Record<string, unknown>): void {
    if (!this.streams.size) return;
    const seq = ++this.streamSeq;
    for (const stream of this.streams) this.write(stream, deskFrame(this.streamName, seq, payload));
  }

  private dropDeskStream(stream: DeskStream): void {
    this.streams.delete(stream);
    stream.writer.close().catch(() => undefined);
    if (!this.streams.size && this.streamTimer !== null) {
      clearInterval(this.streamTimer);
      this.streamTimer = null;
    }
  }

  private closeDeskStreams(): void {
    for (const stream of this.streams) this.dropDeskStream(stream);
  }

  private async tendDeskStreams(): Promise<void> {
    this.streamTicks += 1;
    if (this.streamTicks % DESK_PING_EVERY_TICKS === 0) for (const stream of this.streams) this.write(stream, deskPing());
    if (this.answering.size || !this.streams.size) return;
    if ((await this.machineState()) === "serving") this.closeDeskStreams();
  }

  private async armDesk(): Promise<void> {
    this.deleteSchedules("deliverQueued");
    await this.schedule(DESK_RETRY_S, "deliverQueued");
  }

  async deliverQueued(): Promise<void> {
    if (this.cutover.closed()) return;
    const record = this.record;
    if (!record || this.removed || !this.outbox.length) return;
    await within(this.delivering ?? Promise.resolve(), DELIVERY_WAIT_MS, undefined);
    const now = Date.now();
    const kept = this.outbox.filter((queued) => now - queued.at < DESK_GIVE_UP_MS);
    if (kept.length !== this.outbox.length) {
      console.error(`laterdog home ${record.machineId}: dropped ${this.outbox.length - kept.length} message(s) the home never took within an hour`);
      await this.rememberDropped(this.outbox.filter((queued) => !kept.includes(queued)), "expired", now);
      this.outbox = kept;
      await this.ctx.storage.put(OUTBOX_KEY, this.outbox);
    }
    if (!this.outbox.length) return;
    const state = await this.machineState();
    if (state === "serving") await within(this.deliverDesk(record), DELIVERY_WAIT_MS, undefined);
    else if (state === "stopped") this.boot(record, true);
    if (this.outbox.length && (this.handover.holds() || this.frontDoor(record))) await this.armDesk();
  }

  private async rememberDropped(sends: readonly QueuedSend[], why: DroppedSend["why"], now: number): Promise<void> {
    this.dropped = withDropped(this.dropped, sends, why, now);
    await this.ctx.storage.put(DROPPED_KEY, this.dropped);
  }

  private async forgetDropped(id: string): Promise<void> {
    if (!this.dropped.some((send) => send.id === id)) return;
    this.dropped = withoutDropped(this.dropped, [id]);
    await this.ctx.storage.put(DROPPED_KEY, this.dropped);
  }

  private async forgetOldDropped(): Promise<void> {
    const kept = droppedStillKept(this.dropped, Date.now());
    if (kept.length === this.dropped.length) return;
    this.dropped = kept;
    await this.ctx.storage.put(DROPPED_KEY, this.dropped);
  }

  private async sentAgain(request: Request): Promise<string | null> {
    await this.forgetOldDropped();
    if (!this.dropped.length || !deskSend(request)) return null;
    const sendId = sendIdOf(await request.clone().text().catch(() => ""));
    return sendId && this.dropped.some((send) => send.id === sendId) ? sendId : null;
  }

  private deliverDesk(record: HomeRecord): Promise<void> {
    this.delivering ??= (async () => {
      while (this.outbox.length) {
        const queued = this.outbox[0]!;
        if (this.answering.has(queued.id)) break;
        const status = await this.containerFetch(await this.deliveryRequest(record, queued), HOME_PORT)
          .then((response) => response.status, () => null);
        const outcome = deliveryOutcome(status);
        if (outcome === "retry") break;
        if (outcome === "refused") {
          console.error(`laterdog home ${record.machineId}: the home refused a message sent while it slept (${status})`);
          await this.rememberDropped([queued], "refused", Date.now());
        } else {
          await this.forgetDropped(queued.id);
        }
        this.outbox = this.outbox.filter((held) => held.id !== queued.id);
        await this.ctx.storage.put(OUTBOX_KEY, this.outbox);
      }
    })().catch(() => undefined).finally(() => {
      this.delivering = null;
    });
    return this.delivering;
  }

  private async deliveryRequest(record: HomeRecord, queued: QueuedSend): Promise<Request> {
    const words = queued.reply ? sentText(queued) : null;
    if (!queued.reply || !words) return new Request(`${record.origin}${queued.path}`, { method: "POST", headers: queued.headers, body: queued.body });
    const secret = await bootstrapSecret(this.env.HOME_SECRET, record.machineId);
    const body = { ...(JSON.parse(queued.body) as Record<string, unknown>), deskReply: queued.reply };
    return new Request(`${record.origin}${queued.path}`, {
      method: "POST",
      headers: { ...queued.headers, ...(await deskReplyHeaders(secret, queued.path, words.sendId, queued.reply.text)) },
      body: JSON.stringify(body),
    });
  }

  async knowsWaker(key: string): Promise<boolean> {
    return remembered(this.wakers, key, Date.now());
  }

  async forgetWaker(key: string): Promise<void> {
    await this.markOwner(key, false);
    if (!(key in this.wakers)) return;
    const { [key]: _, ...rest } = this.wakers;
    this.wakers = rest;
    await this.ctx.storage.put(WAKERS_KEY, this.wakers);
  }

  private async mayWake(key: string | null, askSibling: boolean): Promise<boolean> {
    const now = Date.now();
    if (now < this.pairingOpenUntil) return true;
    if (!key) return false;
    if (wakeGuard(this.env.HOME_WAKE_GUARD) === "learning") return true;
    if (remembered(this.wakers, key, now)) return true;
    if (!askSibling || !this.mayHaveMoved() || !(await this.siblingKnows(key))) return false;
    await this.remember(key);
    return true;
  }

  protected mayHaveMoved(): boolean {
    return this.size === "large" || this.storedStanding !== null;
  }

  private otherSizeHost(record: HomeRecord): WakerList {
    const peers = this.peers(record.machineId);
    return {
      knowsWaker: async (key) => (await Promise.all(peers.map((peer) => peer.knowsWaker(key).catch(() => false)))).some(Boolean),
      forgetWaker: async (key) => {
        await Promise.all(peers.map((peer) => peer.forgetWaker(key).catch(() => undefined)));
      },
    };
  }

  private async siblingKnows(key: string): Promise<boolean> {
    const record = this.record;
    if (!record) return false;
    return this.otherSizeHost(record).knowsWaker(key).catch(() => false);
  }

  private learn(record: HomeRecord, credential: WakeCredential, key: string, response: Response): void {
    const now = Date.now();
    const known = remembered(this.wakers, key, now);
    if (credential.kind === "hook") {
      if (known ? seenLongAgo(this.wakers, key, now) : hookAccepted(response)) this.ctx.waitUntil(this.remember(key));
      return;
    }
    const denied = response.status === 401 || response.status === 403;
    if (known && !denied && !seenLongAgo(this.wakers, key, now)) return;
    if (!known && denied) this.ctx.waitUntil(this.forgetDevice(record, key));
    if (this.checking.has(key)) {
      if (denied) this.refusedMidCheck.set(key, () => this.learn(record, credential, key, response));
      return;
    }
    if (!known && (this.checking.size >= CHECKS_AT_ONCE || this.refused.has(key))) return;
    const check = this.quietly(sessionCheck(record.origin, credential))
      .then(sessionCheckOutcome)
      .catch((): CheckOutcome => "unknown")
      .then(async (outcome) => {
        if (outcome === "owner" || outcome === "guest") await this.remember(key);
        if (outcome === "owner" || outcome === "guest") await this.markOwner(key, outcome === "owner");
        if (outcome === "refused") this.refuse(key);
        if (outcome === "refused" || (outcome === "unknown" && denied)) await this.distrust(record, key);
      })
      .catch(() => undefined)
      .finally(() => {
        this.checking.delete(key);
        const lookAgain = this.refusedMidCheck.get(key);
        this.refusedMidCheck.delete(key);
        lookAgain?.();
      });
    this.checking.set(key, check);
    this.ctx.waitUntil(check);
  }

  private async confirmed(key: string | null): Promise<boolean> {
    if (!key) return false;
    for (let running = this.checking.get(key); running; running = this.checking.get(key)) await running;
    return remembered(this.wakers, key, Date.now());
  }

  private async distrust(record: HomeRecord, key: string): Promise<void> {
    await this.forgetWaker(key);
    if (this.mayHaveMoved()) this.ctx.waitUntil(this.otherSizeHost(record).forgetWaker(key).catch(() => undefined));
    await this.forgetDevice(record, key);
  }

  private async markOwner(key: string, owner: boolean): Promise<void> {
    if ((key in this.ownerKeys) === owner && !owner) return;
    const kept = Object.fromEntries(Object.entries(this.ownerKeys).filter(([known]) => known !== key && known in this.wakers));
    this.ownerKeys = owner ? { ...kept, [key]: Date.now() } : kept;
    await this.ctx.storage.put(OWNER_KEYS_KEY, this.ownerKeys);
  }

  private async remember(key: string): Promise<void> {
    this.wakers = remember(this.wakers, key, Date.now());
    await this.ctx.storage.put(WAKERS_KEY, this.wakers);
  }

  private refuse(key: string): void {
    if (this.refused.size >= REFUSED_KEPT) this.refused.clear();
    this.refused.add(key);
  }

  private async openPairing(until: number): Promise<void> {
    if (until <= this.pairingOpenUntil) return;
    this.pairingOpenUntil = until;
    await this.ctx.storage.put(PAIRING_OPEN_KEY, until);
  }

  private quietly(request: Request): Promise<Response> {
    const port = this.ctx.container?.getTcpPort(HOME_PORT);
    if (!port) return Promise.resolve(wakeResponse(request, "waking"));
    return port.fetch(request.url.replace("https:", "http:"), request);
  }

  private async machineState(): Promise<MachineState> {
    const { status } = await this.getState();
    const record = this.record;
    if (this.ctx.container?.running !== true || status !== "healthy" || !record) {
      this.serverUp = false;
      return "stopped";
    }
    return (await this.serves(record)) ? "serving" : "starting";
  }

  private async running(): Promise<boolean> {
    return (await this.machineState()) === "serving";
  }

  private async serves(record: HomeRecord): Promise<boolean> {
    if (!this.serverUp) this.serverUp = await this.healthy(record);
    return this.serverUp;
  }

  private async awake(record: HomeRecord, waitMs: number): Promise<boolean> {
    const state = await this.machineState();
    if (state === "serving") return true;
    if (state === "stopped") this.boot(record, true);
    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([this.booting, new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); })]);
    if (timer !== null) clearTimeout(timer);
    return this.running();
  }

  protected boot(known: HomeRecord, claim: boolean): void {
    if (this.booting || this.removed) return;
    let record = known;
    let startedWith: string | null = null;
    this.booting = this.handover.start(claim && this.frontDoor(known), {
      claimed: () => this.receive(known),
      prepare: async () => {
        record = await this.grantIncluded(known);
        await this.armMaintenance();
      },
      start: async () => {
        this.signalledAt = null;
        this.serverUp = false;
        const fresh = !this.ctx.container?.running;
        if (fresh) await this.awaitFirstAnswer();
        startedWith = fresh ? await settingsFingerprint(this.envVars) : null;
        await this.startAndWaitForPorts(HOME_PORT, { portReadyTimeoutMS: BOOT_PORT_TIMEOUT_MS });
      },
      stop: () => this.quiet(),
    })
      .then(async (started) => {
        if (!started) return;
        this.lastStart = null;
        await this.ctx.storage.put(STARTED_KEY, record.includedKey ?? "");
        if (startedWith !== null) await this.ctx.storage.put(STARTED_SETTINGS_KEY, startedWith);
        if (await this.serves(record)) await this.markReady(record);
      })
      .catch((error: unknown) => {
        this.lastStart = { wake: startFailure(error), at: Date.now() };
        console.error(`laterdog home ${record.machineId}: start failed: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        this.booting = null;
      });
    this.ctx.waitUntil(this.booting);
  }

  private healthy(record: HomeRecord): Promise<boolean> {
    return answeredWithin(async (signal) => {
      const response = await this.containerFetch(new Request(`${record.origin}/api/health`, { signal }), HOME_PORT);
      if (!response.ok) return false;
      const body = (await response.json().catch(() => null)) as { app?: unknown } | null;
      return body?.app === "laterdog";
    }, ANSWER_CHECK_TIMEOUT_MS, false);
  }

  protected async keepRecord(record: HomeRecord): Promise<void> {
    await this.ctx.storage.put(RECORD_KEY, record);
    this.record = record;
  }

  private async markReady(record: HomeRecord): Promise<void> {
    const current = this.record ?? record;
    if (current.readyAt) return;
    const ready = { ...current, readyAt: Date.now() };
    await this.ctx.storage.put(RECORD_KEY, ready);
    this.record = ready;
  }

  async identity(): Promise<HomeIdentity | null> {
    const record = this.record;
    if (!record || this.removed) return null;
    return { machineId: record.machineId, accountId: record.accountId, host: record.host, origin: record.origin };
  }

  async readySince(): Promise<number | null> {
    return this.record?.readyAt ?? null;
  }

  async handoverReport(withActivity = false): Promise<HandoverReport> {
    const record = this.record;
    const holding = Boolean(record) && !this.removed && this.handover.holds();
    const running = this.ctx.container?.running === true;
    const quiet = !this.booting && !this.delivering && !this.outbox.length && !this.answering.size;
    const frontDoor = record !== null && this.frontDoor(record);
    if (!withActivity || !holding || !running || !record) return { holding, running, quiet, frontDoor, activity: null };
    return { holding, running, quiet, frontDoor, activity: await within(this.activity(record).catch(() => null), ANSWER_CHECK_TIMEOUT_MS, null) };
  }

  async portable(): Promise<PortableHome | null> {
    const record = this.record;
    if (!record || this.handover.holds()) return null;
    return { outbox: this.outbox, dropped: this.dropped, ownerKeys: this.ownerKeys, deskDevices: this.deskDevices, brain: this.brain, readyAt: record.readyAt ?? null };
  }

  async handedOver(outbox: string[], dropped: string[]): Promise<void> {
    if (this.handover.holds()) return;
    this.outbox = this.outbox.filter((queued) => !outbox.includes(queued.id));
    this.dropped = withoutDropped(this.dropped, dropped);
    await this.ctx.storage.put(OUTBOX_KEY, this.outbox);
    await this.ctx.storage.put(DROPPED_KEY, this.dropped);
    if (!this.outbox.length) this.deleteSchedules("deliverQueued");
  }

  private async receive(record: HomeRecord): Promise<void> {
    for (const peer of this.peers(record.machineId)) {
      try {
        const carried = await peer.portable();
        if (!carried) continue;
        await this.carry(carried);
        await peer.handedOver(carried.outbox.map((queued) => queued.id), carried.dropped.map((send) => send.id));
      } catch (error) {
        console.error(`laterdog home ${record.machineId}: could not carry over what its other computer held: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private async carry(carried: PortableHome): Promise<void> {
    this.outbox = mergedById(this.outbox, carried.outbox);
    this.dropped = mergedById(this.dropped, carried.dropped);
    this.ownerKeys = mergedTimes(this.ownerKeys, carried.ownerKeys, Infinity);
    this.deskDevices = mergedTimes(this.deskDevices, carried.deskDevices, DESK_DEVICES_KEPT);
    if (carried.brain && (!this.brain || carried.brain.at > this.brain.at)) this.brain = carried.brain;
    await this.ctx.storage.put(OUTBOX_KEY, this.outbox);
    await this.ctx.storage.put(DROPPED_KEY, this.dropped);
    await this.ctx.storage.put(OWNER_KEYS_KEY, this.ownerKeys);
    await this.ctx.storage.put(DESK_DEVICES_KEY, this.deskDevices);
    if (this.brain) await this.ctx.storage.put(BRAIN_KEY, this.brain);
    const record = this.record;
    if (record && !record.readyAt && carried.readyAt) {
      this.record = { ...record, readyAt: carried.readyAt };
      await this.ctx.storage.put(RECORD_KEY, this.record);
    }
    if (this.outbox.length) await this.armDesk();
  }
}
return HomeHost;
}

export const homeOutboundHandlers = {
  state: async (request: Request, env: Env, context: MachineContext<{ token: string; machineId?: string; home?: string; devCode?: boolean }>) => {
    if (!(await authorizedState(request, context.params?.token))) return new Response("Unauthorized", { status: 401 });
    if (cutoverMutable(request)) {
      const stable = stateOwner(context);
      return mutationHost(env, context.className, stable, context.containerId).mutateHomeState(stable, context.params!.token, request);
    }
    const path = new URL(request.url).pathname;
    if (workFolderControlPath(path)) {
      const machineId = context.params?.machineId;
      const bootstrap = path === previousBackupVerification && machineId ? await bootstrapSecret(env.HOME_SECRET, machineId) : undefined;
      return handleWorkFolderPlacement(request, env.STATE, stateOwner(context), bootstrap);
    }
    const devCode = context.params?.devCode === true || devCodeOn(env.DEV_CODE) ? await handleDevCode(request, env.STATE, String(env.HOME_HOST_SUFFIX) === "-hometest.later.dog" ? context.params?.home : undefined) : null;
    return devCode ?? handleState(request, env.STATE, stateOwner(context));
  },
  email: async (request: Request, env: Env, context: MachineContext<{ token: string; accountId: string }>) =>
    handleOwnerEmail(request, context.params, env.ACCOUNTS as unknown as OwnerMail),
  google: async (request: Request, env: Env, context: MachineContext<{ token: string; accountId: string }>) =>
    handleGoogle(request, context.params, env.ACCOUNTS as unknown as GoogleAccounts),
};

export class CloudHomeHost extends homeHost(Container) {}

CloudHomeHost.outboundHandlers = homeOutboundHandlers;

export class CloudHomeHostLarge extends CloudHomeHost {
  override readonly size: HomeSize = "large";
}

CloudHomeHostLarge.outboundHandlers = CloudHomeHost.outboundHandlers;
