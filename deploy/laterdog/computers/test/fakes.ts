import { vi } from "vitest";
import { sha256Hex } from "../src/auth";
import { ENTER_DOG, USAGE_SCRIPT, boxHome } from "../src/box-machine";
import { MINUTE } from "../src/idle";
import { DAY } from "../src/trial";
import { FakeSocket, RFB_BANNER } from "./fake-socket";
import worker, { ComputerRegistry, DogComputer, PoolHost, PoolLine, TaskLine, TrialRegistry } from "../src/index";

const sqliteModule = "node:sqlite";
const { DatabaseSync } = await import(sqliteModule);
const childProcessModule = "node:child_process";
const { spawn } = await import(childProcessModule);
const fsModule = "node:fs";
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync, appendFileSync } = await import(fsModule);
const osModule = "node:os";
const { tmpdir } = await import(osModule);
const pathModule = "node:path";
const { dirname, join } = await import(pathModule);
const processModule = "node:process";
const { env: processEnv, getuid } = await import(processModule);

export const T0 = Date.UTC(2026, 9, 10, 12);
export const HOST = "computers.example";
export const ORIGIN = `https://${HOST}`;
export const OWNER_KEY = "ldc_owner-key-for-tests";
export const IP = "203.0.113.7";

export const VARS: Record<string, string> = {
  IDLE_SLEEP_MINUTES: "15",
  MAX_AWAKE_HOURS: "8",
  TRIALS_ENABLED: "true",
  AI_FOR_FREE_KEYS: "1",
  TRIAL_MINUTES: "30",
  TRIAL_DAYS: "7",
  TRIALS_PER_DAY: "20",
  TRIALS_PER_NETWORK: "1",
  TRIAL_IDLE_SLEEP_MINUTES: "5",
  TRIAL_COUNTRIES: "",
  TURNSTILE_SITE_KEY: "0x4AAAAAAAtestsitekey000",
  TURNSTILE_SECRET_KEY: "turnstile-secret-for-tests",
  TRIAL_NETWORK_KEY: "network-key-for-tests",
  DESKTOP_SIGNING_KEY: "desktop-signing-key-for-tests",
};

type Row = Record<string, unknown>;

export interface Slot {
  alarm: number | null;
  fire: () => Promise<void>;
}

function sqlStorage() {
  const db = new DatabaseSync(":memory:");
  return {
    exec(query: string, ...bindings: unknown[]) {
      const rows: Row[] = db.prepare(query).all(...bindings);
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`Expected exactly one row, got ${rows.length}.`);
          return rows[0];
        },
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      };
    },
  };
}

export const FAKE_IMAGE = "laterdog-desktop:test";
export const fakeImages = { desktop: FAKE_IMAGE, pool: "laterdog-pool:test", task: "laterdog-task:test", box: "laterdog-box:test" };

export class FakeContainer {
  running = false;
  failSnapshot = false;
  snapshots = 0;
  readonly sleepSaves: string[] = [];
  readonly starts: unknown[] = [];
  readonly images = fakeImages;

  start(options: unknown): void {
    this.starts.push(options);
    this.running = true;
  }

  async destroy(): Promise<void> {
    this.running = false;
  }

  async inspect(): Promise<{ image: string; labels: Record<string, string> } | null> {
    const started = this.starts.at(-1) as { image?: string; labels?: Record<string, string> } | undefined;
    return this.running && started ? { image: started.image ?? "", labels: started.labels ?? {} } : null;
  }

  async setInactivityTimeout(): Promise<void> {
    await Promise.resolve();
  }

  async snapshotContainer(options: { name: string }): Promise<{ id: string; size: number; name: string }> {
    if (this.failSnapshot) throw new Error("The snapshot service is busy.");
    this.snapshots += 1;
    if (!options.name.endsWith("-awake")) this.sleepSaves.push(options.name);
    return { id: `snapshot-${this.snapshots}`, size: 4096, name: options.name };
  }

  readonly execs: Array<{ cmd: string[]; options: ContainerExecOptions | undefined }> = [];
  readonly stdins: Uint8Array[] = [];
  failCommands: Error | undefined;
  reply: ((cmd: string[]) => { exitCode?: number; stdout?: Uint8Array | string; stderr?: string } | undefined) | undefined;

