import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { within } from "./hang-watch.ts";

export type MachineInstance = "standard-1" | "standard-4";
export type MachineStatus = "stopped" | "running" | "healthy";

export interface MachineStart {
  image: string;
  instance: MachineInstance;
  labels: Record<string, string>;
}

export interface MachineWait {
  portReadyTimeoutMS?: number;
}

export interface MachineContext<Params = unknown> {
  containerId: string;
  className: string;
  params?: Params;
}

export type MachineHandler = (request: Request, env: Env, context: MachineContext<any>) => Response | Promise<Response>;

export interface MachineStop {
  exitCode: number;
  reason: string;
}

interface Route {
  method: string;
  params?: unknown;
}

interface Due {
  callback: string;
  at: number;
}

interface OutboundProps {
  className: string;
  containerId: string;
  method: string;
  params?: unknown;
}

interface OutboundExports {
  HomeOutbound(options: { props: OutboundProps }): Fetcher;
}

const ROUTES_KEY = "machine-routes";
const SCHEDULES_KEY = "machine-schedules";
const STATUS_KEY = "machine-status";
export const MACHINE_LINGER_MS = 20 * 60_000;
export const MACHINE_CHECK_MS = 60_000;
export const SCHEDULED_PATIENCE_MS = 2 * 60_000;
export const PORT_READY_MS = 20_000;
const PORT_PING_MS = 5_000;
const PORT_POLL_MS = 300;
const SIGTERM = 15;
const LOST_CONNECTION = "Network connection lost.";
const handlersByClass = new Map<string, Record<string, MachineHandler>>();

export function sleepSeconds(value: string | number): number {
  if (typeof value === "number") return value;
  const match = /^(\d+)([smh])$/.exec(value);
  if (!match) throw new Error(`invalid time expression ${value}`);
  return Number(match[1]) * (match[2] === "h" ? 3600 : match[2] === "m" ? 60 : 1);
}

