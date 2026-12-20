import { DurableObject } from "cloudflare:workers";
import type { Refusal } from "./auth";
import type { AgentStatus, EngineView, HostReport, PoolHost } from "./pool-host";
import { loadFrom } from "./pool-host";
import {
  CHECK_MS,
  ENGINES_PER_HOST,
  type EngineSpec,
  type HostImage,
  type HostLoad,
  type PoolHostRecord,
  type PoolSettings,
  START_PATIENCE_MS,
  digestOf,
  hourlyCost,
  nearlyFull,
  hostHourlyUsd,
  observe,
  olderImage,
  place,
  planScale,
  poolSettings,
} from "./pool-policy";
import { markQuiet, quietHosts, quietLine } from "./pool-quiet";
import { placedObject, reportPlacement } from "../../../../shared/placement";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const WAIT_STEP_MS = 500;
const MISSED_CHECKS_BEFORE_RESTART = 3;
export const LAST_HOST_KEPT_MS = 7 * 24 * 60 * 60_000;

export interface HostReturns {
  lastHost: number;
  moved: number;
  firstPlace: number;
}

type HostRow = {
  id: string;
  state: string;
  started_at: number;
  ready_at: number | null;
  checked_at: number | null;
  load: string | null;
  high_since: number | null;
  low_since: number | null;
  missed: number;
  older: number;
  empty_since: number | null;
};

export type MachineFace = "waking" | "live" | "parking";

export interface OpenedEngine {
  chat: string;
  host: string;
  state: "warm" | "cold" | "waking";
  sticky: boolean;
  placeMs: number;
  engine?: EngineView;
  scaledOut: boolean;
  stream: string;
}

export interface Opened {
  value?: OpenedEngine;
  refusal?: Refusal;
}

export function faceOf(state: PoolHostRecord["state"]): MachineFace {
  return state === "starting" ? "waking" : state === "ready" ? "live" : "parking";
}

export interface PoolView {
  settings: PoolSettings;
  hosts: Array<{ id: string; state: string; face: MachineFace; startedAt: string; readyAt?: string; bootMs?: number; load?: HostLoad; older?: boolean; hourlyUsd: number }>;
  chats: number;
  hourlyUsd: number;
  returns: HostReturns;
  agents?: Record<string, AgentStatus | null>;
  images?: Record<string, HostImage | null>;
}

function hostFrom(row: HostRow): PoolHostRecord {
  return {
    id: row.id,
    state: row.state as PoolHostRecord["state"],
    startedAt: row.started_at,
    ...(row.ready_at === null ? {} : { readyAt: row.ready_at }),
    ...(row.checked_at === null ? {} : { checkedAt: row.checked_at }),
    ...(row.load === null ? {} : { load: JSON.parse(row.load) as HostLoad }),
    ...(row.high_since === null ? {} : { highSince: row.high_since }),
    ...(row.low_since === null ? {} : { lowSince: row.low_since }),
    ...(row.older ? { older: true } : {}),
    ...(row.empty_since === null ? {} : { emptySince: row.empty_since }),
  };
}

function newHostId(): string {
  let id = "";
  for (const byte of crypto.getRandomValues(new Uint8Array(12))) id += BASE32[byte & 31];
  return `pool_${id}`;
}