  async exec(cmd: string[], options?: ContainerExecOptions): Promise<{ exitCode: Promise<number>; stdout: ReadableStream<Uint8Array> | null; stderr: ReadableStream<Uint8Array> | null; kill(): void }> {
    this.execs.push({ cmd, options });
    if (this.failCommands && cmd.includes("-lc")) throw this.failCommands;
    if (options?.stdin) this.stdins.push(new Uint8Array(await new Response(options.stdin as ReadableStream<Uint8Array>).arrayBuffer()));
    const answered = this.reply?.(cmd);
    const stream = (value: Uint8Array | string | undefined) => (value === undefined ? null : (new Blob([value]).stream() as ReadableStream<Uint8Array>));
    return { exitCode: Promise.resolve(answered?.exitCode ?? 0), stdout: stream(answered?.stdout), stderr: stream(answered?.stderr), kill: () => undefined };
  }

  rfbAnswers: () => boolean = () => true;
  readonly sockets: FakeSocket[] = [];

  agent: { fetch(input: string, init?: RequestInit): Promise<Response> } | undefined;

  getTcpPort(): { fetch(input: string, init?: RequestInit): Promise<Response> } {
    if (this.agent) return this.agent;
    return {
      fetch: async () => {
        const socket = new FakeSocket(this.rfbAnswers() ? RFB_BANNER : undefined);
        this.sockets.push(socket);
        return Object.assign(new Response(null, { status: 200 }), { webSocket: socket });
      },
    };
  }
}

const LONE_BOX = "lone box";

