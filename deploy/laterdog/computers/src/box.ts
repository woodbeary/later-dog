import { DurableObject } from "cloudflare:workers";
import { collect, outputText, within } from "./http";
import { BOX_DESKTOPS, ownBoxName, personalBox, placeIn, profileKey, shardName, validDog, type Placement } from "./box-routes";
import { BOX_PROFILES, FIRST_DOG_UID, codexGuardScript, homeScript, machineExec, machineProcess, machineRead, machineWrite, readUsage, reapScript, REAP_EVERY_MS, USAGE_SCRIPT, userFor, type BoxDog, type BoxUsage, type DogUsers, type MachineAnswer } from "./box-machine";
import type { ExecInput } from "./inputs";
import { dogQuotaBytes, parseDogQuotaUsage, readDogQuotaUsageScript, type DogQuotaUsage } from "./box-quota";
import { withoutFolderProgress } from "./folder-progress";
import { DOGS_UNLISTED, DOG_ELSEWHERE, DOG_MOVING, HOLDER_UNKNOWN, MOVE_LOST, MOVE_RUNNING, NO_ROOM_THERE, OWN_COMPUTER, dropDogMove, finishDogMove, holderOf, leftBehind, moveDog, moveRefusal, readVerifiedProfileMetadata, samePin, startDogMove, stillWorking, type BoxSpot, type CopyPin, type Departed, type DogPlacementMap, type DogPlacementRecord, type DogPlacementTier, type Holder, type MovePorts, type MoveRefusal, type MoveStep, type PromotedReason } from "./box-promote";
import { moveProfile, type MoveOutcome } from "./box-migrate";
import { NO_LIST, PACK_LIMIT_MS, adoptListScript, dropListScript, packInParts, type PackBox, type PackRun } from "./box-save";
import { changesBeside, changesIncomingKey, changesOver, changesSwitchKey, changesUnder, dropChanges, removeHome, savesChanges, type ChangesCopy } from "./box-changes";
import { copyInRanges } from "./box-copy-stream";
import { UNPACK_LIMIT_MS, unpackFromStream, type UnpackRun } from "./box-restore";
import { copyInParts, incomingKey, storeInParts } from "./box-store";
import { SETTLE_MS, copyFacts, copyObject, goBack, leaveScript, stopProgramsScript, wentBackLine, workingScript, type CopyRef, type WentBack } from "./box-go-back";
import { DISK_REPORT_SCRIPT, HEAVY_DOG_NOTICE_EVERY_MS, HEAVY_DOG_PROMOTE_BYTES, diskReportLine, heavyDogNoticeLine, RESTART_RETRY_MS, ROUND_LIMIT_MS, changedDogs, changedScript, diskNote, foundStoppedLine, holdScript, keepDailyCopy, keptLine, notSavedLine, oldestSavedFirst, restartMayGo, restartPutOffLine, filesLeftLine, countSendTries, type SendTries, KEEP_TRIES_END, SEND_TRIES, SEND_PASS_LIMIT_MS, SENDS_AT_ONCE, restoredLine, roundLine, saveDueForRound, savedLine, writeJournal, type BoxEventKind, type DogSaves, type DogSizes, type RestartKeep, MAKE_ROOM_AT, NO_ROOM_NOTE_EVERY_MS, ROOM_ENOUGH_AT, REST_AFTER_MS, ROOM_CHECK_EVERY_MS, restScript, rested, madeRoomLine, noRoomLine, type LeftHome, type Rested, type RestKept } from "./box-keeping";
import { WORK_FOLDER_FLUSH_TIMEOUT_MS, flushDogWorkFoldersScript, keepUnsentWorkScript, leftoversScript, readLeftovers } from "./box-place-clean";
import { KEEP_UNSENT_TIMEOUT_MS, PARTLY_PACKED_EXIT } from "./unsent-work";
import { POST_RESTORE_DEDUP_BUDGET_S, POST_RESTORE_DEDUP_MIN_BYTES, RECLAIM_CONTINUE_MS, RECLAIM_EVERY_MS, RECLAIM_TIMEOUT_MS, readReclaim, reclaimSpaceArgv, reclaimedSpaceLine, reclaimedTotal, type ReclaimOptions, type ReclaimReport } from "./box-space";
import { objectIdFor, placedObject, reportPlacement } from "../../../../shared/placement";
import { awakeForWorkLine, maySleep, ownAwakeLine, programsHold, programsScript, sleepPutOffLine, sleepsDespiteProgramsLine, sleptLine, type DogPrograms } from "./box-sleep";
import { trials } from "./trial-registry";
import { boxSpend } from "./usage-cost";

declare global {
  interface Env {
    BOX_DOG_QUOTA_BYTES?: string;
    BOX_INSTANCE?: string;
  }
}

export const BOX_AGENT_PORT = 7070;
export const BOX_INSTANCE = "standard-4";
export type BoxInstance = "lite" | "standard-1" | "standard-2" | "standard-3" | "standard-4" | ContainerStartResources;

const PRESET_INSTANCES = new Set(["lite", "standard-1", "standard-2", "standard-3", "standard-4"]);
const NAMED_CUSTOM_INSTANCES: Record<string, ContainerStartResources> = {
  lean: { vcpu: 2, memoryMib: 4096, diskMb: 20000 },
  "lean-20g": { vcpu: 2, memoryMib: 4096, diskMb: 20000 },
  micro: { vcpu: 1, memoryMib: 2048, diskMb: 12000 },
  "micro-12g": { vcpu: 1, memoryMib: 2048, diskMb: 12000 },
};

function validResources(value: unknown): value is ContainerStartResources {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const { vcpu, memoryMib, diskMb } = value as { vcpu?: unknown; memoryMib?: unknown; diskMb?: unknown };
  return (
    typeof vcpu === "number" && Number.isFinite(vcpu) && vcpu >= 0.0625 && vcpu <= 4 &&
    typeof memoryMib === "number" && Number.isInteger(memoryMib) && memoryMib >= 256 && memoryMib <= 12288 &&
    typeof diskMb === "number" && Number.isInteger(diskMb) && diskMb >= 2000 && diskMb <= 20000
  );
}

export function boxInstance(env?: { BOX_INSTANCE?: string }): BoxInstance {
  const raw = env?.BOX_INSTANCE?.trim();
  if (!raw) return BOX_INSTANCE;
  if (PRESET_INSTANCES.has(raw)) return raw as "lite" | "standard-1" | "standard-2" | "standard-3" | "standard-4";
  if (Object.hasOwn(NAMED_CUSTOM_INSTANCES, raw)) return { ...NAMED_CUSTOM_INSTANCES[raw]! };
  if (raw.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (validResources(parsed)) return { vcpu: parsed.vcpu, memoryMib: parsed.memoryMib, diskMb: parsed.diskMb };
    } catch {}
  }
  console.warn(`laterdog computers: [box] ignoring invalid BOX_INSTANCE "${raw}"; using ${BOX_INSTANCE}`);
  return BOX_INSTANCE;
}

export function boxInstanceKey(instance: BoxInstance): string {
  return typeof instance === "string" ? instance : `custom:${instance.vcpu}:${instance.memoryMib}:${instance.diskMb}`;
}
export const CRITICAL_RECLAIM_AT = 0.85;
export const CRITICAL_RECLAIM_MS = 2 * 60_000;
const EMERGENCY_RECLAIM: ReclaimOptions = { freshSkipS: 10, tmpMaxAgeS: 300, cleanSystemTmp: true };
const DOG_USED = "dog-used";
const USED_WRITE_EVERY_MS = 60_000;
const RECORD = "box";
const AGENT = ["/usr/bin/tini", "--", "node", "/usr/local/lib/laterdog/box-agent.mjs"];
const AGENT_TIMEOUT_MS = 15_000;
const RUN_TIMEOUT_MS = 320_000;
const AGENT_START_MS = 90_000;
const ALWAYS_ON_MS = 5 * 60 * 60_000;
const KEEP_AWAKE_MS = 30_000;
export const ALARM_WAIT_MS = 5 * 60_000;
export const UPKEEP_STUCK_MS = 3 * 60 * 60_000;
const SAVE_EVERY_MS = 10 * 60_000;
const SAVED_AT = "saved-at";
const DOG_SAVES = "dog-saves-2";
const DOG_SIZES = "dog-sizes";
const HEAVY_NOTICED_AT = "heavy-noticed-at";
const PUT_OFF_AT = "restart-put-off-at";
const SEEN_RUNNING = "seen-running-at";
const REAPED_AT = "reaped-at";
const ROOM_CHECKED_AT = "room-checked-at";
const RECLAIMED_AT = "reclaimed-at";
const RECLAIM_BUDGET = "reclaim-budget";
const NO_ROOM_NOTED_AT = "no-room-noted-at";
const ASKED_AT = "asked-at";
const UNSENT_TRIES = "unsent-tries";
const SLEPT_AT = "slept-at";
const SLEEP_TRIED_AT = "sleep-tried-at";
const BILLED_AT = "billed-at";
const LONGEST_BILL_MS = 10 * 60_000;
const SHA256 = /^[0-9a-f]{64}$/;
const HELD_ELSEWHERE = "another computer holds this dog now";
const HOLDER_UNCONFIRMED = "it could not be confirmed which computer holds this dog, so the save was not published";
const PLACEMENT = "placement";
const DOG_PLACEMENTS = "dog-placements";
const USERS = "dog-users";
const SHARED = "shared-layer";
const OWN_DOG = "own-dog";
const DOG_UNPACKED = "dog-unpacked";
const DOG_ASKED = "dog-asked";
export const MOVE_QUIET_ASK_MS = 5 * 60_000;
export const MOVE_QUIET_SCREEN_MS = 10 * 60_000;
export const MOVE_AFTER_DEPLOY_MS = 5 * 60_000;
const OWN_INSTANCE = { ...NAMED_CUSTOM_INSTANCES.lean! };
const MOVE_STEP_MS = {
  readiness: 5 * 60_000, prepare: 10 * 60_000, check: 5 * 60_000,
  depart: 2 * PACK_LIMIT_MS + 10 * 60_000, arrive: 2 * UNPACK_LIMIT_MS + 10 * 60_000, drop: PACK_LIMIT_MS + 10 * 60_000,
};
const DRAIN_MS = 15_000;
const CLOSE_LIMIT_MS = 90_000;
const MEASURE_LIMIT_MS = 2 * 60_000;
const REMOVE_LIMIT_MS = 10 * 60_000;
export interface SharedLayer { tools: Record<string, string[]>; logins: Record<string, string> }
const SHARED_TIMEOUT_MS = 600_000;
export const BOX_KEY_HEADER = "x-laterdog-box-key";
export const BOX_UID_HEADER = "x-laterdog-uid";

