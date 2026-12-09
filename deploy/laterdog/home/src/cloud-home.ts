import type { ReverseRequest } from "./work-folder-reverse.ts";
import type { CutoverRequest } from "./work-folder-cutover.ts";
import type { FolderCensusRequest } from "./work-folder-census.ts";
import { homeHost, homeOutboundHandlers, type CloudHomeHost, type HomeActivityReport, type HomePeer, type HomeRecord, type HomeSummary, type PairOutcome } from "./host.ts";
import { MachineHost, type MachineInstance, type MachineStart } from "./machine-host.ts";
import { cleanSave, formerToReach, machineDrift, moveHeld, SAVE_STATUS_PATH, takeOverHeld } from "./home-move.ts";
import { largeHomeAccounts, type HomeSize } from "./size.ts";
import { alwaysOn } from "./always-on.ts";
import { machineFromHost, type HomeIdentity } from "./identity.ts";
import { within } from "./hang-watch.ts";
import type { HomeStanding } from "./handover.ts";
import { cloudHomeListed } from "./home-routing.ts";
import { placedObject } from "../../../../shared/placement.ts";
import { cloudHomeName, FIRST_GENERATION, formerGenerations, frontGeneration } from "./home-generations.ts";

export const HOME_IMAGE = "home";
export const FORWARD_MEMORY_MS = 15_000;
export const SAVE_READ_MS = 10_000;
const INSTANCES: Record<HomeSize, MachineInstance> = { standard: "standard-1", large: "standard-4" };
const DIGEST = /(?:^|@)sha256:([a-f0-9]{64})$/;

type FormerHome = Pick<CloudHomeHost,
  | "release" | "knowsWaker" | "forgetWaker" | "portable" | "handedOver" | "handoverReport" | "identity" | "readySince"
  | "fetch" | "summary" | "pair" | "deployActivity" | "controlWorkFolderReverse" | "controlWorkFolderCutover" | "readWorkFolderCensus">;

export class CloudHome extends homeHost(MachineHost) {
  private forwardTo: { home: FormerHome; until: number } | null = null;
  private heldBecause: string | null = null;

  protected machineStart(): MachineStart {
    const image = this.ctx.container?.images[HOME_IMAGE];
    if (!image) throw new Error(`This Worker names no "${HOME_IMAGE}" image for homes.`);
    const size = this.sizeNow();
    return { image, instance: INSTANCES[size], labels: { size } };
  }

  protected override willStart(start: MachineStart): void {
    console.log(`laterdog home ${this.record?.machineId ?? this.ctx.id.toString()}: starting its computer on ${start.image.match(DIGEST)?.[1]?.slice(0, 12) ?? start.image} (${start.instance})`);
  }

  protected override defaultStanding(): HomeStanding {
    return "released";
  }

  protected override mayHaveMoved(): boolean {
    return true;
  }

  protected override frontDoor(record: HomeRecord): boolean {
    return cloudHomeListed(this.env, record.accountId) && (record.generation ?? FIRST_GENERATION) === frontGeneration(this.env, record.accountId);
  }

  protected override peers(machineId: string): HomePeer[] {
    return this.formerHomes(machineId);
  }

  protected override configuredImageDigest(): string | null {
    return this.ctx.container?.images[HOME_IMAGE]?.match(DIGEST)?.[1] ?? null;
  }

  override async adopt(identity: HomeIdentity, generation = FIRST_GENERATION): Promise<void> {
    const fresh = this.record === null;
    await super.adopt(identity);
    let record = this.record;
    if (!record) return;
    if (fresh && generation !== FIRST_GENERATION) {
      record = { ...record, generation };
      await this.keepRecord(record);
    }
    if (fresh) await this.carryReadiness(record);
    if (!this.handover.holds() && alwaysOn(this.env.ALWAYS_ON_ACCOUNTS, record.accountId)) await this.armKeepUp();
  }

  override async fetch(request: Request): Promise<Response> {
    if (!this.record && !this.removed) await this.adoptFormer(request);
    const former = await this.runningFormer();
    if (former) return former.fetch(request);
    return super.fetch(request);
  }

  override async summary(): Promise<HomeSummary | null> {
    const former = await this.runningFormer();
    return former ? former.summary() : super.summary();
  }

  override async pair(input: { label: string; ttlSeconds: number }): Promise<PairOutcome> {
    const former = await this.runningFormer();
    return former ? former.pair(input) : super.pair(input);
  }

  override async deployActivity(): Promise<Omit<HomeActivityReport, "machineId">> {
    const former = await this.runningFormer();
    return former ? former.deployActivity() : super.deployActivity();
  }

  override async controlWorkFolderReverse(machineId: string, nonce: string, request: ReverseRequest) {
    const former = await this.holdingFormer();
    return former ? former.controlWorkFolderReverse(machineId, nonce, request) : super.controlWorkFolderReverse(machineId, nonce, request);
  }

  override async controlWorkFolderCutover(machineId: string, nonce: string, request: CutoverRequest) {
    const former = await this.holdingFormer();
    return former ? former.controlWorkFolderCutover(machineId, nonce, request) : super.controlWorkFolderCutover(machineId, nonce, request);
  }