function said(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function exitCodeOf(error: unknown): number {
  const code = (error as { exitCode?: unknown } | null)?.exitCode;
  return typeof code === "number" ? code : 1;
}

export class HomeOutbound extends WorkerEntrypoint<Env, OutboundProps> {
  override async fetch(request: Request): Promise<Response> {
    const { className, containerId, method, params } = this.ctx.props;
    const handler = handlersByClass.get(className)?.[method];
    if (!handler) return new Response("Origin is disallowed", { status: 520 });
    return handler(request, this.env, { containerId, className, params });
  }
}

export abstract class MachineHost extends DurableObject<Env> {
  static get outboundHandlers(): Record<string, MachineHandler> | undefined {
    return handlersByClass.get(this.name);
  }

  static set outboundHandlers(handlers: Record<string, MachineHandler>) {
    handlersByClass.set(this.name, { ...handlersByClass.get(this.name), ...handlers });
  }

  defaultPort?: number;
  sleepAfter: string | number = "10m";
  enableInternet = true;
  envVars: Record<string, string> = {};
  private status: MachineStatus;
  private routes: Record<string, Route>;
  private schedules: Due[];
  private activeUntil = 0;
  private inflight = 0;
  private starting: Promise<void> | null = null;
  private watching: Promise<void> | null = null;

  protected abstract machineStart(): MachineStart;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (!ctx.container) throw new Error("This home has no container configured.");
    this.status = ctx.storage.kv.get<MachineStatus>(STATUS_KEY) ?? "stopped";
    this.routes = ctx.storage.kv.get<Record<string, Route>>(ROUTES_KEY) ?? {};
    this.schedules = ctx.storage.kv.get<Due[]>(SCHEDULES_KEY) ?? [];
    void ctx.blockConcurrencyWhile(async () => {
      await Promise.resolve();
      this.renewActivityTimeout();
      if (this.machine.running) {
        await this.machine.setInactivityTimeout(MACHINE_LINGER_MS);
        await this.interceptRoutes();
        this.watch();
      }
      await this.armAlarm();
    });
  }

  protected get machine(): Container {
    return this.ctx.container!;
  }

  async getState(): Promise<{ status: MachineStatus }> {
    return { status: this.machine.running ? this.status : "stopped" };
  }

  async setOutboundByHost(host: string, method: string, params?: unknown): Promise<void> {
    if (!(this.constructor as typeof MachineHost).outboundHandlers?.[method]) throw new Error(`No outbound handler ${method} for ${this.constructor.name}`);
    this.routes = { ...this.routes, [host]: params === undefined ? { method } : { method, params } };
    this.ctx.storage.kv.put(ROUTES_KEY, this.routes);
    if (this.machine.running) await this.intercept(host);
  }

  startAndWaitForPorts(port = this.defaultPort, options: MachineWait = {}): Promise<void> {
    if (port === undefined) return Promise.reject(new Error("This home has no port to wait for."));
    this.starting ??= this.launch(port, options).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async containerFetch(request: Request, port = this.defaultPort): Promise<Response> {
    if (port === undefined) throw new Error("This home has no port to send to.");
    if (!this.machine.running || this.status !== "healthy") {
      try {
        await this.startAndWaitForPorts(port);
      } catch (error) {
        return new Response(`Failed to start container: ${said(error)}`, { status: 500 });
      }
    }
    this.inflight += 1;
    this.renewActivityTimeout();
    try {
      const response = await this.machine.getTcpPort(port).fetch(request.url.replace("https:", "http:"), request);
      if (response.webSocket) return this.relaySocket(response);
      if (!response.body) {
        this.settle();
        return response;
      }
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      void response.body.pipeTo(writable).catch(() => undefined).finally(() => this.settle());
      return new Response(readable, { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (error) {
      this.settle();
      if (said(error).includes(LOST_CONNECTION)) return new Response("Container suddenly disconnected, try again", { status: 500 });
      console.error(`Error proxying request to container ${this.ctx.id.toString()}: ${said(error)}`);
      return new Response(`Error proxying request to container: ${said(error)}`, { status: 500 });
    }
  }

  async fetch(request: Request): Promise<Response> {
    return this.containerFetch(request, this.defaultPort);
  }

  async stop(): Promise<void> {
    if (this.machine.running) this.machine.signal(SIGTERM);
  }

  async destroy(): Promise<void> {
    await this.machine.destroy();
    await this.noteStopped();
  }

  async schedule(when: Date | number, callback: string): Promise<void> {
    if (typeof (this as unknown as Record<string, unknown>)[callback] !== "function") throw new Error(`this.${callback} is not a function`);
    const at = when instanceof Date ? when.getTime() : Date.now() + when * 1000;
    this.schedules = [...this.schedules, { callback, at }];
    this.ctx.storage.kv.put(SCHEDULES_KEY, this.schedules);
    await this.armAlarm();
  }

  deleteSchedules(callback: string): void {
    const kept = this.schedules.filter((due) => due.callback !== callback);
    if (kept.length === this.schedules.length) return;
    this.schedules = kept;
    this.ctx.storage.kv.put(SCHEDULES_KEY, this.schedules);
  }

  scheduled(callback: string): number[] {
    return this.schedules.filter((due) => due.callback === callback).map((due) => due.at);
  }

  renewActivityTimeout(): void {
    this.activeUntil = Date.now() + sleepSeconds(this.sleepAfter) * 1000;
  }

  async onActivityExpired(): Promise<void> {
    await this.stop();
  }

  onStop(_ended: MachineStop): void | Promise<void> {}

  protected willStart(_start: MachineStart): void {}

  async alarm(): Promise<void> {
    try {
      await this.runDue();
      if (!this.machine.running) {
        await this.noteStopped();
        return;
      }
      if (this.inflight === 0 && Date.now() >= this.activeUntil) {
        await this.onActivityExpired();
        this.renewActivityTimeout();
      }
    } finally {
      await this.armAlarm({ again: true });
    }
  }

  private async launch(port: number, { portReadyTimeoutMS = PORT_READY_MS }: MachineWait): Promise<void> {
    await this.noteStopped();
    if (!this.machine.running) {
      const start = this.machineStart();
      this.willStart(start);
      await this.interceptRoutes();
      this.machine.start({ image: start.image, instance: start.instance, labels: start.labels, env: this.envVars, enableInternet: this.enableInternet });
      this.watch();
      this.setStatus("running");
      await this.machine.setInactivityTimeout(MACHINE_LINGER_MS);
    }
    this.renewActivityTimeout();
    await this.armAlarm();
    await this.waitForPort(port, portReadyTimeoutMS);
    this.setStatus("healthy");
  }

  private async waitForPort(port: number, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const tcp = this.machine.getTcpPort(port);
    for (;;) {
      try {
        await tcp.fetch("http://ping", { signal: AbortSignal.timeout(PORT_PING_MS) });
        return;
      } catch (error) {
        if (!this.machine.running) throw new Error(`The home's computer stopped while starting: ${said(error)}`);
        if (Date.now() >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, PORT_POLL_MS));
      }
    }
  }

  private watch(): void {
    if (this.watching) return;
    const watched: Promise<void> = this.machine.monitor().then(
      (): MachineStop => ({ exitCode: 0, reason: "exit" }),
      (error: unknown): MachineStop => ({ exitCode: exitCodeOf(error), reason: said(error) }),
    ).then(async (ended) => {
      if (this.watching !== watched) return;
      this.watching = null;
      await this.ended(ended);
    });
    this.watching = watched;
  }

  private async noteStopped(): Promise<void> {
    if (this.machine.running || this.status === "stopped") return;
    this.watching = null;
    await this.ended({ exitCode: 0, reason: "exit" });
  }

  private async ended(ended: MachineStop): Promise<void> {
    if (this.status === "stopped") return;
    this.setStatus("stopped");
    await this.onStop(ended);
  }

  private setStatus(status: MachineStatus): void {
    this.status = status;
    this.ctx.storage.kv.put(STATUS_KEY, status);
  }

  private async interceptRoutes(): Promise<void> {
    for (const host of Object.keys(this.routes)) await this.intercept(host);
  }

  private async intercept(host: string): Promise<void> {
    const route = this.routes[host];
    if (!route) return;
    const exports = this.ctx.exports as unknown as OutboundExports;
    const props: OutboundProps = { className: this.constructor.name, containerId: this.ctx.id.toString(), method: route.method, ...(route.params === undefined ? {} : { params: route.params }) };
    await this.machine.interceptOutboundHttp(host, exports.HomeOutbound({ props }));
  }

  private settle(): void {
    this.inflight = Math.max(0, this.inflight - 1);
    if (this.inflight === 0) this.renewActivityTimeout();
  }

  private relaySocket(response: Response): Response {
    const inner = response.webSocket!;
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      this.settle();
    };
    const closeCode = (code: number) => (code === 1005 || code === 1006 ? 1000 : code);
    inner.accept();
    server.accept();
    server.addEventListener("message", (event) => {
      this.renewActivityTimeout();
      try { inner.send(event.data); } catch { server.close(1011, "Failed to forward message to container"); }
    });
    inner.addEventListener("message", (event) => {
      this.renewActivityTimeout();
      try { server.send(event.data); } catch { inner.close(1011, "Failed to forward message to client"); }
    });
    server.addEventListener("close", (event) => {
      done();
      inner.close(closeCode(event.code), event.reason);
    });
    inner.addEventListener("close", (event) => {
      done();
      server.close(closeCode(event.code), event.reason);
    });
    server.addEventListener("error", () => {
      done();
      inner.close(1011, "Client WebSocket error");
    });
    inner.addEventListener("error", () => {
      done();
      server.close(1011, "Container WebSocket error");
    });
    return new Response(null, { status: response.status, webSocket: client, headers: response.headers });
  }

  private nextDue(): number {
    return this.schedules.reduce((soonest, due) => Math.min(soonest, due.at), Infinity);
  }

  private async runDue(): Promise<void> {
    const now = Date.now();
    const due = this.schedules.filter((entry) => entry.at <= now);
    if (!due.length) return;
    this.schedules = this.schedules.filter((entry) => !due.includes(entry));
    this.ctx.storage.kv.put(SCHEDULES_KEY, this.schedules);
    for (const entry of due) {
      const callback = (this as unknown as Record<string, unknown>)[entry.callback];
      if (typeof callback !== "function") {
        console.error(`laterdog home: no ${entry.callback} to run`);
        continue;
      }
      const ran = (async () => { await (callback as () => unknown).call(this); })().then(
        () => true,
        (error: unknown) => {
          console.error(`laterdog home: ${entry.callback} failed: ${said(error)}`);
          return true;
        },
      );
      if (!(await within(ran, SCHEDULED_PATIENCE_MS, false))) {
        console.error(`laterdog home: ${entry.callback} has run for over ${SCHEDULED_PATIENCE_MS / 1000} s; what is due after it goes ahead`);
      }
    }
  }

  private async armAlarm({ again = false } = {}): Promise<void> {
    const next = Math.min(this.nextDue(), this.machine.running ? Date.now() + MACHINE_CHECK_MS : Infinity);
    if (next === Infinity) {
      if (again) await this.ctx.storage.deleteAlarm();
      return;
    }
    const current = again ? null : await this.ctx.storage.getAlarm();
    if (current === null || current > next) await this.ctx.storage.setAlarm(next);
  }
}
