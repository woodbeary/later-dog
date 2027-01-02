import { createHash } from "node:crypto";

const handlersByClass = new Map<string, Record<string, Function>>();

export class ContainerProxy {}

export class WorkerEntrypoint<E> {
  constructor(readonly ctx: unknown, readonly env: E) {}
}

export class DurableObject<E> {
  constructor(readonly ctx: Context, readonly env: E) {}
}

export interface FakeStart {
  image: string;
  instance?: string;
  labels?: Record<string, string>;
  env?: Record<string, string>;
  enableInternet: boolean;
}

export interface FakeMachine {
  running: boolean;
  serving: boolean;
  wedged: boolean;
  starts: number;
  signals: number;
  exit: (() => void) | null;
  started: FakeStart | null;
  intercepts: Map<string, { props: unknown }>;
  lingerMs: number | null;
  execs: string[][];
  ended: Array<() => void>;
}

export interface FakeWorld {
  live: Map<string, Set<string>>;
  overlaps: string[];
  sessions: Set<string>;
  guests: Set<string>;
  hooks: Set<string>;
  sessionChecks: number;
  answers: Map<string, (request: Request) => Response | Promise<Response>>;
  images: Record<string, string>;
  saveStatus: () => unknown;
}

export const FAKE_IMAGE = "registry.cloudflare.com/acct/laterdog-home@sha256:" + "a".repeat(64);

export function cleanSaveStatus(): unknown {
  const now = Date.now();
  return { version: 1, state: "saved", final: false, startedAt: now - 2_000, updatedAt: now, endedAt: now, heldOnDiskBytes: 0, heldInMemoryBytes: 0, copies: [], deferred: 0, unsaved: { count: 0, paths: [] } };
}

export const world: FakeWorld = { live: new Map(), overlaps: [], sessions: new Set(), guests: new Set(), hooks: new Set(), sessionChecks: 0, answers: new Map(), images: { home: FAKE_IMAGE }, saveStatus: cleanSaveStatus };

export function resetWorld(): void {
  world.live.clear();
  world.overlaps.length = 0;
  world.sessions.clear();
  world.guests.clear();
  world.hooks.clear();
  world.sessionChecks = 0;
  world.answers.clear();
  world.images = { home: FAKE_IMAGE };
  world.saveStatus = cleanSaveStatus;
}

function presentedSession(request: Request): string | undefined {
  const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (bearer) return bearer;
  return /laterdog_session_[^=]*=([^;\s]+)/.exec(request.headers.get("cookie") ?? "")?.[1];
}

function homeAnswer(namespace: string, request: Request, machine: FakeMachine): Response | Promise<Response> {
  if (machine.wedged) return new Promise<Response>((_, reject) => request.signal.addEventListener("abort", () => reject(new Error("The request was given up on")), { once: true }));
  if (!machine.serving) return new Response(null, { status: 502 });
  const path = new URL(request.url).pathname;
  const custom = world.answers.get(`${request.method} ${path}`);
  if (custom) return custom(request);
  if (path === "/api/health") return Response.json({ app: "laterdog" });
  if (path === "/api/auth/session") {
    world.sessionChecks += 1;
    const token = presentedSession(request);
    if (!token || !world.sessions.has(token)) return Response.json({ error: "unauthorized" }, { status: 401 });
    return Response.json(world.guests.has(token) ? { kind: "session", scopes: ["client"], cloudGuest: true } : { kind: "session", scopes: ["admin", "client"] });
  }
  if (path === "/api/cloud/pairing") return Response.json({ code: "ABCD-EFGH-JKMN", credential: `laterdog_pair_${"p".repeat(43)}`, expiresAt: Date.now() + 120_000 });
  if (path.startsWith("/hooks/")) return world.hooks.has(path) ? Response.json({ accepted: true }, { status: 202 }) : Response.json({ error: "Invalid webhook URL or secret" }, { status: 401 });
  return new Response(`home ${namespace} ${path}`);
}

export class FakeId {
  constructor(readonly namespace: string, readonly name: string) {}
  toString(): string {
    return createHash("sha256").update(`${this.namespace}:${this.name}`).digest("hex");
  }
  equals(other: FakeId): boolean {
    return other.toString() === this.toString();
  }
}