export const streamPath = (chat: string) => `/v1/pool/engines/${chat}/stream`;
const iso = (at: number) => new Date(at).toISOString();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class PoolLine extends DurableObject<Env> {
  private readonly settings = poolSettings(this.env);
  private readonly heading = new Map<string, number>();
  private readonly opened = new Map<string, Set<string>>();

  private headFor(id: string): () => void {
    this.heading.set(id, (this.heading.get(id) ?? 0) + 1);
    let gone = false;
    return () => {
      if (gone) return;
      gone = true;
      const left = (this.heading.get(id) ?? 1) - 1;
      if (left > 0) this.heading.set(id, left);
      else this.heading.delete(id);
    };
  }

  private hostsCountingArrivals(): PoolHostRecord[] {
    return this.hosts().map((host) => {
      const coming = this.heading.get(host.id) ?? 0;
      const known = this.opened.get(host.id)?.size ?? 0;
      if (!host.load || (!coming && known <= host.load.engines)) return host;
      return { ...host, load: { ...host.load, engines: Math.max(host.load.engines, known) + coming } };
    });
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    reportPlacement(ctx, "pool-line");
    const sql = ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS meta (id INTEGER PRIMARY KEY CHECK (id = 1), home TEXT NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS hosts (
      id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ready_at INTEGER,
      checked_at INTEGER,
      load TEXT,
      high_since INTEGER,
      low_since INTEGER,
      missed INTEGER NOT NULL DEFAULT 0
    )`);
    const columns = sql.exec<{ name: string }>("PRAGMA table_info(hosts)").toArray().map((column) => column.name);
    if (!columns.includes("older")) sql.exec("ALTER TABLE hosts ADD COLUMN older INTEGER NOT NULL DEFAULT 0");
    if (!columns.includes("empty_since")) sql.exec("ALTER TABLE hosts ADD COLUMN empty_since INTEGER");
    sql.exec(`CREATE TABLE IF NOT EXISTS chats (chat TEXT PRIMARY KEY, host TEXT NOT NULL, at INTEGER NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS last_hosts (chat TEXT PRIMARY KEY, host TEXT NOT NULL, at INTEGER NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS returns (kind TEXT PRIMARY KEY, count INTEGER NOT NULL)`);
  }

  private lastHost(chat: string): string | undefined {
    return this.sticky(chat) ?? this.ctx.storage.sql.exec<{ host: string }>("SELECT host FROM last_hosts WHERE chat = ?", chat).toArray()[0]?.host;
  }

  private forgetHost(id: string): void {
    this.ctx.storage.sql.exec("DELETE FROM chats WHERE host = ?", id);
    this.ctx.storage.sql.exec("DELETE FROM last_hosts WHERE host = ?", id);
  }

  private countReturn(kind: keyof HostReturns): void {
    this.ctx.storage.sql.exec("INSERT INTO returns (kind, count) VALUES (?, 1) ON CONFLICT(kind) DO UPDATE SET count = count + 1", kind);
  }

  private returns(): HostReturns {
    const counts: HostReturns = { lastHost: 0, moved: 0, firstPlace: 0 };
    for (const row of this.ctx.storage.sql.exec<{ kind: string; count: number }>("SELECT kind, count FROM returns").toArray()) {
      if (row.kind in counts) counts[row.kind as keyof HostReturns] = row.count;
    }
    return counts;
  }

  private home(home?: string): string {
    const sql = this.ctx.storage.sql;
    const known = sql.exec<{ home: string }>("SELECT home FROM meta WHERE id = 1").toArray()[0]?.home;
    if (home !== undefined && known !== home) sql.exec("INSERT OR REPLACE INTO meta (id, home) VALUES (1, ?)", home);
    return home ?? known ?? "";
  }

  private hosts(): PoolHostRecord[] {
    return this.ctx.storage.sql.exec<HostRow>("SELECT * FROM hosts ORDER BY started_at, id").toArray().map(hostFrom);
  }

  private hostRow(id: string): HostRow | undefined {
    return this.ctx.storage.sql.exec<HostRow>("SELECT * FROM hosts WHERE id = ?", id).toArray()[0];
  }

  private saveHost(host: PoolHostRecord, missed = 0): void {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO hosts (id, state, started_at, ready_at, checked_at, load, high_since, low_since, missed, older, empty_since) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      host.id, host.state, host.startedAt, host.readyAt ?? null, host.checkedAt ?? null, host.load ? JSON.stringify(host.load) : null, host.highSince ?? null, host.lowSince ?? null, missed, host.older ? 1 : 0, host.emptySince ?? null,
    );
  }

  private stub(id: string): DurableObjectStub<PoolHost> {
    return placedObject(this.env.POOL_HOST, `pool-host:${this.home()}:${id}`);
  }

  private sticky(chat: string): string | undefined {
    return this.ctx.storage.sql.exec<{ host: string }>("SELECT host FROM chats WHERE chat = ?", chat).toArray()[0]?.host;
  }

  private async addHost(): Promise<PoolHostRecord> {
    const host: PoolHostRecord = { id: newHostId(), state: "starting", startedAt: Date.now() };
    this.saveHost(host);
    console.log(`laterdog computers: [pool] add ${host.id}`);
    await this.stub(host.id).ensure({ id: host.id, home: this.home() });
    await this.arm(Date.now() + 2_000);
    return host;
  }

  private async check(host: PoolHostRecord): Promise<PoolHostRecord | undefined> {
    const answer = await this.stub(host.id).report().then(
      (report) => ({ report: report as HostReport | undefined }),
      (error: unknown) => ({ unreachable: error instanceof Error ? error.message : String(error) }),
    );
    if ("unreachable" in answer && host.state !== "starting") {
      console.warn(`laterdog computers: [pool] ${host.id} could not take its check, so it stays as it was: ${answer.unreachable}`);
      return host;
    }
    const report = "report" in answer ? answer.report : undefined;
    if (report) {
      const now = Date.now();
      const next = markQuiet(observe(host, loadFrom(report.status), now, this.settings, olderImage(report.image)), this.hostRow(host.id)?.empty_since ?? undefined, now);
      if (host.state === "starting") console.log(`laterdog computers: [pool] ${host.id} ready after ${next.readyAt! - host.startedAt} ms`);
      if (next.older && !host.older) console.log(`laterdog computers: [pool] ${host.id} runs image ${digestOf(report.image.running)} and new hosts start ${digestOf(report.image.configured)}; it serves until a host on the new image is ready, then drains`);
      this.saveHost(next);
      return next;
    }
    const why = "unreachable" in answer ? answer.unreachable : "its agent gave no status";
    const missed = (this.hostRow(host.id)?.missed ?? 0) + 1;
    this.saveHost(host, missed);
    const late = host.state === "starting" ? Date.now() - host.startedAt > START_PATIENCE_MS : missed >= MISSED_CHECKS_BEFORE_RESTART;
    if (host.state !== "starting") console.warn(`laterdog computers: [pool] ${host.id} missed check ${missed} of ${MISSED_CHECKS_BEFORE_RESTART}: ${why}`);
    if (late) {
      console.error(`laterdog computers: [pool] ${host.id} did not answer (${why}); starting it again`);
      this.saveHost({ ...host, state: "starting", startedAt: Date.now(), older: false }, 0);
      this.forgetHost(host.id);
      await this.stub(host.id).ensure({ id: host.id, home: this.home() }).catch(() => undefined);
    }
    return undefined;
  }

  private async untilReady(id: string): Promise<PoolHostRecord | undefined> {
    const deadline = Date.now() + START_PATIENCE_MS;
    while (Date.now() < deadline) {
      const row = this.hostRow(id);
      if (!row) return undefined;
      const host = hostFrom(row);
      if (host.state !== "starting") return host.state === "ready" ? host : undefined;
      const checked = await this.check(host);
      if (checked) return checked.state === "ready" ? checked : undefined;
      await sleep(WAIT_STEP_MS);
    }
    return undefined;
  }

  private async arm(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  async open(home: string, spec: EngineSpec, wait = true): Promise<Opened> {
    const began = Date.now();
    this.home(home);
    const skip = new Set<string>();
    let scaledOut = false;
    if (this.hosts().filter((host) => host.state !== "draining").length === 0) {
      await this.addHost();
      scaledOut = true;
    }
    const last = this.lastHost(spec.chat);
    for (let attempt = 0; attempt <= 2 * this.settings.maxHosts + 2; attempt++) {
      const hosts = this.hostsCountingArrivals();
      let target = place(hosts, spec.chat, last, skip);
      const live = hosts.filter((host) => host.state !== "draining");
      const growing = live.length < this.settings.maxHosts || live.some((host) => host.state === "starting" && !skip.has(host.id) && (this.heading.get(host.id) ?? 0) < ENGINES_PER_HOST);
      if (target.host && target.scaleOut && growing && !target.sticky) target = { sticky: false, scaleOut: true };
      let arrived: () => void = () => {};
      if (!target.host) {
        const starting = hosts.filter((host) => host.state === "starting" && !skip.has(host.id));
        const roomy = starting.find((host) => (this.heading.get(host.id) ?? 0) < ENGINES_PER_HOST);
        const next = roomy ?? (live.length < this.settings.maxHosts ? await this.addHost() : starting[0]);
        if (!next) break;
        scaledOut ||= !roomy;
        if (!wait) return { value: { chat: spec.chat, host: next.id, state: "waking", sticky: false, placeMs: Date.now() - began, scaledOut, stream: streamPath(spec.chat) } };
        arrived = this.headFor(next.id);
        const ready = await this.untilReady(next.id);
        if (!ready) {
          arrived();
          skip.add(next.id);
          continue;
        }
        const crowd = this.hostsCountingArrivals().find((host) => host.id === ready.id)?.load?.engines ?? 0;
        if (crowd > ENGINES_PER_HOST && growing) {
          arrived();
          continue;
        }
        target = { host: ready.id, sticky: false, scaleOut: false };
      } else if (!target.warm) arrived = this.headFor(target.host);
      const id = target.host!;
      const answer = await this.stub(id).open(spec).catch(() => undefined);
      arrived();
      if (answer && (answer.status === 200 || answer.status === 201)) {
        const engine = answer.body.engine!;
        const onHost = this.opened.get(id) ?? new Set<string>();
        onHost.add(spec.chat);
        for (const evicted of engine.evicted) onHost.delete(evicted);
        this.opened.set(id, onHost);
        this.ctx.storage.sql.exec("INSERT OR REPLACE INTO chats (chat, host, at) VALUES (?, ?, ?)", spec.chat, id, Date.now());
        this.ctx.storage.sql.exec("INSERT OR REPLACE INTO last_hosts (chat, host, at) VALUES (?, ?, ?)", spec.chat, id, Date.now());
        this.ctx.storage.sql.exec("DELETE FROM last_hosts WHERE at < ?", Date.now() - LAST_HOST_KEPT_MS);
        const returned = last === id;
        this.countReturn(returned ? "lastHost" : last ? "moved" : "firstPlace");
        const row = this.hostRow(id);
        if (row?.load) {
          const load = JSON.parse(row.load) as HostLoad;
          if (!load.warm.includes(spec.chat)) {
            load.warm.push(spec.chat);
            load.engines += 1;
            load.usedBytes += engine.memoryBytes || load.estimateBytes;
          }
          for (const evicted of engine.evicted) {
            load.warm = load.warm.filter((chat) => chat !== evicted);
            this.ctx.storage.sql.exec("DELETE FROM chats WHERE chat = ? AND host = ?", evicted, id);
          }
          this.ctx.storage.sql.exec("UPDATE hosts SET load = ?, empty_since = NULL WHERE id = ?", JSON.stringify(load), id);
        }
        const warm = answer.status === 200;
        console.log(`laterdog computers: [pool] ${warm ? "warm" : "cold"} ${spec.chat} on ${id} in ${Date.now() - began} ms${returned ? " (last host)" : last ? ` (moved from ${last})` : ""}`);
        await this.arm(Date.now() + CHECK_MS);
        const now = this.hosts();
        const live = now.filter((host) => host.state !== "draining");
        if (!now.some((host) => host.state === "starting") && live.length < this.settings.maxHosts && nearlyFull(live.filter((host) => host.state === "ready"))) {
          void this.addHost().catch(() => undefined);
          scaledOut = true;
        }
        return { value: { chat: spec.chat, host: id, state: warm ? "warm" : "cold", sticky: returned, placeMs: Date.now() - began, engine, scaledOut, stream: streamPath(spec.chat) } };
      }
      if (answer && answer.status === 400) {
        const error = answer.body.error;
        return { refusal: { status: 400, code: error?.code ?? "invalid_engine", message: error?.message ?? "The engine request was refused." } };
      }
      skip.add(id);
      if (answer?.status === 503) {
        const host = this.hostRow(id);
        if (host) await this.check(hostFrom(host));
      }
    }
    return { refusal: { status: 503, code: "pool_full", message: "Every pool host is full and the pool is at its largest size; try again shortly." } };
  }

  async hostFor(chat: string): Promise<{ host: string; name: string } | undefined> {
    const host = this.sticky(chat);
    if (!host || !this.hostRow(host)) return undefined;
    return { host, name: `pool-host:${this.home()}:${host}` };
  }

  async close(chat: string): Promise<boolean> {
    const host = this.sticky(chat);
    if (!host) return false;
    this.ctx.storage.sql.exec("DELETE FROM chats WHERE chat = ?", chat);
    this.opened.get(host)?.delete(chat);
    const answer = await this.stub(host).close(chat).catch(() => undefined);
    return answer?.status === 200;
  }

  async view(home: string, detail = false): Promise<PoolView> {
    this.home(home);
    const hosts = this.hosts();
    const agents: Record<string, AgentStatus | null> = {};
    const images: Record<string, HostImage | null> = {};
    if (detail) {
      for (const host of hosts) {
        const report = (await this.stub(host.id).report().catch(() => undefined)) as HostReport | undefined;
        agents[host.id] = report?.status ?? null;
        images[host.id] = report?.image ?? null;
      }
    }
    const chats = this.ctx.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM chats").one().count;
    return {
      settings: this.settings,
      hosts: hosts.map((host) => ({
        id: host.id,
        state: host.state,
        face: faceOf(host.state),
        startedAt: iso(host.startedAt),
        ...(host.readyAt === undefined ? {} : { readyAt: iso(host.readyAt), bootMs: host.readyAt - host.startedAt }),
        ...(host.load ? { load: host.load } : {}),
        ...(host.older ? { older: true } : {}),
        hourlyUsd: Math.round(hostHourlyUsd(host.load?.cpuShare ?? 0) * 1000) / 1000,
      })),
      chats,
      hourlyUsd: hourlyCost(hosts),
      returns: this.returns(),
      ...(detail ? { agents, images } : {}),
    };
  }

  async start(home: string): Promise<PoolView> {
    this.home(home);
    if (this.hosts().filter((host) => host.state !== "draining").length === 0) await this.addHost();
    await this.arm(Date.now() + 2_000);
    return this.view(home);
  }

  async stop(home: string): Promise<PoolView> {
    this.home(home);
    for (const host of this.hosts()) await this.stub(host.id).remove().catch(() => undefined);
    this.ctx.storage.sql.exec("DELETE FROM hosts");
    this.ctx.storage.sql.exec("DELETE FROM chats");
    this.ctx.storage.sql.exec("DELETE FROM last_hosts");
    await this.ctx.storage.deleteAlarm();
    console.log("laterdog computers: [pool] stopped");
    return this.view(home);
  }

  async reconcile(): Promise<void> {
    if (this.hosts().length === 0 && !this.home()) return;
    for (const host of this.hosts()) await this.check(host);
    await this.stopQuiet();
    const plan = planScale(this.hosts(), Date.now(), this.settings);
    for (let added = 0; added < plan.add; added++) await this.addHost();
    for (const id of plan.drain) {
      const older = Boolean(this.hostRow(id)?.older);
      this.ctx.storage.sql.exec("UPDATE hosts SET state = 'draining' WHERE id = ?", id);
      console.log(`laterdog computers: [pool] drain ${id}${older ? ": a host on the new image is ready" : ""}`);
    }
    for (const id of plan.remove) {
      await this.stub(id).remove().catch(() => undefined);
      this.ctx.storage.sql.exec("DELETE FROM hosts WHERE id = ?", id);
      this.forgetHost(id);
      console.log(`laterdog computers: [pool] remove ${id}`);
    }
    if (this.hosts().length > 0) await this.ctx.storage.setAlarm(Date.now() + (this.hosts().some((host) => host.state === "starting") ? 2_000 : CHECK_MS));
  }

  private async stopQuiet(): Promise<void> {
    const now = Date.now();
    const hosts = this.hosts();
    const ids = new Set(quietHosts(hosts, now, (id) => this.heading.get(id) ?? 0));
    const quiet = hosts.filter((host) => ids.has(host.id));
    for (const host of quiet) {
      this.ctx.storage.sql.exec("DELETE FROM hosts WHERE id = ?", host.id);
      this.forgetHost(host.id);
      this.opened.delete(host.id);
    }
    for (const host of quiet) {
      await this.stub(host.id).remove().catch(() => undefined);
      console.log(quietLine(host.id, now - host.emptySince!));
    }
  }

  override async alarm(): Promise<void> {
    await this.reconcile();
  }
}