  override async readWorkFolderCensus(machineId: string, nonce: string, request: FolderCensusRequest): Promise<ReadableStream> {
    const former = await this.holdingFormer();
    return former ? former.readWorkFolderCensus(machineId, nonce, request) : super.readWorkFolderCensus(machineId, nonce, request);
  }

  override async keepUp(): Promise<void> {
    const record = this.record;
    if (!record || this.removed || this.handover.holds() || !alwaysOn(this.env.ALWAYS_ON_ACCOUNTS, record.accountId)) return super.keepUp();
    if (!this.frontDoor(record)) {
      this.deleteSchedules("keepUp");
      return;
    }
    await this.armKeepUp({ again: true });
    if (this.booting) return;
    const reports = await Promise.all(this.formerHomes(record.machineId).map((home) => home.handoverReport(true).catch(() => null)));
    const held = takeOverHeld(reports, Date.now());
    if (held) {
      this.noteHeld(record, `taking over from its former computer waits: ${held}`);
      return;
    }
    this.forwardTo = null;
    this.heldBecause = null;
    console.log(`laterdog home ${record.machineId}: taking over from its former computer`);
    this.boot(record, true);
  }

  protected override async moveWhenAway(record: HomeRecord): Promise<boolean> {
    const container = this.ctx.container;
    if (!container?.running) return false;
    const drift = machineDrift(await container.inspect().catch(() => null), this.machineStart());
    if (!drift) return false;
    const now = Date.now();
    const held = moveHeld(await this.activity(record).catch(() => null), now) ?? (cleanSave(await this.saveStatus(), now) ? null : "unsaved");
    if (held) {
      this.noteHeld(record, `moving to its new ${drift} waits: ${held}`);
      return false;
    }
    this.heldBecause = null;
    console.log(`laterdog home ${record.machineId}: its person is away and its last save is clean; restarting it on its new ${drift}`);
    await this.quiet();
    return true;
  }

  private sizeNow(): HomeSize {
    const record = this.record;
    return record && largeHomeAccounts(this.env.LARGE_HOME_ACCOUNTS).includes(record.accountId) ? "large" : "standard";
  }

  private formerHomes(machineId: string): FormerHome[] {
    const record = this.record;
    const generations = record ? formerGenerations(this.env, record) : [];
    return [
      placedObject(this.env.HOMES, machineId),
      placedObject(this.env.HOMES_LARGE, machineId),
      ...generations.map((generation) => placedObject(this.env.CLOUD_HOMES, cloudHomeName(machineId, generation))),
    ] as unknown as FormerHome[];
  }

  private async adoptFormer(request: Request): Promise<void> {
    const machineId = machineFromHost(new URL(request.url).hostname, this.env.HOME_HOST_SUFFIX);
    if (!machineId) return;
    for (const home of this.formerHomes(machineId)) {
      const identity = await home.identity().catch(() => null);
      if (identity?.machineId !== machineId) continue;
      await this.adopt(identity);
      return;
    }
  }

  private async carryReadiness(record: HomeRecord): Promise<void> {
    if (record.readyAt) return;
    const times = await Promise.all(this.formerHomes(record.machineId).map((home) => home.readySince().catch(() => null)));
    const readyAt = times.filter((at): at is number => typeof at === "number").sort((a, b) => a - b)[0];
    if (readyAt) await this.keepRecord({ ...record, readyAt });
  }

  private async runningFormer(): Promise<FormerHome | null> {
    return this.former(true);
  }

  private async holdingFormer(): Promise<FormerHome | null> {
    return this.former(false);
  }

  private async former(running: boolean): Promise<FormerHome | null> {
    const record = this.record;
    if (!record || this.removed || this.handover.holds()) {
      this.forwardTo = null;
      return null;
    }
    const now = Date.now();
    if (running && this.forwardTo && this.forwardTo.until > now) return this.forwardTo.home;
    const homes = this.formerHomes(record.machineId);
    const reports = await Promise.all(homes.map((home) => home.handoverReport().catch(() => null)));
    const at = formerToReach(reports, running);
    const home = at < 0 ? null : homes[at];
    if (running) this.forwardTo = home && reports[at] ? { home, until: now + FORWARD_MEMORY_MS } : null;
    if (!home) return null;
    if (alwaysOn(this.env.ALWAYS_ON_ACCOUNTS, record.accountId)) await this.armKeepUp();
    return home;
  }

  private async saveStatus(): Promise<unknown> {
    const container = this.ctx.container;
    if (!container?.running) return null;
    const read = (async () => {
      const process = await container.exec(["cat", SAVE_STATUS_PATH], { stderr: "ignore" });
      const output = await process.output();
      return output.exitCode === 0 ? JSON.parse(new TextDecoder().decode(output.stdout)) as unknown : null;
    })().catch(() => null);
    return within(read, SAVE_READ_MS, null);
  }

  private noteHeld(record: HomeRecord, line: string): void {
    if (this.heldBecause === line) return;
    this.heldBecause = line;
    console.log(`laterdog home ${record.machineId}: ${line}`);
  }
}

CloudHome.outboundHandlers = homeOutboundHandlers;