export class FakeStorage {
  readonly values = new Map<string, unknown>();
  alarm: number | null = null;
  readonly kv = {
    get: <T>(key: string): T | undefined => structuredClone(this.values.get(key)) as T | undefined,
    put: (key: string, value: unknown): void => {
      this.values.set(key, structuredClone(value));
    },
    delete: (key: string): boolean => this.values.delete(key),
  };
  async getAlarm(): Promise<number | null> {
    return this.alarm;
  }
  async setAlarm(at: number | Date): Promise<void> {
    this.alarm = typeof at === "number" ? at : at.getTime();
  }
  async deleteAlarm(): Promise<void> {
    this.alarm = null;
  }
  async get<T>(key: string): Promise<T | undefined> {
    return structuredClone(this.values.get(key)) as T | undefined;
  }
  async put(key: string, value: unknown): Promise<void> {
    this.values.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<boolean> {
    return this.values.delete(key);
  }
  async deleteAll(): Promise<void> {
    this.values.clear();
  }
}

function bootMachine(id: FakeId, machine: FakeMachine): void {
  const live = world.live.get(id.name) ?? new Set<string>();
  if (live.size > 0) world.overlaps.push(`${id.namespace} started while ${[...live].join(", ")} was running`);
  live.add(id.namespace);
  world.live.set(id.name, live);
  machine.running = true;
  machine.starts += 1;
}

function exitMachine(id: FakeId, machine: FakeMachine): void {
  machine.running = false;
  machine.wedged = false;
  machine.exit = null;
  world.live.get(id.name)?.delete(id.namespace);
  for (const ended of machine.ended.splice(0)) ended();
}

export function fakeContext(id: FakeId, storage = new FakeStorage()) {
  const machine: FakeMachine = { running: false, serving: true, wedged: false, starts: 0, signals: 0, exit: null, started: null, intercepts: new Map(), lingerMs: null, execs: [], ended: [] };
  const pending: Promise<unknown>[] = [];
  return {
    id,
    storage,
    pending,
    machine,
    exports: {
      HomeOutbound: (options: { props: unknown }) => ({ props: options.props }),
    },
    container: {
      get running() {
        return machine.running;
      },
      get images() {
        return world.images;
      },
      getTcpPort: () => ({ fetch: async (url: string, init?: RequestInit) => homeAnswer(id.namespace, new Request(url, init), machine) }),
      start(options: FakeStart): void {
        if (machine.running) throw new Error("start() cannot be called on a container that is already running");
        machine.started = structuredClone(options);
        bootMachine(id, machine);
      },
      monitor(): Promise<void> {
        if (!machine.running) return Promise.resolve();
        return new Promise<void>((resolve) => machine.ended.push(resolve));
      },
      signal(_signal: number): void {
        if (!machine.running) return;
        machine.signals += 1;
        machine.exit = () => exitMachine(id, machine);
      },
      async destroy(): Promise<void> {
        if (machine.running) exitMachine(id, machine);
      },
      async inspect() {
        return machine.running && machine.started ? { image: machine.started.image, labels: machine.started.labels ?? {} } : null;
      },
      async exec(command: string[]) {
        if (!machine.running) throw new Error("The container is not running");
        machine.execs.push(command);
        const status = command.join(" ") === "cat /run/laterdog-save-status.json" ? world.saveStatus() : null;
        const stdout = new TextEncoder().encode(status === null ? "" : JSON.stringify(status));
        return { pid: 7, output: async () => ({ exitCode: status === null ? 1 : 0, stdout: stdout.buffer, stderr: new ArrayBuffer(0) }) };
      },
      async setInactivityTimeout(ms: number): Promise<void> {
        machine.lingerMs = ms;
      },
      async interceptOutboundHttp(host: string, fetcher: { props: unknown }): Promise<void> {
        machine.intercepts.set(host, fetcher);
      },
    },
    blockConcurrencyWhile: async (work: () => Promise<unknown>) => {
      const done = work();
      pending.push(done);
      return done;
    },
    waitUntil: (work: Promise<unknown>) => {
      pending.push(work);
    },
  };
}

type Context = ReturnType<typeof fakeContext>;

export class Container<E> {
  static get outboundHandlers(): Record<string, Function> | undefined {
    return handlersByClass.get(this.name);
  }
  static set outboundHandlers(handlers: Record<string, Function>) {
    handlersByClass.set(this.name, { ...handlersByClass.get(this.name), ...handlers });
  }