export function newBoxKey(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
const HOME_READY_MS = 60_000;
const ROOT_ENV = { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", HOME: "/root" };

const FILES_UNREAD = moveRefusal(503, "box_unresponsive", "The files outside the dog's saved home could not be listed.");
const LEFTOVER_HOME = moveRefusal(409, "leftover_home", "A home for this dog is already on that computer and has changed since its last save.");
const CHANGED_WHILE_MOVING = moveRefusal(409, "changed", "The dog's files changed while it was moving.");
const ARRIVAL_LOST = moveRefusal(409, "arrival_lost", "The computer it was moving to no longer holds its home.");
const MOVE_SLOW = moveRefusal(504, "move_timeout", "A step of the move did not finish in time.");
const MOVE_TOO_SOON = moveRefusal(503, "too_soon", "This version of the service went live too recently; move a dog at least five minutes after a deploy.");
const OLD_DEDICATED = moveRefusal(409, "legacy_dedicated", "This dog's record names a computer of its own from before; reconcile it by hand first.");
const OWN_SIGN_INS = moveRefusal(409, "own_computer", "This dog has its own computer, so sign-ins cannot be shared from it.");
const SHARE_WAITS = moveRefusal(409, "dog_moving", "A dog on this computer is moving, so sign-ins cannot be shared right now; try again in a few minutes.");

const bounded = async <T>(step: Promise<MoveStep<T>>, ms: number): Promise<MoveStep<T>> => (await within(step, ms)) ?? MOVE_SLOW;
const refusedBody = (refusal: MoveRefusal) => ({ error: { code: refusal.code, message: refusal.message } });
const refusedAnswer = (refusal: MoveRefusal): BoxAnswer => ({ status: refusal.status, body: refusedBody(refusal) });
const refusedMachine = (refusal: MoveRefusal): MachineAnswer => ({ status: refusal.status, body: refusedBody(refusal) });
const refusedResponse = (refusal: MoveRefusal): Response => Response.json(refusedBody(refusal), { status: refusal.status });

const DISK_UNREAD = moveRefusal(503, "box_unresponsive", "The computer did not say how much room its disk has.");

function roomRefusal(disk: BoxUsage, need = 0): MoveRefusal | undefined {
  if (!disk.diskTotalBytes || disk.diskUsedBytes === undefined) return DISK_UNREAD;
  return (disk.diskUsedBytes + need) / disk.diskTotalBytes < CRITICAL_RECLAIM_AT ? undefined : NO_ROOM_THERE;
}

interface Directory {
  holdersOf(dogs: string[]): Promise<Record<string, Holder>> | Record<string, Holder>;
  movingWith(dog: string, leaseId: string): Promise<boolean> | boolean;
  sharedTools(): Promise<SharedLayer>;
}

type Mover = Pick<PersonalBox, "moveReadiness" | "prepareArrival" | "departFor" | "arriveFrom" | "recheckSource" | "holdsArrival" | "dropCopy" | "removeIfEmpty">;

export interface MoveAsk { stop: boolean; reason: PromotedReason; perBox: number; checkOnly?: boolean }

export type MoveResult =
  | { ok: true; dog: string; tier: DogPlacementTier; placement?: DogPlacementRecord; bytes?: number; cleaned: boolean; already?: true }
  | MoveRefusal;



export interface SavedProfile { dog: string; bytes: number; sha256: string; savedAt: string; from?: string; movedAt?: string; changesBytes?: number }

interface BoxRecord {
  person: string;
  generation: number;
  startedAt: number;
  key?: string;
  image?: string;
  instance?: string;
}

export interface BoxDesktop {
  dog: string;
  display: number;
  viewerPort: number;
  openedAt: number;
  idleMs: number;
  restarts: number;
}

export interface BoxStatus {
  box: { uptimeMs: number; maxDesktops: number; idleMs: number; memory: { totalBytes: number; availableBytes: number } | null; streams?: number } & BoxUsage;
  desktops: BoxDesktop[];
}

export interface BoxAnswer {
  status: number;
  body: { desktop?: BoxDesktop; profile?: "present" | "restored" | "none"; closed?: boolean; done?: boolean; error?: { code: string; message: string } };
}

const NO_MACHINE: MachineAnswer = { status: 503, body: { error: { code: "box_starting", message: "The personal box is starting; try again in a few seconds." } } };

const RUN_UNANSWERED: BoxAnswer = { status: 504, body: { error: { code: "run_unconfirmed", message: "The computer was sent the command and did not answer" } } };
const BOX_STARTING: BoxAnswer = { status: 503, body: { error: { code: "box_starting", message: "The dog's place on the box is not ready; try again in a few seconds." } } };
const PROFILE_REFUSED: BoxAnswer = { status: 422, body: { error: { code: "profile_refused", message: "The dog's saved home could not be brought back, so its computer was not opened. The saved copy is kept." } } };

export class PersonalBox extends DurableObject<Env> {
  private homes = new Map<string, Promise<boolean>>();
  private readonly refusedHomes = new Set<string>();
  private sharedReplay: Promise<void> | undefined;
  private streams = 0;
  private readonly instance = crypto.randomUUID();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    reportPlacement(ctx, "box");
    const container = ctx.container;
    if (!container?.running) return;
    void ctx.blockConcurrencyWhile(async () => {
      try {
        await container.setInactivityTimeout(ALWAYS_ON_MS);
      } catch (error) {
        console.error(`laterdog computers: [box] could not re-arm the inactivity timeout: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

  private record(): BoxRecord | undefined {
    return this.ctx.storage.kv.get<BoxRecord>(RECORD);
  }

  private container(): Container {
    const container = this.ctx.container;
    if (!container) throw new Error("This Durable Object has no container; check the containers entry in wrangler.jsonc.");
    return container;
  }

  private ensuring: Promise<{ started: boolean; generation: number }> | undefined;

  ensure(person: string): Promise<{ started: boolean; generation: number }> {
    this.ctx.storage.kv.put(ASKED_AT, Date.now());
    if (!this.ensuring) {
      const once = this.startOnce(person).finally(() => { if (this.ensuring === once) this.ensuring = undefined; });
      this.ensuring = once;
    }
    return this.ensuring;
  }

  private goingToSleep: Promise<void> | undefined;

  private async startOnce(person: string): Promise<{ started: boolean; generation: number }> {
    if (this.goingToSleep) await this.goingToSleep;
    const container = this.container();
    const record = this.record() ?? { person, generation: 0, startedAt: Date.now() };
    const image = container.images.box;
    if (!image) throw new Error('No "box" image is configured for this Worker.');
    const slept = this.ctx.storage.kv.get<number>(SLEPT_AT) !== undefined;
    const foundStopped = !container.running && record.generation > 0 && !slept;
    const targetInstance = this.ownDog() ? boxInstance({ BOX_INSTANCE: "lean" }) : boxInstance(this.env);
    const targetInstanceKey = boxInstanceKey(targetInstance);
    if (container.running && record.key && record.image === image && record.instance === targetInstanceKey) {
      this.ctx.storage.kv.put(RECORD, record);
      return { started: false, generation: record.generation };
    }
    if (container.running) {
      if (Date.now() - (this.ctx.storage.kv.get<number>(PUT_OFF_AT) ?? 0) < RESTART_RETRY_MS) return { started: false, generation: record.generation };
      console.log(`laterdog computers: [box] restarting generation ${record.generation} on the current box program (${!record.key ? "started without a key" : record.image !== image ? "new image" : `machine size ${record.instance ?? "standard-3"} to ${targetInstanceKey}`}); holding its dogs and saving those with changes first`);
      const kept = await this.keepBeforeRestart();
      if (!restartMayGo(kept)) {
        this.ctx.storage.kv.put(PUT_OFF_AT, Date.now());
        await this.note("restart-put-off", undefined, restartPutOffLine(record.generation, kept, await this.usage()), true);
        return { started: false, generation: record.generation };
      }
      console.log(keptLine(kept));
      if (kept.givenUp) await this.note("files-left", undefined, filesLeftLine(record.generation, kept), true);
      await container.destroy().catch(() => undefined);
      this.homes.clear();
      this.sharedReplay = undefined;
    }
    this.ctx.storage.kv.delete(PUT_OFF_AT);
    this.ctx.storage.kv.delete(UNSENT_TRIES);
    if (foundStopped) {
      const copies = await this.saved().then((all) => all.map((copy) => ({ dog: copy.dog, savedAt: copy.savedAt, bytes: copy.bytes })), () => []);
      await this.note("found-stopped", undefined, foundStoppedLine(record.generation, this.ctx.storage.kv.get<number>(SEEN_RUNNING), copies), true);
    }
    const next = { ...record, person, generation: record.generation + 1, startedAt: Date.now(), key: newBoxKey(), image, instance: targetInstanceKey };
    this.ctx.storage.kv.put(RECORD, next);
    this.ctx.storage.kv.delete(SLEPT_AT);
    this.ctx.storage.kv.put(BILLED_AT, Date.now());
    container.start({
      image,
      instance: targetInstance,
      enableInternet: true,
      entrypoint: AGENT,
      env: { LATERDOG_BOX_PORT: String(BOX_AGENT_PORT), LATERDOG_BOX_DESKTOPS: String(BOX_DESKTOPS), LATERDOG_BOX_KEY: next.key },
      labels: { box: person, generation: String(next.generation) },
    });
    await container.setInactivityTimeout(ALWAYS_ON_MS);
    const started = Date.now();
    void Promise.resolve().then(() => container.monitor()).then(
      () => this.note("stopped", undefined, `laterdog computers: [box] generation ${next.generation} stopped after ${Date.now() - started} ms`, true),
      (error: unknown) => this.note("stopped", undefined, `laterdog computers: [box] generation ${next.generation} failed after ${Date.now() - started} ms: ${error instanceof Error ? error.message : String(error)}`, true),
    );
    this.homes.clear();
    this.sharedReplay = undefined;
    await this.note("started", undefined, `laterdog computers: [box] start generation ${next.generation} on ${image}`);
    await this.ctx.storage.setAlarm(Date.now() + KEEP_AWAKE_MS);
    return { started: true, generation: next.generation };
  }

  dog(name: string): BoxDog {
    const placed = userFor(this.ctx.storage.kv.get<DogUsers>(USERS) ?? { next: FIRST_DOG_UID, dogs: {} }, name);
    if (placed.changed) this.ctx.storage.kv.put(USERS, placed.users);
    return { name, uid: placed.uid };
  }

  private async agent(path: string, init?: RequestInit, timeoutMs = AGENT_TIMEOUT_MS): Promise<Response | undefined> {
    const container = this.ctx.container;
    if (!container?.running) return undefined;
    const headers = new Headers(init?.headers);
    headers.delete(BOX_KEY_HEADER);
    const key = this.record()?.key;
    if (key) headers.set(BOX_KEY_HEADER, key);
    try {
      return await within(container.getTcpPort(BOX_AGENT_PORT).fetch(`http://box${path}`, { ...init, headers }), timeoutMs);
    } catch {
      return undefined;
    }
  }

  private async answer(path: string, init?: RequestInit): Promise<BoxAnswer | undefined> {
    const response = await this.agent(path, init);
    if (!response) return undefined;
    return { status: response.status, body: (await response.json()) as BoxAnswer["body"] };
  }

  private async agentUp(waitMs: number): Promise<boolean> {
    const until = Date.now() + waitMs;
    for (;;) {
      if (await this.status()) return true;
      if (Date.now() > until) return false;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }

  async status(): Promise<BoxStatus | undefined> {
    const response = await this.agent("/status");
    if (response?.status !== 200) return undefined;
    const status = (await response.json()) as BoxStatus;
    return { ...status, box: { ...status.box, streams: this.streams, ...(await this.usage()) } };
  }

  private async usage(): Promise<BoxUsage> {
    try {
      const child = await this.container().exec(["/bin/sh", "-c", USAGE_SCRIPT], { env: ROOT_ENV });
      const out = new TextDecoder().decode(await new Response(child.stdout as ReadableStream<Uint8Array>).arrayBuffer());
      return readUsage(out);
    } catch (error) {
      console.error(`laterdog computers: [box] usage failed: ${error instanceof Error ? error.message : String(error)}`);
      return {};
    }
  }

  private async note(kind: BoxEventKind, dog: string | undefined, line: string, failed = false): Promise<void> {
    (failed ? console.error : console.log)(line);
    const person = this.record()?.person;
    if (!person) return;
    await writeJournal(this.env.BOX_STATE, person, { at: new Date().toISOString(), kind, ...(dog ? { dog } : {}), line }).catch((error: unknown) => {
      console.error(`laterdog computers: [box] journal write failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private seenRunning(): string {
    const seen = this.ctx.storage.kv.get<number>(SEEN_RUNNING);
    return seen ? new Date(seen).toISOString() : "never";
  }

  private person(): string {
    const record = this.record();
    if (!record) throw new Error("The box has not been started.");
    return record.person;
  }

  private saving: Promise<unknown> = Promise.resolve();
  private keeping = false;
  private readonly woke = Date.now();
  private readonly used = new Map<string, number>();
  private readonly leaving = new Map<string, Promise<unknown>>();

  save(dog: string, why = "asked"): Promise<SavedProfile | undefined> {
    const turn = this.saving.then(() => this.saveNow(dog, why));
    this.saving = turn.catch(() => undefined);
    return turn;
  }

  private async saveNow(dog: string, why: string, keep?: string): Promise<SavedProfile | undefined> {
    const started = Date.now();
    try {
      const saved = (await this.withheld(dog)) ?? (await this.saveOnce(dog, keep));
      if (saved === HELD_ELSEWHERE) {
        this.fenced.add(dog);
        console.log(notSavedLine(dog, why, saved));
        return undefined;
      }
      if (typeof saved === "string") {
        await this.note("not-saved", dog, notSavedLine(dog, why, `${saved}${diskNote(await this.usage())}`), true);
        return undefined;
      }
      const saves = this.ctx.storage.kv.get<DogSaves>(DOG_SAVES) ?? {};
      this.ctx.storage.kv.put(DOG_SAVES, { ...saves, [dog]: started });
      this.recordDogSize(dog, saved.bytes + (saved.changesBytes ?? 0));
      if (this.ownDog() === dog) {
        const unpacked = await this.homeBytes(dog);
        if (unpacked !== undefined) this.recordUnpacked(dog, unpacked);
      }
      await this.note("saved", dog, savedLine(dog, saved.bytes, Date.now() - started, why, saved.changesBytes));
      return saved;
    } catch (error) {
      await this.note("not-saved", dog, notSavedLine(dog, why, error instanceof Error ? error.message : String(error)), true);
      return undefined;
    }
  }

  private async root(script: string, timeoutMs = AGENT_TIMEOUT_MS): Promise<string | undefined> {
    try {
      const child = await this.container().exec(["/bin/bash", "-c", script], { env: ROOT_ENV });
      return await within(new Response(child.stdout as ReadableStream<Uint8Array>).text(), timeoutMs);
    } catch {
      return undefined;
    }
  }

  private packBox(): PackBox {
    return { sh: (script) => this.root(script), run: (argv) => this.container().exec(argv, { env: ROOT_ENV }) as Promise<PackRun> };
  }

  private async keepDaily(dog: string, keep?: string): Promise<void> {
    const daily = await keepDailyCopy(this.env.BOX_STATE, this.person(), dog, new Date(), keep).catch((error: unknown) => {
      console.error(`laterdog computers: [box] could not keep the daily copy of ${dog}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    });
    if (daily) await this.note("kept-daily", dog, `laterdog computers: [box] kept ${daily}`);
  }

  private async saveOnce(dog: string, keep?: string): Promise<SavedProfile | string> {
    const bucket = this.env.BOX_STATE;
    const key = profileKey(this.person(), dog);
    const whole = await bucket.head(key);
    const sha256 = whole?.customMetadata?.sha256 ?? "";
    if (whole && (await bucket.head(changesSwitchKey(this.person())))) {
      const changes = await changesOver(bucket, key, sha256);
      const savedAtMs = Date.parse(whole.customMetadata?.savedAt ?? "") || whole.uploaded.getTime();
      if (savesChanges({ on: true, whole: { sha256, savedAtMs, bytes: whole.size }, ...(changes ? { changesBytes: changes.bytes } : {}), nowMs: Date.now() })) {
        const saved = await this.saveChanges(dog, key, { sha256, bytes: whole.size }, keep);
        if (saved !== NO_LIST) return saved;
      }
    }
    return this.saveWhole(dog, key, keep);
  }

  private async saveChanges(dog: string, key: string, whole: { sha256: string; bytes: number }, keep?: string): Promise<SavedProfile | string> {
    const savedAt = new Date().toISOString();
    const bucket = this.env.BOX_STATE;
    const incoming = changesIncomingKey(this.person(), dog, this.ctx.id.toString());
    try {
      const packed = await storeInParts(bucket, incoming, (sink) => packInParts(this.packBox(), dog, sink, {}, undefined, whole.sha256));
      if (typeof packed === "string") return packed;
      await this.keepDaily(dog, keep);
      const withheld = await this.withheld(dog);
      if (withheld) return withheld;
      await copyInParts(bucket, incoming, changesBeside(key, whole.sha256), { sha256: packed.sha256, savedAt, over: whole.sha256 });
      return { dog, bytes: whole.bytes, sha256: whole.sha256, savedAt, changesBytes: packed.bytes };
    } finally {
      await bucket.delete(incoming).catch(() => undefined);
    }
  }

  private async saveWhole(dog: string, key: string, keep?: string, options: { settled?: boolean; publish?: () => Promise<boolean> } = {}): Promise<SavedProfile | string> {
    const savedAt = new Date().toISOString();
    const bucket = this.env.BOX_STATE;
    const incoming = incomingKey(this.person(), dog, this.ctx.id.toString());
    try {
      const packed = await storeInParts(bucket, incoming, (sink) => packInParts(this.packBox(), dog, sink));
      if (typeof packed === "string") return packed;
      if (options.settled && packed.changed) return "files changed while it was being packed";
      await this.keepDaily(dog, keep);
      const withheld = options.publish ? ((await options.publish()) ? undefined : HELD_ELSEWHERE) : await this.withheld(dog);
      if (withheld) return withheld;
      const moved = (await bucket.head(key))?.customMetadata;
      const kept: Record<string, string> = moved?.from && moved.movedAt ? { from: moved.from, movedAt: moved.movedAt } : {};
      await copyInParts(bucket, incoming, key, { sha256: packed.sha256, savedAt, ...kept });
      await dropChanges(bucket, key).catch(() => undefined);
      await this.root(adoptListScript(dog, packed.sha256));
      return { dog, bytes: packed.bytes, sha256: packed.sha256, savedAt };
    } finally {
      await bucket.delete(incoming).catch(() => undefined);
    }
  }

  private async presentDogs(): Promise<string[] | undefined> {
    const listed = await this.agent("/profiles");
    if (listed?.status !== 200) return undefined;
    return ((await listed.json()) as { profiles: Array<{ dog: string }> }).profiles.map((profile) => profile.dog);
  }

  private async holdDogs(dogs: string[], hold: boolean): Promise<void> {
    try {
      const child = await this.container().exec(["/bin/sh", "-c", holdScript(dogs.map((dog) => this.dog(dog).uid), hold)], { env: ROOT_ENV });
      await within(child.exitCode, AGENT_TIMEOUT_MS);
    } catch (error) {
      console.error(`laterdog computers: [box] could not ${hold ? "hold" : "let go of"} its dogs' programs: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async standing(dogs: string[]): Promise<{ held: string[]; moving: string[]; away: string[] } | undefined> {
    const asked = [...new Set(dogs)];
    if (!asked.length) return { held: [], moving: [], away: [] };
    const person = this.record()?.person;
    const holders = person ? await this.holdersFor(person, asked) : undefined;
    if (!person || !holders) return undefined;
    const held = asked.filter((dog) => this.isHere(person, dog, holders[dog]!));
    const moving = asked.filter((dog) => holders[dog]!.at === "moving");
    return { held, moving, away: asked.filter((dog) => !held.includes(dog) && !moving.includes(dog)) };
  }

  private async keepBeforeRestart(why = "before a restart"): Promise<RestartKeep> {
    const listed = await this.presentDogs();
    if (!listed) return { present: [], saved: [], failed: [], unlisted: true };
    const where = await this.standing([...listed, ...this.moveDogs]);
    if (!where) return { present: listed, saved: [], failed: listed.length ? listed : [...this.moveDogs] };
    const present = listed.filter((dog) => where.held.includes(dog));
    if (where.moving.length) return { present, saved: [], failed: [], moving: where.moving };
    if (!present.length) return { present, saved: [], failed: [] };
    this.keeping = true;
    try {
      await this.sendWorkFolders(present);
      await this.holdDogs(present, true);
      const changed = await this.changedSinceSaved(present).catch(() => present);
      const saved: string[] = [];
      const failed: string[] = [];
      for (const dog of changed) ((await this.save(dog, why)) ? saved : failed).push(dog);
      const kept: RestartKeep = { present, saved, failed, ...this.countUnsent(await this.sendWorkFolders(present)) };
      if (kept.givenUp) await this.keepUnsent(kept, why);
      if (!restartMayGo(kept)) await this.holdDogs(present, false);
      return kept;
    } finally {
      this.keeping = false;
    }
  }

  private async keepUnsent(kept: RestartKeep, why: string): Promise<void> {
    const tries = this.ctx.storage.kv.get<SendTries>(UNSENT_TRIES) ?? {};
    for (const dog of kept.unsent ?? []) {
      const packed = await this.packUnsentWork(dog);
      const saved = packed !== "none" && Boolean(await this.save(dog, why));
      if (packed === "all" && saved) continue;
      if ((tries[dog]?.tries ?? 0) >= KEEP_TRIES_END) (kept.lost ??= []).push(dog);
      else (kept.unkept ??= []).push(dog);
    }
  }

  private async packUnsentWork(dog: string): Promise<"all" | "some" | "none"> {
    try {
      const generation = this.record()?.generation ?? 0;
      const child = await this.container().exec(["/bin/bash", "-c", keepUnsentWorkScript(dog, this.dog(dog).uid, generation)], { env: ROOT_ENV });
      const out = collect(child.stdout as ReadableStream<Uint8Array> | null, 1024);
      const err = collect(child.stderr as ReadableStream<Uint8Array> | null, 1024);
      const code = await within(child.exitCode, KEEP_UNSENT_TIMEOUT_MS);
      if (code === undefined) {
        try { child.kill?.(); } catch {}
      }
      const [stdout, stderr] = await Promise.all([out.settle(2_000), err.settle(2_000)]);
      if (code === 0) {
        console.log(`laterdog computers: [box] unsent files of ${dog}: ${outputText(stdout).trim().slice(-300) || "none to pack"}`);
        return "all";
      }
      console.warn(`laterdog computers: [box] unsent files of ${dog} were not all packed: ${code === undefined ? "timed out" : `exit ${code} ${outputText(stderr).trim().slice(-300)}`}`);
      return code === PARTLY_PACKED_EXIT ? "some" : "none";
    } catch (error) {
      console.warn(`laterdog computers: [box] unsent files of ${dog} were not all packed: ${error instanceof Error ? error.message : String(error)}`);
      return "none";
    }
  }

  private async sendWorkFolders(dogs: string[]): Promise<{ failed: string[]; notStarted: string[] }> {
    const giveUpAt = Date.now() + SEND_PASS_LIMIT_MS;
    const tries = this.ctx.storage.kv.get<SendTries>(UNSENT_TRIES) ?? {};
    const waiting = [...dogs].sort((one, other) => (tries[one]?.tries ?? 0) - (tries[other]?.tries ?? 0));
    const failed: string[] = [];
    const notStarted: string[] = [];
    const sendNext = async (): Promise<void> => {
      for (let dog = waiting.shift(); dog !== undefined; dog = waiting.shift()) {
        if (Date.now() >= giveUpAt) notStarted.push(dog);
        else if (!(await this.flushDogWorkFolders(dog, true))) failed.push(dog);
      }
    };
    await Promise.all(Array.from({ length: SENDS_AT_ONCE }, () => sendNext()));
    return { failed, notStarted };
  }

  private countUnsent({ failed, notStarted }: { failed: string[]; notStarted: string[] }): Pick<RestartKeep, "unsent" | "givenUp"> {
    const unsent = [...failed, ...notStarted].sort();
    if (!unsent.length) {
      this.ctx.storage.kv.delete(UNSENT_TRIES);
      return {};
    }
    const tries = countSendTries(this.ctx.storage.kv.get<SendTries>(UNSENT_TRIES) ?? {}, failed, notStarted, Date.now());
    this.ctx.storage.kv.put(UNSENT_TRIES, tries);
    return { unsent, ...(unsent.every((dog) => (tries[dog]?.tries ?? 0) >= SEND_TRIES) ? { givenUp: true as const } : {}) };
  }

  private async changedSinceSaved(dogs: string[]): Promise<string[]> {
    if (!dogs.length) return [];
    const child = await this.container().exec(["/bin/bash", "-c", changedScript(dogs, this.ctx.storage.kv.get<DogSaves>(DOG_SAVES) ?? {})], { env: ROOT_ENV });
    const out = new TextDecoder().decode(await new Response(child.stdout as ReadableStream<Uint8Array>).arrayBuffer());
    return changedDogs(out, dogs);
  }

  private restedSince(dog: string): boolean {
    return Date.now() - (this.used.get(dog) ?? this.ctx.storage.kv.get<Record<string, number>>(DOG_USED)?.[dog] ?? this.woke) >= REST_AFTER_MS;
  }

  private recordDogSize(dog: string, bytes: number): void {
    const sizes = this.ctx.storage.kv.get<DogSizes>(DOG_SIZES) ?? {};
    if (sizes[dog] !== bytes) this.ctx.storage.kv.put(DOG_SIZES, { ...sizes, [dog]: bytes });
    const placement = this.ctx.storage.kv.get<Placement>(PLACEMENT);
    if (placement && Object.hasOwn(placement.dogs, dog) && placement.weights?.[dog] !== bytes) {
      this.ctx.storage.kv.put(PLACEMENT, { ...placement, weights: { ...placement.weights, [dog]: bytes } });
    }
    if (bytes < HEAVY_DOG_PROMOTE_BYTES || this.ownDog()) return;
    const now = Date.now();
    const noticed = this.ctx.storage.kv.get<Record<string, number>>(HEAVY_NOTICED_AT) ?? {};
    if (now - (noticed[dog] ?? 0) < HEAVY_DOG_NOTICE_EVERY_MS) return;
    this.ctx.storage.kv.put(HEAVY_NOTICED_AT, { ...noticed, [dog]: now });
    console.warn(heavyDogNoticeLine(dog, bytes));
  }

  private async flushDogWorkFolders(dog: string, boxStopping = false): Promise<boolean> {
    try {
      const child = await this.container().exec(["/bin/bash", "-c", flushDogWorkFoldersScript(dog, this.dog(dog).uid, { boxStopping })], { env: ROOT_ENV });
      const out = collect(child.stdout as ReadableStream<Uint8Array> | null, 1024);
      const err = collect((child.stderr as ReadableStream<Uint8Array> | null)?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) { const said = withoutFolderProgress(chunk); if (said) controller.enqueue(said); } })) ?? null, 2048);
      const code = await within(child.exitCode, WORK_FOLDER_FLUSH_TIMEOUT_MS);
      if (code === undefined) {
        try { child.kill?.(); } catch {}
        await Promise.all([out.settle(2_000), err.settle(2_000)]);
        console.warn(`laterdog computers: [box] working folder flush for ${dog} timed out; dirty folders are still on the box`);
      } else {
        const [, stderr] = await Promise.all([out.settle(2_000), err.settle(2_000)]);
        if (code !== 0) {
          const detail = outputText(stderr).trim().slice(-300);
          console.warn(`laterdog computers: [box] working folder flush for ${dog} exited ${code}; dirty folders are still on the box${detail ? ` (${detail})` : ""}`);
        }
      }
      return code === 0;
    } catch (error) {
      console.warn(`laterdog computers: [box] working folder flush for ${dog} failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private rest(dog: string, savedAt: number): Promise<Rested> {
    const turn = this.saving.then(async (): Promise<Rested> => {
      if (!(await this.standing([dog]))?.held.includes(dog)) return { kept: "in use" };
      if (!(await this.env.BOX_STATE.head(profileKey(this.person(), dog)))) return { kept: "unsaved" };
      if (!this.restedSince(dog)) return { kept: "in use" };
      this.homes.delete(dog);
      if (!(await this.flushDogWorkFolders(dog))) return { kept: "unsent" };
      const child = await this.container().exec(["/bin/bash", "-c", restScript(dog, this.dog(dog).uid, savedAt)], { env: ROOT_ENV });
      const outcome = rested(new TextDecoder().decode(await new Response(child.stdout as ReadableStream<Uint8Array>).arrayBuffer()));
      if (!("kept" in outcome)) await this.root(dropListScript(dog));
      return outcome;
    });
    this.saving = turn.catch(() => undefined);
    this.gate(dog, turn);
    return turn;
  }

  private gate(dog: string, turn: Promise<unknown>): void {
    const gate: Promise<unknown> = turn.catch(() => undefined).finally(() => {
      if (this.leaving.get(dog) === gate) this.leaving.delete(dog);
    });
    this.leaving.set(dog, gate);
  }

  goBack(dog: string, copy: CopyRef, stop: boolean): Promise<WentBack> {
    const turn = this.using(dog, (): WentBack => ({ went: false, why: "moved" }), () => this.onSaving(() => this.goBackNow(dog, copy, stop)));
    this.gate(dog, turn);
    return turn;
  }

  private async goBackNow(dog: string, copy: CopyRef, stop: boolean): Promise<WentBack> {
    const bucket = this.env.BOX_STATE;
    const person = this.person();
    this.markUsed(dog);
    const went = await goBack({
      facts: (key) => copyFacts(bucket, key),
      copy: (from, to, savedAt) => copyObject(bucket, from, to, savedAt),
      keys: async (prefix) => (await bucket.list({ prefix })).objects.map((object) => object.key),
      remove: (key) => removeHome(bucket, key),
      onBox: async (name) => ((await this.agentUp(AGENT_START_MS)) ? (await this.presentDogs())?.includes(name) : undefined),
      working: async (name) => (await this.root(workingScript(this.dog(name).uid)))?.trim() !== "idle",
      quiet: async (name) => {
        await this.answer(`/desktops/${encodeURIComponent(name)}`, { method: "DELETE" }).catch(() => undefined);
        await this.holdDogs([name], true);
        await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
      },
      letGo: (name) => this.holdDogs([name], false),
      saveNow: async (name, keep) => ((await this.saveNow(name, "before going back", keep)) ? (this.ctx.storage.kv.get<DogSaves>(DOG_SAVES) ?? {})[name] : undefined),
      takeOff: async (name, savedAt, ending) => {
        this.homes.delete(name);
        try {
          const child = await this.container().exec(["/bin/bash", "-c", leaveScript(name, this.dog(name).uid, savedAt, ending)], { env: ROOT_ENV });
          return rested(new TextDecoder().decode(await new Response(child.stdout as ReadableStream<Uint8Array>).arrayBuffer()));
        } catch {
          return { kept: "unknown" };
        }
      },
      bringBack: (name) => this.restore(name, { room: false }),
      moment: () => new Date().toISOString(),
    }, { person, dog, latest: profileKey(person, dog), copy, stop });
    await this.note(went.went === false ? "not-went-back" : "went-back", dog, wentBackLine(dog, went), went.went === false);
    return went;
  }

  private async untouchable(): Promise<string[]> {
    const listed = (await this.presentDogs()) ?? [];
    const where = await this.standing([...listed, ...this.moveDogs]);
    return where ? [...where.moving, ...where.away] : [...new Set([...listed, ...this.moveDogs])];
  }

  private async reclaimSpace(options: ReclaimOptions = {}): Promise<ReclaimReport | undefined> {
    try {
      const skipDogs = [...new Set([...this.homes.keys(), ...this.leaving.keys(), ...(options.skipDogs ?? [])])];
      const child = await this.container().exec(reclaimSpaceArgv({ ...options, skipDogs, keepDogs: await this.untouchable() }), { env: ROOT_ENV });
      const result = await within(
        Promise.all([
          new Response(child.stdout as ReadableStream<Uint8Array>).text(),
          child.stderr ? new Response(child.stderr as ReadableStream<Uint8Array>).text() : Promise.resolve(""),
        ]),
        RECLAIM_TIMEOUT_MS,
      );
      if (!result) {
        console.error("laterdog computers: [box] space reclaim timed out");
        return undefined;
      }
      const [out, err] = result;
      if (out.includes("dedup_status=")) return readReclaim(out);
      const detail = err.trim().slice(0, 300) || out.trim().slice(0, 300) || "no output";
      console.error(`laterdog computers: [box] space reclaim returned no report: ${detail}`);
      return undefined;
    } catch (error) {
      console.error(`laterdog computers: [box] space reclaim failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  private async makeRoom(open: string[], initialDisk?: BoxUsage): Promise<void> {
    let disk = initialDisk?.diskTotalBytes ? initialDisk : await this.usage();
    let total = disk.diskTotalBytes ?? 0;
    let held = disk.diskUsedBytes ?? 0;
    if (!total || held / total < MAKE_ROOM_AT) return;
    const critical = held / total >= CRITICAL_RECLAIM_AT;
    const reclaimInterval = critical
      ? CRITICAL_RECLAIM_MS
      : this.ctx.storage.kv.get<boolean>(RECLAIM_BUDGET)
        ? RECLAIM_CONTINUE_MS
        : RECLAIM_EVERY_MS;
    if (Date.now() - (this.ctx.storage.kv.get<number>(RECLAIMED_AT) ?? 0) >= reclaimInterval) {
      this.ctx.storage.kv.put(RECLAIMED_AT, Date.now());
      const report = await this.reclaimSpace(critical ? EMERGENCY_RECLAIM : {});
      this.ctx.storage.kv.put(RECLAIM_BUDGET, report?.dedupStatus === "budget");
      if (report) {
        const dropped = report.usedBefore !== undefined && report.usedAfter !== undefined && report.usedAfter < report.usedBefore;
        if (reclaimedTotal(report) > 0 || dropped) await this.note("made-room", undefined, reclaimedSpaceLine(report));
        const after = await this.usage();
        disk = after.diskTotalBytes ? after : { ...disk, ...(report.usedAfter === undefined ? {} : { diskUsedBytes: report.usedAfter }), ...(report.totalBytes === undefined ? {} : { diskTotalBytes: report.totalBytes }) };
        total = disk.diskTotalBytes ?? total;
        held = disk.diskUsedBytes ?? held;
        if (total && held / total < ROOM_ENOUGH_AT) return;
      }
    }
    if (this.ownDog()) return;
    const listed = await this.presentDogs();
    const present = listed && (await this.standing(listed))?.held;
    if (!present) return;
    const saves = this.ctx.storage.kv.get<DogSaves>(DOG_SAVES) ?? {};
    const resting = (dog: string) => !open.includes(dog) && saves[dog] !== undefined && this.restedSince(dog);
    const kept: Partial<Record<RestKept, number>> = {};
    const count = (reason: RestKept) => { kept[reason] = (kept[reason] ?? 0) + 1; };
    for (const dog of present) if (!resting(dog)) count("in use");
    const left: LeftHome[] = [];
    for (const dog of oldestSavedFirst(present.filter(resting), saves)) {
      if (this.keeping || held / total < ROOM_ENOUGH_AT) break;
      const outcome = await this.rest(dog, saves[dog]!).catch((): Rested => ({ kept: "unknown" }));
      if ("kept" in outcome) { count(outcome.kept); continue; }
      held -= outcome.goneBytes;
      left.push({ dog, bytes: outcome.goneBytes, savedAt: new Date(saves[dog]!).toISOString() });
    }
    if (left.length) await this.note("made-room", undefined, madeRoomLine(left, disk));
    else if (Date.now() - (this.ctx.storage.kv.get<number>(NO_ROOM_NOTED_AT) ?? 0) >= NO_ROOM_NOTE_EVERY_MS) {
      this.ctx.storage.kv.put(NO_ROOM_NOTED_AT, Date.now());
      await this.note("no-room", undefined, noRoomLine(kept, disk), true);
      const report = await this.root(DISK_REPORT_SCRIPT, 120_000);
      if (report !== undefined) console.log(diskReportLine(report));
    }
  }

  private async saveRound(open: string[]): Promise<void> {
    const started = Date.now();
    const listed = (await this.presentDogs()) ?? open;
    const where = await this.standing([...listed, ...open]);
    if (!where) return;
    const present = listed.filter((dog) => where.held.includes(dog));
    const changed = await this.changedSinceSaved(present).catch((error: unknown) => {
      console.error(`laterdog computers: [box] could not check which dogs changed: ${error instanceof Error ? error.message : String(error)}`);
      return present;
    });
    const saves = this.ctx.storage.kv.get<DogSaves>(DOG_SAVES) ?? {};
    const sizes = this.ctx.storage.kv.get<DogSizes>(DOG_SIZES) ?? {};
    const due = oldestSavedFirst([...new Set([...open.filter((dog) => where.held.includes(dog)), ...changed])].filter((dog) => saveDueForRound(dog, started, saves, sizes)), saves);
    if (!due.length) return;
    const saved: string[] = [];
    const failed: string[] = [];
    const waiting: string[] = [];
    for (const dog of due) {
      if (this.keeping || Date.now() - started > ROUND_LIMIT_MS) { waiting.push(dog); continue; }
      this.fenced.delete(dog);
      if (await this.save(dog, open.includes(dog) ? "desktop open" : "files changed")) saved.push(dog);
      else (this.fenced.delete(dog) ? waiting : failed).push(dog);
    }
    await this.note("round", undefined, roundLine(saved, failed, Date.now() - started, waiting), failed.length > 0);
  }

  private async openSaved(key: string, sha256: string): Promise<ReadableStream<Uint8Array> | undefined> {
    const head = await this.env.BOX_STATE.head(key);
    return head?.customMetadata?.sha256 === sha256 ? copyInRanges(this.env.BOX_STATE, key, head) : undefined;
  }

  async restore(dog: string, { room = true, pinned }: { room?: boolean; pinned?: CopyPin } = {}): Promise<"present" | "restored" | "none" | "refused"> {
    const listed = await this.agent("/profiles");
    if (listed?.status !== 200) {
      await listed?.body?.cancel();
      console.error(`laterdog computers: [box] could not restore ${dog}: the box did not list its homes (${listed?.status ?? "no answer"})`);
      return "refused";
    }
    if (((await listed.json()) as { profiles: Array<{ dog: string }> }).profiles.some((profile) => profile.dog === dog)) return "present";
    const key = profileKey(this.person(), dog);
    const saved = await this.env.BOX_STATE.head(key);
    if (!saved) {
      await this.note("restored", dog, restoredLine(dog, undefined, "started"));
      return "none";
    }
    const sha256 = saved.customMetadata?.sha256 ?? "";
    if (!SHA256.test(sha256)) {
      await this.note("not-restored", dog, restoredLine(dog, { dog, savedAt: saved.customMetadata?.savedAt ?? saved.uploaded.toISOString(), bytes: saved.size }, "refused (no valid checksum)"), true);
      return "refused";
    }
    const changes = await changesOver(this.env.BOX_STATE, key, sha256);
    const copy = { dog, savedAt: changes?.savedAt || (saved.customMetadata?.savedAt ?? saved.uploaded.toISOString()), bytes: saved.size + (changes?.bytes ?? 0) };
    if (pinned && !samePin(pinned, { sha256, ...(changes ? { changes: changes.sha256 } : {}) })) {
      await this.note("not-restored", dog, restoredLine(dog, copy, "refused (not the copy this move saved)"), true);
      return "refused";
    }
    const beforeDisk = await this.usage();
    if (room && beforeDisk.diskTotalBytes && beforeDisk.diskUsedBytes !== undefined && beforeDisk.diskUsedBytes / beforeDisk.diskTotalBytes >= MAKE_ROOM_AT) {
      const open = (await this.status())?.desktops.map((desktop) => desktop.dog) ?? [];
      await this.makeRoom(open, beforeDisk).catch(() => undefined);
    }
    const whole = await this.openSaved(key, sha256);
    if (!whole) {
      await this.note("not-restored", dog, restoredLine(dog, copy, "refused (the saved copy was replaced before it was read)"), true);
      return "refused";
    }
    this.ctx.storage.kv.put(DOG_SAVES, { ...this.ctx.storage.kv.get<DogSaves>(DOG_SAVES), [dog]: Date.now() });
    const went = await unpackFromStream((argv, stdin) => this.container().exec(argv, { env: ROOT_ENV, stdin }) as Promise<UnpackRun>, dog, { uid: this.dog(dog).uid, gid: this.dog(dog).uid }, whole, sha256, undefined, undefined, changes ? { sha256: changes.sha256, open: () => this.openSaved(changes.key, changes.sha256) } : undefined);
    const restored = went === true;
    if (restored) {
      const saves = this.ctx.storage.kv.get<DogSaves>(DOG_SAVES) ?? {};
      this.ctx.storage.kv.put(DOG_SAVES, { ...saves, [dog]: Date.now() });
      this.recordDogSize(dog, copy.bytes);
      await this.root(dropListScript(dog));
      if (copy.bytes >= POST_RESTORE_DEDUP_MIN_BYTES) {
        const deduped = await this.reclaimSpace({ cleanCaches: false, cleanTmp: false, cleanRestedPlaces: false, dedupBudgetS: POST_RESTORE_DEDUP_BUDGET_S }).catch(() => undefined);
        if (deduped && deduped.dedupBytes > 0) await this.note("made-room", dog, reclaimedSpaceLine(deduped));
      }
    }
    await this.note(restored ? "restored" : "not-restored", dog, restoredLine(dog, copy, restored ? "restored" : `could not restore (${went})`), !restored);
    return restored ? "restored" : "refused";
  }

  async saved(): Promise<SavedProfile[]> {
    const prefix = `box/${this.person()}/profiles/`;
    const listed = await this.env.BOX_STATE.list({ prefix, include: ["customMetadata"] });
    const changes = await changesUnder(this.env.BOX_STATE, prefix).catch(() => new Map<string, ChangesCopy>());
    return listed.objects.map((object) => {
      const sha256 = object.customMetadata?.sha256 ?? "";
      const more = SHA256.test(sha256) ? changes.get(changesBeside(object.key, sha256)) : undefined;
      return {
        dog: object.key.split("/").pop()!.replace(/\.tgz$/, ""),
        bytes: object.size,
        sha256,
        savedAt: more?.savedAt ?? object.customMetadata?.savedAt ?? object.uploaded.toISOString(),
        ...(object.customMetadata?.from ? { from: object.customMetadata.from } : {}),
        ...(object.customMetadata?.movedAt ? { movedAt: object.customMetadata.movedAt } : {}),
        ...(more ? { changesBytes: more.bytes } : {}),
      };
    });
  }

  private count(of: Map<string, number>, dog: string, by: number): void {
    const left = (of.get(dog) ?? 0) + by;
    if (left > 0) of.set(dog, left);
    else of.delete(dog);
  }

  private async using<T>(dog: string, refused: (refusal: MoveRefusal) => T, work: () => Promise<T>, person?: string): Promise<T> {
    this.count(this.busy, dog, 1);
    try {
      const refusal = await this.refusal(dog, person);
      return refusal ? refused(refusal) : await work();
    } finally {
      this.count(this.busy, dog, -1);
    }
  }

  private noteAsked(dog: string): void {
    this.ctx.storage.kv.put(DOG_ASKED, { ...this.ctx.storage.kv.get<Record<string, number>>(DOG_ASKED), [dog]: Date.now() });
  }

  open(dog: string): Promise<BoxAnswer | undefined> {
    return this.using(dog, refusedAnswer, () => {
      this.noteAsked(dog);
      return this.openNow(dog);
    });
  }

  private async openNow(dog: string): Promise<BoxAnswer | undefined> {
    if (!(await this.agentUp(AGENT_START_MS))) return undefined;
    if (!(await this.dogHome(dog))) return this.refusedHomes.has(dog) ? PROFILE_REFUSED : BOX_STARTING;
    const restored = await this.restore(dog);
    if (restored === "refused") return PROFILE_REFUSED;
    const opened = await this.answer(`/desktops/${encodeURIComponent(dog)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ uid: this.dog(dog).uid }) });
    return opened?.body.desktop ? { ...opened, body: { ...opened.body, profile: restored } } : opened;
  }

  close(dog: string): Promise<BoxAnswer | undefined> {
    return this.using(dog, refusedAnswer, async () => {
      const closed = await this.answer(`/desktops/${encodeURIComponent(dog)}`, { method: "DELETE" });
      if (closed?.status === 200) await this.save(dog, "desktop closed");
      return closed;
    });
  }

  run(dog: string, body: unknown): Promise<{ status: number; text: string } | undefined> {
    return this.using(dog, (refusal) => ({ status: refusal.status, text: JSON.stringify(refusedBody(refusal)) }), () => {
      this.noteAsked(dog);
      return this.runNow(dog, body);
    });
  }

  private async runNow(dog: string, body: unknown): Promise<{ status: number; text: string } | undefined> {
    const call = () => this.agent(`/desktops/${encodeURIComponent(dog)}/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, RUN_TIMEOUT_MS);
    if (!(await this.agentUp(AGENT_START_MS))) return undefined;
    let response = await call();
    if (response?.status === 404) {
      await response.body?.cancel();
      const opened = await this.open(dog);
      if (opened?.status !== 200) return opened ? { status: opened.status, text: JSON.stringify(opened.body) } : undefined;
      response = await call();
    }
    return response ? { status: response.status, text: await response.text() } : { status: RUN_UNANSWERED.status, text: JSON.stringify(RUN_UNANSWERED.body) };
  }

  input(dog: string, body: unknown): Promise<BoxAnswer | undefined> {
    return this.using(dog, refusedAnswer, () => {
      this.noteAsked(dog);
      return this.answer(`/desktops/${encodeURIComponent(dog)}/input`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    });
  }

  screenshot(dog: string): Promise<{ status: number; png?: ArrayBuffer; body?: BoxAnswer["body"] } | undefined> {
    return this.using(dog, (refusal): { status: number; png?: ArrayBuffer; body?: BoxAnswer["body"] } => refusedAnswer(refusal), async () => {
      const response = await this.agent(`/desktops/${encodeURIComponent(dog)}/screenshot`);
      if (!response) return undefined;
      if (response.status === 200) return { status: 200, png: await response.arrayBuffer() };
      return { status: response.status, body: (await response.json()) as BoxAnswer["body"] };
    });
  }

  place(dog: string, perBox: number): number {
    const placed = placeIn(this.ctx.storage.kv.get<Placement>(PLACEMENT) ?? { dogs: {} }, dog, perBox, Date.now(), { byWeight: false });
    if (placed.changed) this.ctx.storage.kv.put(PLACEMENT, placed.placement);
    return placed.shard;
  }

  placements(): Placement {
    return this.ctx.storage.kv.get<Placement>(PLACEMENT) ?? { dogs: {} };
  }

  dogPlacements(): DogPlacementMap {
    return this.ctx.storage.kv.get<DogPlacementMap>(DOG_PLACEMENTS) ?? {};
  }

  private readonly movers = new Map<string, string>();
  private readonly fenced = new Set<string>();
  private readonly busy = new Map<string, number>();
  private readonly dogStreams = new Map<string, number>();
  private readonly moveDogs = new Set<string>();
  private readonly moveTurns = new Map<string, Promise<unknown>>();
  private sharing = 0;

  private writePlacement(record: DogPlacementRecord): void {
    this.ctx.storage.kv.put(DOG_PLACEMENTS, { ...this.dogPlacements(), [record.dog]: record });
  }

  private settledPlacement(dog: string): DogPlacementRecord | undefined {
    const record = this.dogPlacements()[dog];
    if (!record?.migrating || this.movers.get(dog) === record.migrating.leaseId) return record;
    const cleared = dropDogMove(record, Date.now());
    this.writePlacement(cleared);
    return cleared;
  }

  private releaseMove(dog: string, leaseId: string): void {
    const record = this.dogPlacements()[dog];
    if (record?.migrating?.leaseId === leaseId) this.writePlacement(dropDogMove(record, Date.now()));
    this.movers.delete(dog);
  }

  holdersOf(dogs: string[]): Record<string, Holder> {
    const shards = this.placements().dogs;
    return Object.fromEntries(dogs.map((dog) => [dog, holderOf(this.settledPlacement(dog), shards[dog] ?? 0)]));
  }

  movingWith(dog: string, leaseId: string): boolean {
    return this.movers.get(dog) === leaseId && this.settledPlacement(dog)?.migrating?.leaseId === leaseId;
  }

  route(dog: string, perBox: number): { own: boolean; shard: number } {
    const record = this.dogPlacements()[dog];
    if (record?.tier === "dedicated" && !record.computerId) return { own: true, shard: this.placements().dogs[dog] ?? 0 };
    return { own: false, shard: this.place(dog, perBox) };
  }

  ownDogs(): string[] {
    return Object.values(this.dogPlacements())
      .filter((record) => !record.computerId && (record.tier === "dedicated" || record.migrating?.to === "dedicated" || record.leftover === "own"))
      .map((record) => record.dog);
  }

  async importComputer(person: string, dog: string, computerId: string): Promise<MoveOutcome> {
    const holder = this.holdersOf([dog])[dog]!;
    if (holder.at === "own") return OWN_COMPUTER;
    if (holder.at !== "shared" || this.movers.has(dog)) return MOVE_RUNNING;
    const leaseId = crypto.randomUUID();
    this.movers.set(dog, leaseId);
    this.writePlacement(startDogMove(this.dogPlacements()[dog], dog, { to: "shared", leaseId, startedAt: Date.now() }));
    try {
      return await moveProfile({ computer: placedObject(this.env.COMPUTER, computerId), computerId, dog, person, bucket: this.env.BOX_STATE });
    } finally {
      this.releaseMove(dog, leaseId);
    }
  }

  private named(name: string): boolean {
    return objectIdFor(this.env.BOX, name) === this.ctx.id.toString();
  }

  private directoryOf(person: string): Directory {
    return this.named(`box:${person}`) ? this : (personalBox(this.env.BOX, person) as unknown as Directory);
  }

  private async holdersFor(person: string, dogs: string[]): Promise<Record<string, Holder> | undefined> {
    try {
      return await this.directoryOf(person).holdersOf(dogs);
    } catch (error) {
      console.error(`laterdog computers: [box] could not ask which computer holds ${dogs.join(", ")}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  private isHere(person: string, dog: string, holder: Holder): boolean {
    if (holder.at === "own") return this.named(ownBoxName(person, dog));
    return holder.at === "shared" && this.named(shardName(person, holder.shard));
  }

  async refusal(dog: string, person = this.record()?.person): Promise<MoveRefusal | undefined> {
    if (!person) return undefined;
    const holder = (await this.holdersFor(person, [dog]))?.[dog];
    if (!holder) return HOLDER_UNKNOWN;
    if (holder.at === "moving") return DOG_MOVING;
    return this.isHere(person, dog, holder) ? undefined : DOG_ELSEWHERE;
  }

  private async withheld(dog: string): Promise<string | undefined> {
    const refusal = await this.refusal(dog);
    if (!refusal) return undefined;
    return refusal === HOLDER_UNKNOWN ? HOLDER_UNCONFIRMED : HELD_ELSEWHERE;
  }

  saveAsked(dog: string): Promise<{ saved?: SavedProfile; refusal?: MoveRefusal }> {
    return this.using(dog, (refusal): { saved?: SavedProfile; refusal?: MoveRefusal } => ({ refusal }), async () => {
      const saved = await this.save(dog);
      return saved ? { saved } : {};
    });
  }

  async running(): Promise<boolean> {
    return Boolean(this.ctx.container?.running);
  }

  private ownDog(): string | undefined {
    return this.ctx.storage.kv.get<string>(OWN_DOG);
  }

  private async moveStillLive(person: string, dog: string, leaseId: string): Promise<boolean> {
    try {
      return await this.directoryOf(person).movingWith(dog, leaseId);
    } catch {
      return false;
    }
  }

  private moveTurn<T>(dog: string, work: () => Promise<T>): Promise<T> {
    const turn = (this.moveTurns.get(dog) ?? Promise.resolve()).then(work);
    this.moveTurns.set(dog, turn.catch(() => undefined));
    return turn;
  }

  private onSaving<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.saving.then(work);
    this.saving = turn.catch(() => undefined);
    return turn;
  }

  private inUse(dog: string): string | undefined {
    if (this.dogStreams.get(dog)) return "a process stream is open";
    if (this.busy.get(dog)) return "a call is in flight";
    if (this.sharing) return "a sign-in is being shared";
    return undefined;
  }

  private askedRecently(dog: string): boolean {
    return Date.now() - (this.ctx.storage.kv.get<Record<string, number>>(DOG_ASKED)?.[dog] ?? 0) < MOVE_QUIET_ASK_MS;
  }

  private settle(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  }

  private forget(dog: string): void {
    this.homes.delete(dog);
    this.refusedHomes.delete(dog);
  }

  private async runsPrograms(dog: string): Promise<boolean> {
    return (await this.root(workingScript(this.dog(dog).uid)))?.trim() !== "idle";
  }

  private async useRefusal(dog: string): Promise<MoveStep<{ screen: boolean }>> {
    if (this.askedRecently(dog)) return stillWorking("it was used in the last 5 minutes");
    const status = await this.status();
    if (!status) return DOGS_UNLISTED;
    const screen = status.desktops.find((desktop) => desktop.dog === dog);
    if (screen && screen.idleMs < MOVE_QUIET_SCREEN_MS) return stillWorking("its screen was used in the last 10 minutes");
    return { ok: true, screen: Boolean(screen) };
  }

  private async closeDesktop(dog: string): Promise<void> {
    await this.agent(`/desktops/${encodeURIComponent(dog)}`, { method: "DELETE" }, CLOSE_LIMIT_MS);
  }

  private async homeBytes(dog: string): Promise<number | undefined> {
    const kilobytes = Number((await this.root(`du -sk '${BOX_PROFILES}/${dog}' 2>/dev/null | cut -f1`, MEASURE_LIMIT_MS))?.trim());
    return Number.isFinite(kilobytes) && kilobytes > 0 ? kilobytes * 1024 : undefined;
  }

  private knownBytes(dog: string): { bytes?: number } {
    const bytes = this.ctx.storage.kv.get<Record<string, number>>(DOG_UNPACKED)?.[dog];
    return bytes === undefined ? {} : { bytes };
  }

  private recordUnpacked(dog: string, bytes: number): void {
    this.ctx.storage.kv.put(DOG_UNPACKED, { ...this.ctx.storage.kv.get<Record<string, number>>(DOG_UNPACKED), [dog]: bytes });
  }

  private async leftovers(dog: string): Promise<ReturnType<typeof readLeftovers>> {
    return readLeftovers(await this.root(leftoversScript(dog, this.dog(dog).uid), MEASURE_LIMIT_MS));
  }

  async moveReadiness(dog: string, stop: boolean): Promise<MoveStep<{ present: boolean; bytes?: number }>> {
    const using = this.inUse(dog);
    if (!stop && using) return stillWorking(using);
    if (!this.ctx.container?.running) return { ok: true, present: false, ...this.knownBytes(dog) };
    const listed = await this.presentDogs();
    if (!listed) return DOGS_UNLISTED;
    const present = listed.includes(dog);
    if (!stop) {
      const used = await this.useRefusal(dog);
      if (!used.ok) return used;
      if (!used.screen && (await this.runsPrograms(dog))) return stillWorking("a program is still running");
    }
    const left = await this.leftovers(dog);
    if (!left) return FILES_UNREAD;
    const stray = left.found.filter((item) => item.kind !== "folder");
    if (stray.length) return leftBehind(stray, stray.length);
    const measured = present ? await this.homeBytes(dog) : undefined;
    return { ok: true, present, ...(measured === undefined ? this.knownBytes(dog) : { bytes: measured }) };
  }

  async prepareArrival(person: string, dog: string, leaseId: string, own: boolean, need?: number): Promise<MoveStep<{ generation: number }>> {
    return this.moveTurn(dog, async (): Promise<MoveStep<{ generation: number }>> => {
      if (!(await this.moveStillLive(person, dog, leaseId))) return MOVE_LOST;
      this.moveDogs.add(dog);
      if (own) await this.emptyOwnBox(dog);
      await this.ensure(person);
      if (!(await this.agentUp(AGENT_START_MS))) return DOGS_UNLISTED;
      this.forget(dog);
      const listed = await this.presentDogs();
      if (!listed) return DOGS_UNLISTED;
      if (listed.includes(dog) && !(await this.onSaving(() => this.removeHomeIfSaved(dog)))) return LEFTOVER_HOME;
      let disk = await this.usage();
      if (!own && disk.diskTotalBytes && (disk.diskUsedBytes ?? 0) / disk.diskTotalBytes >= MAKE_ROOM_AT) {
        await this.makeRoom((await this.status())?.desktops.map((desktop) => desktop.dog) ?? [], disk).catch(() => undefined);
        disk = await this.usage();
      }
      return roomRefusal(disk, need) ?? { ok: true, generation: this.record()!.generation };
    });
  }

  private async emptyOwnBox(dog: string): Promise<void> {
    this.ctx.storage.kv.put(OWN_DOG, dog);
    if (!this.ctx.container?.running) return;
    this.ctx.storage.kv.put(SLEPT_AT, Date.now());
    await this.ctx.container.destroy();
    this.homes.clear();
    this.sharedReplay = undefined;
  }

  async departFor(person: string, dog: string, leaseId: string, stop: boolean): Promise<MoveStep<Departed>> {
    return this.moveTurn(dog, async (): Promise<MoveStep<Departed>> => {
      if (!(await this.moveStillLive(person, dog, leaseId))) return MOVE_LOST;
      this.moveDogs.add(dog);
      if (stop) {
        if (this.ctx.container?.running) {
          await this.closeDesktop(dog);
          await this.root(stopProgramsScript(this.dog(dog).uid));
        }
        for (const until = Date.now() + DRAIN_MS; this.inUse(dog) && Date.now() < until; ) await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const using = this.inUse(dog);
      if (using) return stillWorking(using);
      return this.onSaving(() => this.departNow(person, dog, leaseId, stop));
    });
  }

  private async departNow(person: string, dog: string, leaseId: string, stop: boolean): Promise<MoveStep<Departed>> {
    const using = this.inUse(dog);
    if (using) return stillWorking(using);
    let present = false;
    if (this.ctx.container?.running) {
      const listed = await this.presentDogs();
      if (!listed) return DOGS_UNLISTED;
      present = listed.includes(dog);
      if (!stop) {
        const used = await this.useRefusal(dog);
        if (!used.ok) return used;
      }
      if (!(await this.moveStillLive(person, dog, leaseId))) return MOVE_LOST;
      await this.closeDesktop(dog);
      if (stop) await this.root(stopProgramsScript(this.dog(dog).uid));
      if (await this.runsPrograms(dog)) return stillWorking("a program is still running");
      this.homes.delete(dog);
      await this.flushDogWorkFolders(dog);
      const left = await this.leftovers(dog);
      if (!left) return FILES_UNREAD;
      if (left.count) return leftBehind(left.found, left.count);
    }
    return present ? this.saveToLeave(person, dog, leaseId) : this.leaveFromStorage(person, dog);
  }

  private async saveToLeave(person: string, dog: string, leaseId: string): Promise<MoveStep<Departed>> {
    const unpackedBytes = await this.homeBytes(dog);
    await this.settle();
    const started = Date.now();
    const saved = await this.saveWhole(dog, profileKey(person, dog), undefined, { settled: true, publish: () => this.moveStillLive(person, dog, leaseId) })
      .catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
    if (typeof saved === "string") {
      await this.note("not-saved", dog, notSavedLine(dog, "before moving", `${saved}${diskNote(await this.usage())}`), true);
      return moveRefusal(502, "save_failed", `The dog could not be saved before moving: ${saved}.`);
    }
    this.ctx.storage.kv.put(DOG_SAVES, { ...this.ctx.storage.kv.get<DogSaves>(DOG_SAVES), [dog]: started });
    this.recordDogSize(dog, saved.bytes);
    if (unpackedBytes !== undefined) this.recordUnpacked(dog, unpackedBytes);
    await this.note("saved", dog, savedLine(dog, saved.bytes, Date.now() - started, "before moving"));
    return { ok: true, present: true, copy: { sha256: saved.sha256 }, bytes: saved.bytes, ...(unpackedBytes === undefined ? {} : { unpackedBytes }) };
  }

  private async leaveFromStorage(person: string, dog: string): Promise<MoveStep<Departed>> {
    const stored = await readVerifiedProfileMetadata(this.env.BOX_STATE, profileKey(person, dog));
    if (!stored.ok) return moveRefusal(stored.status, stored.code, stored.message);
    const { sha256, changes, bytes } = stored.profile;
    const known = this.knownBytes(dog).bytes;
    return { ok: true, present: false, copy: { sha256, ...(changes ? { changes: changes.sha256 } : {}) }, bytes, ...(known === undefined ? {} : { unpackedBytes: known }) };
  }

  async arriveFrom(person: string, dog: string, leaseId: string, copy: CopyPin): Promise<MoveStep<{ generation: number; unpackedBytes?: number }>> {
    return this.moveTurn(dog, async (): Promise<MoveStep<{ generation: number; unpackedBytes?: number }>> => {
      if (!(await this.moveStillLive(person, dog, leaseId))) return MOVE_LOST;
      this.forget(dog);
      const brought = await this.restore(dog, { room: false, pinned: copy });
      if (brought !== "restored") return moveRefusal(502, "restore_failed", "The saved copy could not be brought onto the computer it was moving to.");
      const short = roomRefusal(await this.usage());
      if (short) return short;
      this.markUsed(dog);
      const unpackedBytes = await this.homeBytes(dog);
      if (unpackedBytes !== undefined) this.recordUnpacked(dog, unpackedBytes);
      return { ok: true, generation: this.record()!.generation, ...(unpackedBytes === undefined ? {} : { unpackedBytes }) };
    });
  }

  async recheckSource(person: string, dog: string, leaseId: string, present: boolean): Promise<MoveStep> {
    return this.moveTurn(dog, async (): Promise<MoveStep> => {
      if (!(await this.moveStillLive(person, dog, leaseId))) return MOVE_LOST;
      const using = this.inUse(dog);
      if (using) return stillWorking(using);
      if (!this.ctx.container?.running) return { ok: true };
      const listed = await this.presentDogs();
      if (!listed) return DOGS_UNLISTED;
      if (await this.runsPrograms(dog)) return stillWorking("a program started");
      if (listed.includes(dog) && (!present || (await this.changedSinceSaved([dog]).catch(() => [dog])).length)) return CHANGED_WHILE_MOVING;
      const left = await this.leftovers(dog);
      if (!left) return FILES_UNREAD;
      return left.count ? leftBehind(left.found, left.count) : { ok: true };
    });
  }

  async holdsArrival(dog: string, generation: number): Promise<MoveStep> {
    if (!this.ctx.container?.running || this.record()?.generation !== generation) return ARRIVAL_LOST;
    return (await this.presentDogs())?.includes(dog) ? { ok: true } : ARRIVAL_LOST;
  }

  async dropCopy(person: string, dog: string): Promise<MoveStep> {
    return this.moveTurn(dog, () => this.onSaving(async (): Promise<MoveStep> => {
      this.moveDogs.delete(dog);
      const holder = (await this.holdersFor(person, [dog]))?.[dog];
      if (!holder || holder.at === "moving") return HOLDER_UNKNOWN;
      if (this.isHere(person, dog, holder)) return { ok: true };
      const writer = this.ctx.id.toString();
      await this.env.BOX_STATE.delete(incomingKey(person, dog, writer)).catch(() => undefined);
      await this.env.BOX_STATE.delete(changesIncomingKey(person, dog, writer)).catch(() => undefined);
      if (this.ctx.container?.running) {
        const listed = await this.presentDogs();
        if (!listed) return DOGS_UNLISTED;
        if (listed.includes(dog) && !(await this.removeHomeIfSaved(dog))) return LEFTOVER_HOME;
      }
      if (this.ownDog() === dog) await this.removeOwnBox(dog);
      return { ok: true };
    }));
  }

  async removeIfEmpty(): Promise<boolean> {
    if (this.holdsWork()) return false;
    if (this.ctx.container?.running) {
      const listed = await this.presentDogs();
      if (!listed || listed.length || this.holdsWork()) return false;
    }
    await this.stop();
    return true;
  }

  private holdsWork(): boolean {
    return this.streams > 0 || this.keeping || this.ensuring !== undefined || this.busy.size > 0 || this.moveDogs.size > 0 || this.sharing > 0;
  }

  private async removeHomeIfSaved(dog: string): Promise<boolean> {
    this.homes.delete(dog);
    const out = await this.root(restScript(dog, this.dog(dog).uid, this.ctx.storage.kv.get<DogSaves>(DOG_SAVES)?.[dog] ?? 0), REMOVE_LIMIT_MS);
    const outcome: Rested = out === undefined ? { kept: "unknown" } : rested(out);
    if ("kept" in outcome && outcome.kept !== "missing") return false;
    await this.root(dropListScript(dog));
    return true;
  }

  private boxAt(person: string, dog: string, spot: BoxSpot): Mover {
    if (spot === 0) return this;
    return placedObject(this.env.BOX, spot === "own" ? ownBoxName(person, dog) : shardName(person, spot)) as unknown as Mover;
  }

  async relocate(person: string, dog: string, to: DogPlacementTier, ask: MoveAsk): Promise<MoveResult> {
    if (!validDog(dog)) return moveRefusal(400, "invalid_dog", "A dog id has 1 to 64 letters, digits, dashes or underscores.");
    if (!(Date.now() - Date.parse(this.env.CF_VERSION_METADATA?.timestamp ?? "") >= MOVE_AFTER_DEPLOY_MS)) return MOVE_TOO_SOON;
    if (this.movers.has(dog)) return MOVE_RUNNING;
    const record = this.settledPlacement(dog);
    if (record?.computerId) return OLD_DEDICATED;
    const from: BoxSpot = record?.tier === "dedicated" ? "own" : (this.placements().dogs[dog] ?? 0);
    const wanted = to === "dedicated";
    if ((from === "own") === wanted) return this.finishMove(person, dog, to, ask);
    if (ask.checkOnly) {
      const ready = await bounded(this.boxAt(person, dog, from).moveReadiness(dog, ask.stop), MOVE_STEP_MS.readiness);
      return ready.ok ? { ok: true, dog, tier: record?.tier ?? "shared", cleaned: false } : ready;
    }
    const target: BoxSpot = wanted ? "own" : this.place(dog, ask.perBox);
    const leaseId = crypto.randomUUID();
    this.movers.set(dog, leaseId);
    try {
      this.writePlacement(startDogMove(record, dog, { to, leaseId, startedAt: Date.now(), ...(target === "own" ? {} : { shard: target }) }));
      const moved = await moveDog(this.movePorts(person, dog, leaseId, from, to, ask), from, target);
      const where = to === "dedicated" ? "to its own computer" : "back to a shared computer";
      if (!moved.ok) {
        await this.note("not-moved", dog, `laterdog computers: [box] did not move ${dog} ${where}: ${moved.code} (${moved.message}); it is where it was`, true);
        return moved;
      }
      await this.note("moved", dog, `laterdog computers: [box] moved ${dog} ${where} (${moved.bytes} bytes stored; reason ${ask.reason}${ask.stop ? "; programs stopped" : ""}${moved.cleaned ? "" : "; the copy it left is not cleared yet"})`);
      return { ok: true, dog, tier: to, placement: this.dogPlacements()[dog]!, bytes: moved.bytes, cleaned: moved.cleaned };
    } finally {
      this.movers.delete(dog);
    }
  }

  private async finishMove(person: string, dog: string, tier: DogPlacementTier, ask: MoveAsk): Promise<MoveResult> {
    const leftover = this.dogPlacements()[dog]?.leftover;
    const done = (cleaned: boolean): MoveResult => {
      const placement = this.dogPlacements()[dog];
      return { ok: true, dog, tier, ...(placement ? { placement } : {}), cleaned, already: true };
    };
    if (ask.checkOnly || leftover === undefined) return done(leftover === undefined);
    this.movers.set(dog, crypto.randomUUID());
    try {
      return done((await this.dropLeftover(person, dog, leftover)).ok);
    } finally {
      this.movers.delete(dog);
    }
  }

  private async dropLeftover(person: string, dog: string, spot: BoxSpot): Promise<MoveStep> {
    const dropped = await bounded(this.boxAt(person, dog, spot).dropCopy(person, dog), MOVE_STEP_MS.drop);
    if (!dropped.ok) return dropped;
    const settled = !this.extraBoxUnused(spot) || await this.boxAt(person, dog, spot).removeIfEmpty().catch(() => false);
    const record = this.dogPlacements()[dog];
    if (settled && record?.leftover === spot) {
      const { leftover: _cleared, ...kept } = record;
      this.writePlacement(kept);
    }
    return dropped;
  }

  private extraBoxUnused(spot: BoxSpot): boolean {
    if (spot === "own" || spot === 0) return false;
    const records = this.dogPlacements();
    const held = Object.entries(this.placements().dogs).some(([dog, shard]) => shard === spot && records[dog]?.tier !== "dedicated");
    return !held && !Object.values(records).some((record) => record.migrating?.shard === spot);
  }

  private movePorts(person: string, dog: string, leaseId: string, source: BoxSpot, to: DogPlacementTier, ask: MoveAsk): MovePorts {
    const at = (spot: BoxSpot) => this.boxAt(person, dog, spot);
    return {
      readiness: (from) => bounded(at(from).moveReadiness(dog, ask.stop), MOVE_STEP_MS.readiness),
      prepare: (spot, need) => bounded(at(spot).prepareArrival(person, dog, leaseId, spot === "own", need), MOVE_STEP_MS.prepare),
      spare: (full) => {
        const record = this.dogPlacements()[dog];
        if (full === "own" || !record?.migrating) return undefined;
        const next = Math.max(full, ...Object.values(this.placements().dogs)) + 1;
        this.writePlacement({ ...record, migrating: { ...record.migrating, shard: next } });
        return next;
      },
      depart: (from) => bounded(at(from).departFor(person, dog, leaseId, ask.stop), MOVE_STEP_MS.depart),
      arrive: (spot, copy) => bounded(at(spot).arriveFrom(person, dog, leaseId, copy), MOVE_STEP_MS.arrive),
      recheck: (from, present) => bounded(at(from).recheckSource(person, dog, leaseId, present), MOVE_STEP_MS.check),
      holds: (spot, generation) => bounded(at(spot).holdsArrival(dog, generation), MOVE_STEP_MS.check),
      stored: async () => {
        const stored = await readVerifiedProfileMetadata(this.env.BOX_STATE, profileKey(person, dog));
        return stored.ok ? { sha256: stored.profile.sha256, ...(stored.profile.changes ? { changes: stored.profile.changes.sha256 } : {}) } : undefined;
      },
      commit: (spot, departed) => {
        const record = this.dogPlacements()[dog];
        if (!record || !this.movingWith(dog, leaseId)) return false;
        const shard = typeof spot === "number" ? spot : typeof source === "number" ? source : undefined;
        this.writePlacement(finishDogMove(record, { to, left: source, diskBytes: departed.bytes, reason: ask.reason, ...(shard === undefined ? {} : { shard }), ...(departed.unpackedBytes === undefined ? {} : { unpackedBytes: departed.unpackedBytes }) }, Date.now()));
        if (spot !== "own") {
          const placement = this.placements();
          this.ctx.storage.kv.put(PLACEMENT, { ...placement, dogs: { ...placement.dogs, [dog]: spot } });
        }
        return true;
      },
      abandon: (reached) => {
        const record = this.dogPlacements()[dog];
        if (record?.migrating?.leaseId === leaseId) this.writePlacement(dropDogMove(record, Date.now(), reached));
      },
      drop: (spot) => this.dropLeftover(person, dog, spot),
    };
  }

  private async removeOwnBox(dog: string): Promise<void> {
    await this.note("moved", dog, `laterdog computers: [box] removed the own computer of ${dog}; its home is in storage`);
    if (this.ctx.container?.running) await this.ctx.container.destroy();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.ctx.storage.kv.put(OWN_DOG, dog);
    this.homes.clear();
    this.sharedReplay = undefined;
  }

  async quotaUsage(): Promise<DogQuotaUsage[]> {
    if (!this.ctx.container?.running) return [];
    const out = await this.root(readDogQuotaUsageScript(), 60_000);
    return out === undefined ? [] : parseDogQuotaUsage(out);
  }

  private shared(): SharedLayer {
    return this.ctx.storage.kv.get<SharedLayer>(SHARED) ?? { tools: {}, logins: {} };
  }

  private async layerToReplay(): Promise<SharedLayer> {
    if (!this.ownDog()) return this.shared();
    return { tools: (await this.directoryOf(this.person()).sharedTools()).tools, logins: {} };
  }

  private replayShared(): Promise<void> {
    this.sharedReplay ??= (async () => {
      const layer = await this.layerToReplay();
      if (Object.keys(layer.logins).length) await this.agent("/shared/logins", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ logins: layer.logins }) });
      for (const [manager, packages] of Object.entries(layer.tools)) {
        if (packages.length) await this.agent("/shared/tools", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ manager, packages }) }, SHARED_TIMEOUT_MS);
      }
    })().catch((error: unknown) => { console.error(`laterdog computers: [box] shared layer not restored: ${error instanceof Error ? error.message : String(error)}`); });
    return this.sharedReplay;
  }

  async sharedTools(): Promise<SharedLayer> {
    return this.shared();
  }

  async installTools(body: unknown): Promise<BoxAnswer | undefined> {
    if (!(await this.agentUp(AGENT_START_MS))) return undefined;
    await this.replayShared();
    const response = await this.agent("/shared/tools", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, SHARED_TIMEOUT_MS);
    if (!response) return undefined;
    const answer = { status: response.status, body: (await response.json()) as BoxAnswer["body"] };
    const installed = (answer.body as { manager?: unknown; packages?: unknown }) ?? {};
    if (answer.status === 200 && typeof installed.manager === "string" && Array.isArray(installed.packages)) {
      const layer = this.shared();
      layer.tools[installed.manager] = [...new Set([...(layer.tools[installed.manager] ?? []), ...installed.packages.filter((name): name is string => typeof name === "string")])].sort();
      this.ctx.storage.kv.put(SHARED, layer);
    }
    return answer;
  }

  codexGuard(dog: string, files: unknown): Promise<MachineAnswer> {
    return this.using(dog, refusedMachine, async () => {
      this.noteAsked(dog);
      const script = codexGuardScript(this.dog(dog), files);
      if (!script) return { status: 400, body: { error: { code: "bad_guard", message: "Send the Codex guard files: requirements.toml and laterdog-hooks/guard.cjs." } } };
      if (!(await this.dogHome(dog))) return NO_MACHINE;
      const child = await this.container().exec(["/bin/bash", "-c", script], { env: ROOT_ENV });
      const code = await within(child.exitCode, HOME_READY_MS);
      return code === 0 ? { status: 200, body: { installed: true } } : { status: 502, body: { error: { code: "guard_failed", message: `The Codex guard could not be installed (exit ${code}).` } } };
    });
  }

  private async moveOnThisBox(): Promise<MoveRefusal | undefined> {
    const listed = await this.presentDogs();
    if (!listed) return DOGS_UNLISTED;
    const where = await this.standing([...listed, ...this.moveDogs]);
    if (!where) return HOLDER_UNKNOWN;
    return where.moving.length || where.away.some((dog) => listed.includes(dog)) ? SHARE_WAITS : undefined;
  }

  async shareLogin(dog: string, site: unknown): Promise<BoxAnswer | undefined> {
    this.sharing += 1;
    try {
      return await this.using(dog, refusedAnswer, () => this.shareLoginNow(dog, site));
    } finally {
      this.sharing -= 1;
    }
  }

  private async shareLoginNow(dog: string, site: unknown): Promise<BoxAnswer | undefined> {
    if (this.ownDog()) return refusedAnswer(OWN_SIGN_INS);
    this.noteAsked(dog);
    if (!(await this.dogHome(dog))) return BOX_STARTING;
    const inTheWay = await this.moveOnThisBox();
    if (inTheWay) return refusedAnswer(inTheWay);
    await this.replayShared();
    const response = await this.agent("/shared/logins", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from: dog, site }) }, RUN_TIMEOUT_MS);
    if (!response) return undefined;
    const answer = { status: response.status, body: (await response.json()) as BoxAnswer["body"] };
    if (answer.status === 200 && typeof site === "string") {
      const layer = this.shared();
      layer.logins[site] = dog;
      this.ctx.storage.kv.put(SHARED, layer);
    }
    return answer;
  }

  private markUsed(dog: string): void {
    const now = Date.now();
    this.used.set(dog, now);
    const stored = this.ctx.storage.kv.get<Record<string, number>>(DOG_USED) ?? {};
    if (now - (stored[dog] ?? 0) < USED_WRITE_EVERY_MS) return;
    stored[dog] = now;
    this.ctx.storage.kv.put(DOG_USED, stored);
  }

  private dogHome(dog: string): Promise<boolean> {
    this.markUsed(dog);
    const leaving = this.leaving.get(dog);
    if (leaving) return leaving.then(() => this.dogHome(dog));
    let ready = this.homes.get(dog);
    if (!ready) {
      ready = (async () => {
        if (!(await this.agentUp(AGENT_START_MS))) return false;
        void this.replayShared();
        const restored = await this.restore(dog).catch(() => "refused" as const);
        if (restored === "refused") {
          this.refusedHomes.add(dog);
          return false;
        }
        this.refusedHomes.delete(dog);
        const child = await this.container().exec(["/bin/bash", "-c", homeScript(this.dog(dog), this.ownDog() ? 0 : dogQuotaBytes(this.env))], { env: ROOT_ENV });
        const code = await within(child.exitCode, HOME_READY_MS);
        if (code !== 0) console.error(`laterdog computers: [box] could not prepare ${dog}'s home: exit ${code} ${new TextDecoder().decode(await new Response(child.stderr as ReadableStream<Uint8Array>).arrayBuffer()).slice(0, 300)}`);
        return code === 0;
      })();
      this.homes.set(dog, ready);
      void ready.then((done) => { if (!done) this.homes.delete(dog); }, () => this.homes.delete(dog));
    }
    return ready;
  }

  private async machine(person: string, dog: string): Promise<boolean> {
    await this.ensure(person);
    return this.dogHome(dog);
  }

  private usingMachine(person: string, dog: string, work: () => Promise<MachineAnswer>): Promise<MachineAnswer> {
    return this.using(dog, refusedMachine, async () => {
      this.noteAsked(dog);
      return (await this.machine(person, dog)) ? work() : NO_MACHINE;
    }, person);
  }

  machineExec(person: string, dog: string, input: ExecInput): Promise<MachineAnswer> {
    return this.usingMachine(person, dog, () => machineExec((argv, options) => this.container().exec(argv, options), this.dog(dog), input));
  }

  machineRead(person: string, dog: string, path: string): Promise<MachineAnswer> {
    return this.usingMachine(person, dog, () => machineRead((argv, options) => this.container().exec(argv, options), this.dog(dog), path));
  }

  machineWrite(person: string, dog: string, path: string, bytes: Uint8Array): Promise<MachineAnswer> {
    return this.usingMachine(person, dog, () => machineWrite((argv, options) => this.container().exec(argv, options), this.dog(dog), path, bytes));
  }

  async stop(): Promise<void> {
    const own = this.ownDog();
    if (this.ctx.container?.running) await this.ctx.container.destroy().catch(() => undefined);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    if (own) this.ctx.storage.kv.put(OWN_DOG, own);
    console.log("laterdog computers: [box] removed");
  }

  private tending: Promise<boolean> | undefined;
  private tendingSince = 0;

  override async alarm(): Promise<void> {
    const record = this.record();
    if (!record) return;
    if (this.tending && Date.now() - this.tendingSince > UPKEEP_STUCK_MS) {
      console.error(`laterdog computers: [box] the upkeep pass has run for ${Math.round((Date.now() - this.tendingSince) / 60_000)} min; restarting the object that waits on it`);
      this.ctx.abort("laterdog computers: [box] upkeep stuck");
      return;
    }
    if (!this.ctx.container?.running) {
      if (this.tending) return this.ctx.storage.setAlarm(Date.now() + KEEP_AWAKE_MS);
      if (this.ctx.storage.kv.get<number>(SLEPT_AT) !== undefined) return;
      await this.note("not-running", undefined, `laterdog computers: [box] generation ${record.generation} is not running (last seen running ${this.seenRunning()}); nothing saves its dogs until the box starts again`, true);
      return;
    }
    this.ctx.storage.kv.put(SEEN_RUNNING, Date.now());
    const status = await this.status();
    await this.bill(record, status);
    if (!this.tending) {
      this.tendingSince = Date.now();
      this.tending = this.tend(record, status)
        .catch((error: unknown) => {
          console.error(`laterdog computers: [box] upkeep failed: ${error instanceof Error ? error.message : String(error)}`);
          return false;
        })
        .finally(() => { this.tending = undefined; });
      if (await within(this.tending, ALARM_WAIT_MS)) return;
    }
    await this.ctx.storage.setAlarm(Date.now() + KEEP_AWAKE_MS);
  }

  private async tend(record: BoxRecord, status: BoxStatus | undefined): Promise<boolean> {
    const now = Date.now();
    const roomDue = now - (this.ctx.storage.kv.get<number>(ROOM_CHECKED_AT) ?? 0) >= ROOM_CHECK_EVERY_MS;
    const critical = Boolean(status?.box.diskTotalBytes && status.box.diskUsedBytes !== undefined && status.box.diskUsedBytes / status.box.diskTotalBytes >= CRITICAL_RECLAIM_AT);
    const criticalDue = critical && now - (this.ctx.storage.kv.get<number>(RECLAIMED_AT) ?? 0) >= CRITICAL_RECLAIM_MS;
    if (status && !this.keeping && (roomDue || criticalDue)) {
      this.ctx.storage.kv.put(ROOM_CHECKED_AT, now);
      await this.makeRoom(status.desktops.map((desktop) => desktop.dog), status.box).catch((error: unknown) => {
        console.error(`laterdog computers: [box] could not make room: ${error instanceof Error ? error.message : String(error)}`);
      });
    } else if (!status && !this.keeping && now - (this.ctx.storage.kv.get<number>(RECLAIMED_AT) ?? 0) >= CRITICAL_RECLAIM_MS && roomDue) {
      const disk = await this.usage();
      if (disk.diskTotalBytes && disk.diskUsedBytes !== undefined && disk.diskUsedBytes / disk.diskTotalBytes >= CRITICAL_RECLAIM_AT) {
        this.ctx.storage.kv.put(ROOM_CHECKED_AT, now);
        this.ctx.storage.kv.put(RECLAIMED_AT, now);
        const report = await this.reclaimSpace(EMERGENCY_RECLAIM).catch(() => undefined);
        this.ctx.storage.kv.put(RECLAIM_BUDGET, report?.dedupStatus === "budget");
        if (report) {
          const dropped = report.usedBefore !== undefined && report.usedAfter !== undefined && report.usedAfter < report.usedBefore;
          if (reclaimedTotal(report) > 0 || dropped) await this.note("made-room", undefined, reclaimedSpaceLine(report));
        }
      }
    }
    const last = this.ctx.storage.kv.get<number>(SAVED_AT) ?? 0;
    if (status && !this.keeping && Date.now() - last >= SAVE_EVERY_MS) {
      this.ctx.storage.kv.put(SAVED_AT, Date.now());
      await this.saveRound(status.desktops.map((desktop) => desktop.dog)).catch((error: unknown) => {
        console.error(`laterdog computers: [box] save round failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    if (Date.now() - (this.ctx.storage.kv.get<number>(REAPED_AT) ?? 0) >= REAP_EVERY_MS) {
      this.ctx.storage.kv.put(REAPED_AT, Date.now());
      await this.reapOrphans().catch(() => undefined);
    }
    return Boolean(status && await this.sleepIfIdle(record, status));
  }

  private async bill(record: BoxRecord, status: BoxStatus | undefined): Promise<void> {
    const own = this.ownDog();
    const now = Date.now();
    const since = Math.max(this.ctx.storage.kv.get<number>(BILLED_AT) ?? now, now - LONGEST_BILL_MS);
    const seconds = Math.floor(Math.max(0, now - since) / 1000);
    this.ctx.storage.kv.put(BILLED_AT, since + seconds * 1000);
    const cpus = status?.box.cpus || (own ? OWN_INSTANCE.vcpu : 4);
    const spend = boxSpend(seconds, (status?.box.load1 ?? cpus) / cpus, own ? OWN_INSTANCE : "standard-4");
    if (!spend) return;
    try {
      await trials(this.env).recordPersonSpend({ person: record.person, spend });
    } catch (error) {
      console.error(`laterdog computers: [box] could not record its running cost: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async sleepIfIdle(record: BoxRecord, status: BoxStatus): Promise<boolean> {
    const now = Date.now();
    const askedAt = this.ctx.storage.kv.get<number>(ASKED_AT) ?? record.startedAt;
    const own = this.ownDog();
    const facts = { person: record.person, own: Boolean(own), desktops: status.desktops.length, streams: this.streams, keeping: this.keeping, askedAt, triedAt: this.ctx.storage.kv.get<number>(SLEEP_TRIED_AT) ?? 0, now, ...(status.box.load1 === undefined ? {} : { load1: status.box.load1 }) };
    if (!maySleep(facts)) return false;
    this.ctx.storage.kv.put(SLEEP_TRIED_AT, now);
    const present = await this.presentDogs();
    const working: DogPrograms[] = [];
    for (const dog of present ?? []) {
      const programs = (await this.root(programsScript(this.dog(dog).uid)))?.trim();
      if (programs !== "") working.push({ dog, programs: programs ?? "" });
    }
    if (working.length && (own || programsHold(askedAt, now))) {
      await this.note("sleep-put-off", undefined, awakeForWorkLine(record.generation, working));
      return false;
    }
    if (working.length) await this.note("sleep-put-off", undefined, sleepsDespiteProgramsLine(record.generation, working, now - askedAt));
    const kept = await this.keepBeforeRestart("before sleeping");
    if (!restartMayGo(kept)) {
      await this.note("sleep-put-off", undefined, sleepPutOffLine(record.generation, kept), true);
      return false;
    }
    const outside = own ? await this.ownStaysAwake(own, present) : undefined;
    if (outside) {
      await this.holdDogs(kept.present, false);
      await this.note("sleep-put-off", undefined, ownAwakeLine(record.generation, outside), true);
      return false;
    }
    if (this.streams > 0 || (this.ctx.storage.kv.get<number>(ASKED_AT) ?? askedAt) !== askedAt) {
      await this.holdDogs(kept.present, false);
      return false;
    }
    this.ctx.storage.kv.put(SLEPT_AT, Date.now());
    const stopping = Promise.resolve().then(() => this.container().destroy()).catch(() => undefined);
    this.goingToSleep = stopping;
    await stopping;
    if (this.goingToSleep === stopping) this.goingToSleep = undefined;
    this.homes.clear();
    this.sharedReplay = undefined;
    if (kept.givenUp) await this.note("files-left", undefined, filesLeftLine(record.generation, kept), true);
    await this.note("slept", undefined, sleptLine(record.generation, kept, now - askedAt));
    return true;
  }

  private async ownStaysAwake(own: string, listed: string[] | undefined): Promise<string | undefined> {
    const where = listed && (await this.standing([...listed, own]));
    if (!listed || !where) return "it could not confirm which computer holds its dog";
    const strays = where.away.filter((dog) => listed.includes(dog));
    if (strays.length && (await this.changedSinceSaved(strays).catch(() => strays)).length) return "a home it no longer holds has changes";
    await this.flushDogWorkFolders(own);
    const left = await this.leftovers(own);
    if (!left) return "the files outside its dog's saved home could not be listed";
    return left.count ? `${left.count} outside its dog's saved home (${left.found.slice(0, 5).map((item) => item.path).join(", ")})` : undefined;
  }

  private async reapOrphans(): Promise<void> {
    const child = await this.container().exec(["/bin/bash", "-c", reapScript(this.instance)], { env: ROOT_ENV });
    const out = new TextDecoder().decode(await new Response(child.stdout as ReadableStream<Uint8Array>).arrayBuffer());
    if (!/^reaped 0\b/m.test(out)) console.log(`laterdog computers: [box] ${out.trim()} processes of connections an earlier start of this box object left open`);
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const dog = url.searchParams.get("dog") ?? "";
    const noDesktop = () => Response.json({ error: { code: "no_desktop", message: "This dog has no desktop open." } }, { status: 404 });
    if (url.pathname === "/process") {
      const person = url.searchParams.get("person") ?? "";
      if (!validDog(dog) || !person) return Response.json({ error: { code: "invalid_dog", message: "Name the dog." } }, { status: 400 });
      return this.using(dog, refusedResponse, async () => {
        this.noteAsked(dog);
        if (!(await this.machine(person, dog))) return Response.json((NO_MACHINE.body), { status: NO_MACHINE.status });
        const stream = {
          begin: () => { this.streams += 1; this.count(this.dogStreams, dog, 1); },
          end: () => { this.streams -= 1; this.count(this.dogStreams, dog, -1); this.noteAsked(dog); },
        };
        return machineProcess((argv, options) => this.container().exec(argv, options), this.dog(dog), request, stream, this.instance);
      }, person);
    }
    if (!validDog(dog)) return noDesktop();
    return this.using(dog, refusedResponse, async () => {
      const container = this.ctx.container;
      if (!container?.running) return noDesktop();
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("Expected a WebSocket upgrade.", { status: 426 });
      const desktop = (await this.status())?.desktops.find((candidate) => candidate.dog === dog);
      if (!desktop) return noDesktop();
      await this.agent(`/desktops/${encodeURIComponent(dog)}/touch`, { method: "POST" });
      return container.getTcpPort(desktop.viewerPort).fetch("http://box/websockify", { headers: request.headers });
    });
  }
}