export const loneBoxes = { idFromName: (name: string) => ({ toString: () => (/[#~]/.test(name) ? name : LONE_BOX) }) };

export function fakeState(slot: Slot, container?: FakeContainer, name = LONE_BOX, values = new Map<string, unknown>(), dead: () => boolean = () => false): DurableObjectState {
  const storage = {
    sql: sqlStorage(),
    kv: {
      get: (key: string) => (values.has(key) ? structuredClone(values.get(key)) : undefined),
      put: (key: string, value: unknown) => {
        if (dead()) throw new Error("Durable Object reset because its code was updated.");
        values.set(key, structuredClone(value));
      },
      delete: (key: string) => {
        if (dead()) throw new Error("Durable Object reset because its code was updated.");
        return values.delete(key);
      },
      keys: () => [...values.keys()],
    },
    getAlarm: async () => slot.alarm,
    setAlarm: async (at: number | Date) => {
      slot.alarm = typeof at === "number" ? at : at.getTime();
    },
    deleteAlarm: async () => {
      slot.alarm = null;
    },
    deleteAll: async () => {
      values.clear();
      slot.alarm = null;
    },
  };
  const state = { id: { toString: () => name }, storage, container, blockConcurrencyWhile: async <T>(work: () => Promise<T>) => work() };
  return state as unknown as DurableObjectState;
}

function rpc<T extends object>(target: T): T {
  return new Proxy(target, {
    get(object, key) {
      const value: unknown = Reflect.get(object, key, object);
      if (typeof value !== "function") return value;
      if (key === "fetch") return value.bind(object);
      return async (...args: unknown[]) => structuredClone(await value.apply(object, structuredClone(args)));
    },
  });
}

export class FakeNamespace<T extends object> {
  readonly instances = new Map<string, T>();
  readonly slots = new Map<string, Slot>();

  constructor(
    private readonly alarms: Slot[],
    private readonly make: (name: string, slot: Slot) => T,
  ) {}

  idFromName(name: string): { name: string; toString(): string } {
    return { name, toString: () => name };
  }

  get(id: { name: string }): T {
    let instance = this.instances.get(id.name);
    if (!instance) {
      const slot: Slot = { alarm: null, fire: async () => undefined };
      this.alarms.push(slot);
      this.slots.set(id.name, slot);
      instance = this.make(id.name, slot);
      this.instances.set(id.name, instance);
    }
    return rpc(instance);
  }

  named(name: string): T {
    return this.get(this.idFromName(name));
  }
}

export async function world(vars: Record<string, string> = {}) {
  const clock = { now: T0 };
  vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const alarms: Slot[] = [];
  const containers = new Map<string, FakeContainer>();
  const env: Record<string, unknown> = { ...VARS, COMPUTERS_KEY_SHA256: await sha256Hex(OWNER_KEY), ...vars };
  const typed = env as unknown as Env;
  const computers = new FakeNamespace(alarms, (name, slot) => {
    const container = new FakeContainer();
    containers.set(name, container);
    const instance = new DogComputer(fakeState(slot, container), typed);
    slot.fire = () => instance.alarm();
    return instance;
  });
  const registries = new FakeNamespace(alarms, (_name, slot) => new ComputerRegistry(fakeState(slot), typed));
  const trials = new FakeNamespace(alarms, (_name, slot) => {
    const instance = new TrialRegistry(fakeState(slot), typed);
    slot.fire = () => instance.alarm();
    return instance;
  });
  const taskLines = new FakeNamespace(alarms, (_name, slot) => {
    const instance = new TaskLine(fakeState(slot), typed);
    slot.fire = () => instance.alarm();
    return instance;
  });
  const poolHosts = new FakeNamespace(alarms, (name, slot) => {
    const container = new FakeContainer();
    containers.set(name, container);
    return new PoolHost(fakeState(slot, container), typed);
  });
  const poolLines = new FakeNamespace(alarms, (_name, slot) => {
    const instance = new PoolLine(fakeState(slot), typed);
    slot.fire = () => instance.alarm();
    return instance;
  });
  Object.assign(env, { COMPUTER: computers, REGISTRY: registries, TRIALS: trials, TASK_LINE: taskLines, POOL_HOST: poolHosts, POOL_LINE: poolLines });
  const background: Promise<unknown>[] = [];

  return {
    env,
    clock,
    logs,
    errors,
    warnings,
    containers,
    computers,
    registries,
    trials,
    taskLines,
    poolHosts,
    poolLines,
    background,
    fetch: (request: Request) => worker.fetch(request, typed, { waitUntil: (work: Promise<unknown>) => void background.push(work), passThroughOnException: () => undefined, props: {} } as unknown as ExecutionContext),
    async advance(ms: number): Promise<void> {
      const until = clock.now + ms;
      for (let fired = 0; ; fired++) {
        if (fired > 10_000) throw new Error("The alarms never settled.");
        let next: Slot | undefined;
        for (const slot of alarms) {
          if (slot.alarm !== null && slot.alarm <= until && (next === undefined || slot.alarm < next.alarm!)) next = slot;
        }
        if (!next) break;
        clock.now = Math.max(clock.now, next.alarm!);
        next.alarm = null;
        await next.fire();
      }
      clock.now = until;
    },
  };
}

export type World = Awaited<ReturnType<typeof world>>;

export function apiRequest(method: string, path: string, key: string, options: { body?: unknown; headers?: Record<string, string> } = {}): Request {
  const headers: Record<string, string> = { authorization: `Bearer ${key}`, ...options.headers };
  if (options.body === undefined) return new Request(`${ORIGIN}${path}`, { method, headers });
  return new Request(`${ORIGIN}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(options.body) });
}

export function trialForm(fields: Record<string, string>, headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}/trial`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": IP, ...headers },
    body: new URLSearchParams(fields).toString(),
  });
}

export function siteverify() {
  const fetcher = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (_url, init) => {
    const token = new URLSearchParams(String(init?.body ?? "")).get("response") ?? "";
    if (token === "down") return new Response("unavailable", { status: 503 });
    return Response.json({ success: token.startsWith("pass:"), hostname: HOST, action: "trial", cdata: token.slice("pass:".length) });
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

export function trialKey(fill: string): string {
  return `ldt_${fill.repeat(43).slice(0, 43)}`;
}

export async function startTrial(w: World, key: string, ip = IP): Promise<Response> {
  const claim = await sha256Hex(key);
  return w.fetch(trialForm({ claim, "cf-turnstile-response": `pass:${claim}` }, { "cf-connecting-ip": ip }));
}

export async function body(response: Response): Promise<any> {
  return response.json();
}

export async function viaGateway(key: string, tier: "trial" | "home" | "plan" | "owner" = "trial") {
  return { gateway: { id: "default", collectLog: false, metadata: { user: (await sha256Hex(key)).slice(0, 16), tier } } };
}

export async function viaWorkersChat(key: string, tier: "trial" | "home" | "plan" | "owner" = "trial") {
  const options = await viaGateway(key, tier);
  return { ...options, extraHeaders: { "x-session-affinity": `laterdog-${options.gateway.metadata.user}` } };
}

export async function givePlan(w: World, key: string, status: "active" | "canceled" = "active", periodEnd = Date.now() + 30 * DAY) {
  const keySha256 = await sha256Hex(key);
  const registry = w.trials.named("trials");
  registry.planPending({ keySha256, ref: keySha256.slice(0, 32), linkId: "link", orderId: "order" });
  await registry.applyPlan({ keySha256, customerId: "cust", subscriptionId: `sub-${keySha256.slice(0, 16)}`, status, periodEnd, limitMs: 40 * 60 * MINUTE, graceMs: 3 * DAY });
}

const GNU_TAR_BIN = "/opt/homebrew/opt/gnu-tar/libexec/gnubin";
const STAND_INS: Record<string, string> = {
  pgrep: `uid=; while [ $# -gt 0 ]; do [ "$1" = -U ] && uid=$2; shift; done; [ -n "$uid" ] && grep -q "^$uid " "$FAKE_PROCS"`,
  pkill: `signal=; uid=; while [ $# -gt 0 ]; do case "$1" in -KILL) signal=KILL ;; -U) uid=$2; shift ;; esac; shift; done
if [ "$signal" = KILL ] && [ -n "$uid" ]; then grep -v "^$uid " "$FAKE_PROCS" > "$FAKE_PROCS.left"; mv "$FAKE_PROCS.left" "$FAKE_PROCS"; fi
exit 0`,
  ps: `uid=; while [ $# -gt 0 ]; do [ "$1" = -U ] && uid=$2; shift; done; [ -n "$uid" ] || exit 1; grep "^$uid " "$FAKE_PROCS" | cut -d' ' -f2`,
  chown: "exit 0",
};

export interface ShellReply { stdout?: string; exitCode?: number; status?: number; after?: (stdout: string) => string }
export type ShellStep = (label: string) => Promise<ShellReply | void> | ShellReply | void;

export function shellLabel(cmd: string[]): string {
  if (cmd[0] === ENTER_DOG) return cmd.includes("laterdog-write") ? "write" : cmd.includes("laterdog-read") ? "read" : "exec";
  if (cmd[0] === "python3") return "reclaim";
  if (cmd[1] !== "-c") return "pack-run";
  const script = cmd[2] ?? "";
  if (cmd[3]?.startsWith("laterdog-unpack-")) return "unpack";
  const known: Array<[string, string]> = [
    ["flock -x 9", "home"], ["def entries_under", "leftovers"], ["LATERDOG_PACK", "pack-begin"], ['echo "rc $(cat', "pack-state"], ["echo cleared", "pack-clear"],
    ["echo adopted", "adopt"], ["echo dropped", "drop-list"], [".leaving-", "rest"], ["flush-all", "flush"], ["du -sk '", "du"], ["ps -o comm=", "programs"],
    ["echo working; else echo idle", "working"], ["-newer", "changed"], ["LATERDOG_REAP", "reap"], ["laterdog-hooks", "guard"], ["pkill -KILL -U", "kill"], ["pkill -", "hold"],
  ];
  return script === USAGE_SCRIPT ? "usage" : (known.find(([mark]) => script.includes(mark))?.[1] ?? "other");
}

export class ShellBox extends FakeContainer {
  readonly root: string = realpathSync(mkdtempSync(join(tmpdir(), "laterdog-box-")));
  private readonly bin = join(this.root, "bin");
  private readonly disk = join(this.root, "disk");
  private readonly procs = join(this.root, "procs");
  private references = 0;
  private stopped: (() => void) | undefined;
  total = 19 * 1024 ** 3;
  used = 4 * 1024 ** 3;
  load = 0.02;
  readonly desktops = new Map<string, number>();
  readonly seen: string[] = [];
  step: ShellStep | undefined;

  constructor() {
    super();
    mkdirSync(this.bin, { recursive: true });
    for (const [name, script] of Object.entries(STAND_INS)) {
      writeFileSync(join(this.bin, name), `#!/bin/sh\n${script}\n`);
      chmodSync(join(this.bin, name), 0o755);
    }
    writeFileSync(this.procs, "");
    this.agent = { fetch: (input, init) => this.answer(input, init) };
  }

  path(boxPath: string): string {
    const places: Array<[string, string]> = [
      ["/var/tmp/laterdog-box-save", "runs/save"], ["/var/tmp/laterdog-box-restore", "runs/restore"], ["/var/lib/laterdog-box-save", "lists"],
      ["/var/lib/laterdog/dogs", "places"], ["/var/lib/laterdog", "lib"], ["/home/dog/box", "box"], ["/run/laterdog-box-locks", "locks"],
      ["/var/tmp", "var-tmp"], ["/dev/shm", "shm"], ["/run/lock", "run-lock"],
    ];
    return places.reduce((text, [from, to]) => text.split(from).join(join(this.disk, to)), boxPath);
  }

  private script(text: string): string {
    return this.path(text).replace(/-newermt @(\d+)/g, (_, seconds: string) => {
      const reference = join(this.root, `reference-${this.references += 1}`);
      writeFileSync(reference, "");
      utimesSync(reference, Number(seconds), Number(seconds));
      return `-newer '${reference}'`;
    });
  }

  write(boxPath: string, text: string, ageMs = 60_000): void {
    const file = this.path(boxPath);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    const at = new Date(Date.now() - ageMs);
    for (let each = file; each.startsWith(`${this.disk}/`); each = dirname(each)) utimesSync(each, at, at);
  }

  read(boxPath: string): string | undefined {
    const file = this.path(boxPath);
    return existsSync(file) ? readFileSync(file, "utf8") : undefined;
  }

  exists(boxPath: string): boolean {
    return existsSync(this.path(boxPath));
  }

  runProgram(uid: number, name: string): void {
    appendFileSync(this.procs, `${uid} ${name}\n`);
  }

  programs(): string[] {
    return readFileSync(this.procs, "utf8").split("\n").filter(Boolean);
  }

  override start(options: unknown): void {
    super.start(options);
    for (const place of ["/home/dog/box", "/var/lib/laterdog/dogs", "/var/tmp", "/dev/shm", "/run/lock", "/run/laterdog-box-locks"]) mkdirSync(this.path(place), { recursive: true });
  }

  override async destroy(): Promise<void> {
    await super.destroy();
    rmSync(this.disk, { recursive: true, force: true });
    writeFileSync(this.procs, "");
    this.desktops.clear();
    this.stopped?.();
  }

  monitor(): Promise<void> {
    return new Promise((resolve) => { this.stopped = resolve; });
  }

  private async answer(input: string, init?: RequestInit): Promise<Response> {
    if (!this.running) throw new Error("The container is not running.");
    const { pathname } = new URL(input);
    const method = init?.method ?? "GET";
    const label = `agent ${method} ${pathname}`;
    this.seen.push(label);
    const reply = await this.step?.(label);
    if (reply?.status !== undefined) return Response.json({ error: { code: "injected" } }, { status: reply.status });
    const dog = /^\/desktops\/([^/]+)/.exec(pathname)?.[1];
    if (pathname === "/status") return Response.json({ box: { uptimeMs: 1, maxDesktops: 6, idleMs: 900_000, memory: null }, desktops: [...this.desktops].map(([name, idleMs]) => ({ dog: name, display: 11, viewerPort: 6101, openedAt: 1, idleMs, restarts: 0 })) });
    if (pathname === "/profiles") {
      const homes = this.path("/home/dog/box");
      return Response.json({ profiles: (existsSync(homes) ? (readdirSync(homes) as string[]) : []).filter((name) => /^[\w-]{1,64}$/.test(name)).map((name) => ({ dog: name })) });
    }
    if (pathname === "/shared/tools") return Response.json(method === "POST" ? JSON.parse(String(init?.body)) : {});
    if (pathname === "/shared/logins") return Response.json(method === "POST" ? { site: "example.test", cookies: 1, dogs: 1 } : {});
    if (!dog) return Response.json({ error: { code: "not_found" } }, { status: 404 });
    if (pathname.endsWith("/screenshot")) return new Response(new Uint8Array([1]), { headers: { "content-type": "image/png" } });
    if (pathname.endsWith("/input")) return Response.json({ done: true });
    if (pathname.endsWith("/run")) return Response.json({ ok: true, exitCode: 0, stdout: "", stderr: "" });
    if (method === "DELETE") {
      const open = this.desktops.delete(dog);
      if (open && this.exists(`/home/dog/box/${dog}`)) this.write(`/home/dog/box/${dog}/chromium/Preferences`, `closed ${Date.now()}`, 0);
      return Response.json({ closed: open });
    }
    this.desktops.set(dog, 0);
    return Response.json({ desktop: { dog, display: 11, viewerPort: 6101, openedAt: 1, idleMs: 0, restarts: 0 } });
  }

  private shell(argv: string[], stdin: Uint8Array | undefined): Promise<{ exitCode: number; stdout: Uint8Array; stderr: string }> {
    return new Promise((resolve, reject) => {
      const path = [this.bin, ...(existsSync(GNU_TAR_BIN) ? [GNU_TAR_BIN] : []), processEnv.PATH].join(":");
      const child = spawn("bash", argv.slice(1), { env: { ...processEnv, PATH: path, FAKE_PROCS: this.procs }, stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"] });
      const out: Uint8Array[] = [];
      let errors = "";
      child.stdout.on("data", (chunk: Uint8Array) => out.push(chunk));
      child.stderr.on("data", (chunk: unknown) => { errors += String(chunk); });
      child.on("error", reject);
      child.on("close", (code: number | null) => {
        const stdout = new Uint8Array(out.reduce((sum, chunk) => sum + chunk.length, 0));
        out.reduce((at, chunk) => { stdout.set(chunk, at); return at + chunk.length; }, 0);
        resolve({ exitCode: code ?? 1, stdout, stderr: errors });
      });
      if (stdin) child.stdin.end(stdin);
    });
  }

  private async emulate(cmd: string[], label: string, stdin: Uint8Array | undefined): Promise<{ exitCode: number; stdout: Uint8Array | string; stderr: string }> {
    const done = (stdout: Uint8Array | string = "", exitCode = 0) => ({ exitCode, stdout, stderr: "" });
    if (label === "usage") return done(`${this.load} 0.1 0.1 1/100 1\n4\n/dev/root ${this.total} ${this.used} ${this.total - this.used} 20% /\n90\n`);
    if (label === "reclaim") return done("dedup_status=skipped\n");
    if (label === "reap") return done("reaped 0\n");
    if (label === "guard" || label === "exec") return done();
    if (label === "write" || label === "read") {
      const dog = cmd[1]!;
      const asked = cmd.at(-1)!;
      const target = asked.startsWith("/") ? asked : `${boxHome(dog)}/${asked}`;
      if (label === "write") { this.write(target, new TextDecoder().decode(stdin), 0); return done(); }
      const found = this.read(target);
      return found === undefined ? done("", 44) : done(found);
    }
    if (label === "home") {
      const dog = /\/([\w-]+)\.lock'/.exec(cmd[2]!)![1]!;
      for (const place of [boxHome(dog), ...["data", "tmp", "engine-upper", "engine-work", "browser-policies"].map((part) => `/var/lib/laterdog/dogs/${dog}/${part}`)]) mkdirSync(this.path(place), { recursive: true });
      return done();
    }
    let argv = cmd.map((part, index) => (index === 0 ? part : this.script(part)));
    if (label === "leftovers") argv = argv.map((part) => part.replace(/'3\d{4}' (?='[^']*var-tmp')/, `'${getuid!()}' `));
    return this.shell(argv, stdin);
  }

  override async exec(cmd: string[], options?: ContainerExecOptions): Promise<{ exitCode: Promise<number>; stdout: ReadableStream<Uint8Array> | null; stderr: ReadableStream<Uint8Array> | null; kill(): void }> {
    this.execs.push({ cmd, options });
    const label = shellLabel(cmd);
    this.seen.push(label);
    if (!this.running) throw new Error("The container is not running.");
    const stdin = options?.stdin ? new Uint8Array(await new Response(options.stdin as ReadableStream<Uint8Array>).arrayBuffer()) : undefined;
    const reply = await this.step?.(label);
    const ran = reply && (reply.stdout !== undefined || reply.exitCode !== undefined)
      ? { exitCode: reply.exitCode ?? 0, stdout: reply.stdout ?? "", stderr: "" }
      : await this.emulate(cmd, label, stdin);
    const stdout = reply?.after ? reply.after(typeof ran.stdout === "string" ? ran.stdout : new TextDecoder().decode(ran.stdout)) : ran.stdout;
    const stream = (value: Uint8Array | string) => new Blob([value]).stream() as ReadableStream<Uint8Array>;
    return { exitCode: Promise.resolve(ran.exitCode), stdout: stream(stdout), stderr: stream(ran.stderr), kill: () => undefined };
  }

  dispose(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