  defaultPort?: number;
  sleepAfter: string | number = "10m";
  enableInternet = true;
  envVars: Record<string, string> = {};
  outbound: Record<string, { method: string; params?: unknown }> = {};
  schedules = new Map<string, number>();
  status: "stopped" | "running" | "healthy" = "stopped";
  ctx: Context;

  constructor(ctx: Context, readonly env: E) {
    this.ctx = ctx;
  }

  private get machine(): FakeMachine {
    return this.ctx.machine;
  }

  async setOutboundByHost(host: string, method: string, params?: unknown): Promise<void> {
    const handlers = (this.constructor as typeof Container).outboundHandlers;
    if (!handlers?.[method]) throw new Error(`no outbound handler ${method} for ${this.constructor.name}`);
    this.outbound[host] = { method, params };
  }

  async schedule(_when: Date | number, callback: string): Promise<void> {
    this.schedules.set(callback, (this.schedules.get(callback) ?? 0) + 1);
  }

  deleteSchedules(callback: string): void {
    this.schedules.delete(callback);
  }

  async getState(): Promise<{ status: string }> {
    if (!this.machine.running && this.status !== "stopped") this.status = "stopped";
    return { status: this.status };
  }

  async startAndWaitForPorts(..._args: unknown[]): Promise<void> {
    await Promise.resolve();
    if (!this.machine.running) bootMachine(this.ctx.id, this.machine);
    this.status = "healthy";
  }

  async stop(): Promise<void> {
    if (!this.machine.running) return;
    this.machine.signals += 1;
    this.machine.exit = () => this.exited();
  }

  async destroy(): Promise<void> {
    this.exited();
  }

  private exited(): void {
    exitMachine(this.ctx.id, this.machine);
    this.status = "stopped";
  }

  async containerFetch(request: Request): Promise<Response> {
    if (!this.machine.running || this.status !== "healthy") {
      try {
        await this.startAndWaitForPorts();
      } catch (error) {
        return new Response(`Failed to start container: ${error instanceof Error ? error.message : String(error)}`, { status: 500 });
      }
    }
    return homeAnswer(this.ctx.id.namespace, request, this.machine);
  }

  async fetch(request: Request): Promise<Response> {
    return this.containerFetch(request);
  }

  renewActivityTimeout(): void {}

  async onActivityExpired(): Promise<void> {
    await this.stop();
  }
}

export class FakeNamespace<T> {
  readonly objects = new Map<string, T>();
  readonly contexts = new Map<string, Context>();
  readonly hints = new Map<string, string | null>();
  private build: ((ctx: Context) => T) | null = null;

  constructor(readonly name: string) {}

  bind(build: (ctx: Context) => T): void {
    this.build = build;
  }

  idFromName(name: string): FakeId {
    return new FakeId(this.name, name);
  }

  idFromString(value: string): FakeId {
    const id = this.contexts.get(value)?.id;
    if (!id) throw new Error("Unknown physical home");
    return id;
  }

  get(id: FakeId, options?: { locationHint?: string }): T {
    const key = id.toString();
    const known = this.objects.get(key);
    if (known) return known;
    if (!this.build) throw new Error("namespace is not bound");
    this.hints.set(key, options?.locationHint ?? null);
    const ctx = fakeContext(id);
    const object = this.build(ctx);
    this.objects.set(key, object);
    this.contexts.set(key, ctx);
    return object;
  }

  resetObject(name: string): T {
    const key = this.idFromName(name).toString();
    const ctx = this.contexts.get(key);
    if (!ctx || !this.build) throw new Error(`${this.name} has no home ${name}`);
    const object = this.build(ctx);
    this.objects.set(key, object);
    return object;
  }

  machine(name: string): FakeMachine {
    const ctx = this.contexts.get(this.idFromName(name).toString());
    if (!ctx) throw new Error(`${this.name} has no home ${name}`);
    return ctx.machine;
  }

  async settle(): Promise<void> {
    for (let round = 0; round < 5; round += 1) {
      const pending = [...this.contexts.values()].flatMap((ctx) => ctx.pending.splice(0));
      if (!pending.length) return;
      await Promise.allSettled(pending);
    }
  }
}
