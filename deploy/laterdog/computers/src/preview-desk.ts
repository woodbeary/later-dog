import { type Refusal, constantTimeEqual } from "./auth";
import { TooLarge, json, readLimited, within } from "./http";
import { newPreviewId, newPreviewSecret } from "./ids";
import {
  LOOPBACK_REASON,
  NULL_BODY_STATUSES,
  PREVIEWS_PER_COMPUTER,
  PREVIEW_CONTROL,
  PREVIEW_OPEN_WAIT_MS,
  PREVIEW_START_GRACE_MS,
  PREVIEW_START_PATH,
  type PreviewInput,
  type PreviewLink,
  type PreviewMode,
  type PreviewStart,
  type PreviewTarget,
  type PreviewView,
  type Serving,
  downstreamHeaders,
  isNavigation,
  loopbackOnly,
  parsePreviewProcess,
  previewScriptArgs,
  previewScriptEnv,
  previewView,
  sameOriginCall,
  upstreamHeaders,
  upstreamOrigin,
  visitorState,
} from "./preview-links";
import { DROPPED_MESSAGE, endedResponse, previewPage, startingPage } from "./preview-pages";
import { type PipedSocket, acceptVisitorSocket, closeQuietly, pipeSockets } from "./preview-socket";
import { messagePage } from "./viewer";

type Outcome<T> = { ok: true; value: T } | { ok: false; refusal: Refusal };

export interface PreviewMachine {
  id: string;
  state: "starting" | "running" | "sleeping" | "stopping" | "error";
  generation: number;
  eligible: boolean;
}

export interface PreviewSocketLike {
  opened: Promise<unknown>;
  close(): Promise<void> | void;
}

export interface PreviewPort {
  fetch(input: string, init?: RequestInit): Promise<Response>;
  connect(address: string): PreviewSocketLike;
}

export interface PreviewHost {
  machine(): PreviewMachine | undefined;
  awake(): boolean;
  wake(): Promise<Outcome<unknown>>;
  shell(argv: string[], env: Record<string, string>): Promise<{ exitCode: number; stdout: string }>;
  port(port: number): PreviewPort;
  visited(): void;
  hold(): () => void;
  stored(): PreviewLink[];
  store(links: PreviewLink[]): void;
  scriptEnv: Readonly<Record<string, string>>;
}

export interface PreviewOpened {
  preview: PreviewView;
  created: boolean;
}

export const NOT_ON_CLOUD = "Fixed links come with later.dog Cloud, not the free trial.";
export const PREVIEWS_OFF = "Fixed preview links are not switched on for this service yet.";
export const EXITED_CLEAN = (port: number) =>
  `The command finished without leaving a server on port ${port}. Give the command that runs the server itself in the foreground, not one that starts it and returns.`;

const PROBE_MS = 3_000;
const POLL_MS = 1_500;
const OPENED_WRITE_MS = 60_000;
const START_BODY_MAX = 1024;
const QUIET = { "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" };

const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });
const fail = (status: number, code: string, message: string): Outcome<never> => ({ ok: false, refusal: { status, code, message } });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const describeError = (error: unknown) => (error instanceof Error ? error.message : String(error));
const failed = (reason: string, log?: string): Serving => ({ state: "failed", reason, ...(log ? { log } : {}) });

export class PreviewDesk {
  private readonly sockets = new Map<PipedSocket, { upstream: PipedSocket; link: string }>();
  private readonly turns = new Map<string, Promise<unknown>>();
  private readonly openedWrites = new Map<string, number>();

  constructor(
    private readonly host: PreviewHost,
    private readonly domain: () => string | undefined,
  ) {}

  get openSockets(): number {
    return this.sockets.size;
  }

  async open(input: PreviewInput): Promise<Outcome<PreviewOpened>> {
    const domain = this.domain();
    if (!domain) return fail(503, "previews_off", PREVIEWS_OFF);
    const machine = this.host.machine();
    if (!machine) return fail(404, "not_found", "No computer with that id.");
    if (!machine.eligible) return fail(409, "previews_not_in_trial", NOT_ON_CLOUD);
    const links = this.host.stored();
    const existing = links.find((link) => link.port === input.port);
    if (!existing && links.length >= PREVIEWS_PER_COMPUTER) {
      return fail(409, "too_many_previews", `A computer keeps at most ${PREVIEWS_PER_COMPUTER} links. Close one that is no longer needed first.`);
    }
    const now = Date.now();
    const changed = existing !== undefined && (existing.command !== input.command || existing.cwd !== input.cwd);
    const link: PreviewLink = existing
      ? { ...existing, command: input.command, cwd: input.cwd, ...(input.name ? { name: input.name } : {}), updatedAt: now }
      : { id: newPreviewId(), secret: newPreviewSecret(), port: input.port, command: input.command, cwd: input.cwd, ...(input.name ? { name: input.name } : {}), createdAt: now, updatedAt: now };
    if (changed) delete link.lastStart;
    this.host.store(existing ? links.map((each) => (each.id === link.id ? link : each)) : [...links, link]);
    console.log(`laterdog computers: ${machine.id} preview ${link.id} ${existing ? "updated" : "opened"} for port ${link.port}`);
    const release = this.host.hold();
    let serving: Serving;
    try {
      serving = input.start ? await this.settle(link.id, changed ? "restart" : "retry") : await this.ensure(link.id, { wake: false, mode: "check" });
    } finally {
      release();
    }
    return ok({ preview: previewView(this.link(link.id) ?? link, domain, machine.id, serving), created: !existing });
  }

  async list(): Promise<Outcome<PreviewView[]>> {
    const domain = this.domain();
    if (!domain) return fail(503, "previews_off", PREVIEWS_OFF);
    const machine = this.host.machine();
    if (!machine) return fail(404, "not_found", "No computer with that id.");
    const awake = machine.state === "running" && this.host.awake();
    const views = await Promise.all(this.host.stored().map(async (link) => {
      const serving: Serving = !awake
        ? { state: machine.state === "starting" ? "waking" : "asleep" }
        : (await this.answers(link.port))
          ? { state: "answering" }
          : link.lastStart?.generation === machine.generation && link.lastStart.outcome === "failed"
            ? failed(link.lastStart.reason ?? "It did not start.")
            : { state: "stopped" };
      return previewView(link, domain, machine.id, serving);
    }));
    return ok(views);
  }

  async close(id: string): Promise<Outcome<{ closed: true }>> {
    const machine = this.host.machine();
    if (!machine) return fail(404, "not_found", "No computer with that id.");
    const links = this.host.stored();
    const link = links.find((each) => each.id === id);
    if (!link) return fail(404, "preview_not_found", "No link with that id on this computer.");
    this.host.store(links.filter((each) => each.id !== id));
    for (const [browser, entry] of this.sockets) {
      if (entry.link !== id) continue;
      closeQuietly(browser, 4010, "This link was closed.");
      closeQuietly(entry.upstream, 1000, "This link was closed.");
      this.sockets.delete(browser);
    }
    console.log(`laterdog computers: ${machine.id} preview ${id} closed`);
    if (machine.state === "running" && this.host.awake()) {
      await this.turn(id, async () => {
        try {
          await this.host.shell(previewScriptArgs("stop", link, machine.generation), previewScriptEnv(this.host.scriptEnv, link));
        } catch (error) {
          console.warn(`laterdog computers: ${machine.id} preview ${id} server did not stop: ${describeError(error)}`);
        }
      });
    }
    return ok({ closed: true as const });
  }

  closeSockets(code: number, reason: string): void {
    for (const [browser, entry] of this.sockets) {
      closeQuietly(browser, code, reason);
      closeQuietly(entry.upstream, 1000, reason);
    }
    this.sockets.clear();
  }

  async serve(request: Request, url: URL, target: Extract<PreviewTarget, { kind: "link" }>): Promise<Response> {
    const navigation = isNavigation(request);
    const machine = this.host.machine();
    const link = machine && machine.id === target.computerId ? this.bySecret(target.secret) : undefined;
    if (!machine || !link) return endedResponse(navigation);
    if (url.pathname.startsWith(PREVIEW_CONTROL)) {
      if (url.pathname === PREVIEW_START_PATH && request.method === "POST") return this.startCall(request, url, link);
      return new Response("Not found\n", { status: 404, headers: QUIET });
    }
    if (machine.state === "running" && this.host.awake()) {
      const proxied = await this.proxy(request, url, link);
      if (proxied) return proxied;
      if (await this.answers(link.port)) {
        if (!navigation) return json({ state: "dropped", message: DROPPED_MESSAGE }, 502, QUIET);
        return previewPage(502, (nonce) => messagePage({ title: link.name ?? "Your page", message: DROPPED_MESSAGE, nonce }));
      }
    }
    if (!navigation) return json({ state: "starting", message: "The page is starting. Try again in a moment." }, 503, { ...QUIET, "retry-after": "5" });
    return previewPage(503, (nonce) => startingPage({ ...(link.name ? { name: link.name } : {}), nonce }), { "retry-after": "5" });
  }

  private link(id: string): PreviewLink | undefined {
    return this.host.stored().find((link) => link.id === id);
  }

  private bySecret(secret: string): PreviewLink | undefined {
    let found: PreviewLink | undefined;
    for (const link of this.host.stored()) if (constantTimeEqual(link.secret, secret)) found = link;
    return found;
  }

  private async startCall(request: Request, url: URL, link: PreviewLink): Promise<Response> {
    if (!sameOriginCall(request, url.origin)) return json({ state: "refused" }, 403, QUIET);
    let asked: { wake?: unknown; again?: unknown } = {};
    try {
      const bytes = await readLimited(request.body, START_BODY_MAX);
      if (bytes.byteLength) asked = JSON.parse(new TextDecoder().decode(bytes)) ?? {};
    } catch (error) {
      if (!(error instanceof TooLarge) && !(error instanceof SyntaxError)) throw error;
      return json({ state: "refused" }, 400, QUIET);
    }
    const serving = await this.ensure(link.id, { wake: asked.wake === true, mode: asked.again === true ? "retry" : "start" });
    return json(visitorState(serving), 200, QUIET);
  }

  private async settle(id: string, first: PreviewMode): Promise<Serving> {
    const deadline = Date.now() + PREVIEW_OPEN_WAIT_MS;
    let mode = first;
    for (;;) {
      const serving = await this.ensure(id, { wake: false, mode });
      if (serving.state !== "starting" || Date.now() >= deadline) return serving;
      mode = "start";
      await pause(POLL_MS);
    }
  }

  private turn<T>(id: string, work: () => Promise<T>): Promise<T> {
    const before = this.turns.get(id) ?? Promise.resolve();
    const next = before.then(work, work);
    const settled = next.catch(() => undefined);
    this.turns.set(id, settled);
    void settled.then(() => {
      if (this.turns.get(id) === settled) this.turns.delete(id);
    });
    return next;
  }

  private ensure(id: string, options: { wake: boolean; mode: PreviewMode }): Promise<Serving> {
    return this.turn(id, () => this.step(id, options));
  }

  private async step(id: string, options: { wake: boolean; mode: PreviewMode }): Promise<Serving> {
    let machine = this.host.machine();
    const link = this.link(id);
    if (!machine || !link) return { state: "ended" };
    if (!machine.eligible) return { state: "unavailable", reason: NOT_ON_CLOUD };
    if (!(machine.state === "running" && this.host.awake())) {
      if (machine.state === "starting" && this.host.awake()) return { state: "waking" };
      if (!options.wake) return { state: "asleep" };
      const woke = await this.host.wake();
      if (!woke.ok) return { state: "unavailable", reason: woke.refusal.message };
      machine = this.host.machine();
      if (!machine || machine.state !== "running" || !this.host.awake()) return { state: "waking" };
    }
    const generation = machine.generation;
    if (options.mode !== "restart" && (await this.answers(link.port))) return this.note(machine.id, link, generation, { state: "answering" });
    let ran: { exitCode: number; stdout: string };
    try {
      ran = await this.host.shell(previewScriptArgs(options.mode, link, generation), previewScriptEnv(this.host.scriptEnv, link));
    } catch (error) {
      console.warn(`laterdog computers: ${machine.id} preview ${link.id} start check failed: ${describeError(error)}`);
      return { state: "starting" };
    }
    if (ran.exitCode !== 0) return this.note(machine.id, link, generation, failed(`The computer could not run the start check (exit ${ran.exitCode}).`));
    const seen = parsePreviewProcess(ran.stdout);
    const log = seen.log.trim() || undefined;
    if (loopbackOnly(seen.listening)) return this.note(machine.id, link, generation, failed(LOOPBACK_REASON(link.port), log));
    switch (seen.state) {
      case "started":
        console.log(`laterdog computers: ${machine.id} preview ${link.id} started its server for port ${link.port} (generation ${generation})`);
        return this.note(machine.id, link, generation, { state: "starting" }, true);
      case "running": {
        const start = link.lastStart;
        if (start?.generation !== generation || start.outcome !== "starting") return this.note(machine.id, link, generation, { state: "starting" }, true);
        if (Date.now() - start.at > PREVIEW_START_GRACE_MS) {
          return this.note(machine.id, link, generation, failed(`Nothing answered on port ${link.port} within ${PREVIEW_START_GRACE_MS / 1000} seconds of starting.`, log));
        }
        return { state: "starting" };
      }
      case "exited":
        return this.note(machine.id, link, generation, failed(seen.exitCode === 0 ? EXITED_CLEAN(link.port) : `The command stopped with exit code ${seen.exitCode ?? "unknown"}.`, log));
      case "nofolder":
        return this.note(machine.id, link, generation, failed(`The folder ${link.cwd} is not on the computer.`));
      case "none":
        return { state: "stopped" };
      default:
        return this.note(machine.id, link, generation, failed("The start check gave an answer later.dog does not know."));
    }
  }

  private note(computerId: string, link: PreviewLink, generation: number, serving: Serving, fresh = false): Serving {
    const now = Date.now();
    const before = link.lastStart;
    let next: PreviewStart | undefined;
    if (serving.state === "starting" && fresh) next = { at: now, generation, outcome: "starting" };
    else if (serving.state === "answering") {
      if (before?.generation === generation && before.outcome === "answering") return serving;
      next = before?.generation === generation && before.outcome === "starting"
        ? { at: before.at, generation, outcome: "answering", ms: now - before.at }
        : { at: now, generation, outcome: "answering" };
    } else if (serving.state === "failed") {
      if (before?.generation === generation && before.outcome === "failed" && before.reason === serving.reason) return serving;
      next = { at: before?.generation === generation ? before.at : now, generation, outcome: "failed", reason: serving.reason };
      console.warn(`laterdog computers: ${computerId} preview ${link.id} on port ${link.port} did not start: ${serving.reason}`);
    }
    if (next) {
      const links = this.host.stored();
      const index = links.findIndex((each) => each.id === link.id);
      if (index !== -1) {
        links[index] = { ...links[index]!, lastStart: next };
        this.host.store(links);
      }
    }
    return serving;
  }

  private async answers(port: number): Promise<boolean> {
    let socket: PreviewSocketLike | undefined;
    try {
      socket = this.host.port(port).connect(`127.0.0.1:${port}`);
      const opened = await within(socket.opened.then(() => true, () => false), PROBE_MS);
      return opened === true;
    } catch {
      return false;
    } finally {
      try {
        await socket?.close();
      } catch {}
    }
  }

  private opened(id: string): void {
    const now = Date.now();
    if (now - (this.openedWrites.get(id) ?? 0) < OPENED_WRITE_MS) return;
    this.openedWrites.set(id, now);
    const links = this.host.stored();
    const index = links.findIndex((each) => each.id === id);
    if (index === -1) return;
    links[index] = { ...links[index]!, openedAt: now };
    this.host.store(links);
  }

  private async proxy(request: Request, url: URL, link: PreviewLink): Promise<Response | undefined> {
    const origins = { preview: url.origin, port: link.port };
    const target = `${upstreamOrigin(link.port)}${url.pathname}${url.search}`;
    const port = this.host.port(link.port);
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") return this.proxySocket(request, link, target, port, origins);
    const body = request.method === "GET" || request.method === "HEAD" ? null : request.body;
    const release = this.host.hold();
    let response: Response;
    try {
      response = await port.fetch(target, { method: request.method, headers: upstreamHeaders(request.headers, origins), body, redirect: "manual" });
    } catch {
      return undefined;
    } finally {
      release();
    }
    this.opened(link.id);
    return new Response(NULL_BODY_STATUSES.has(response.status) || request.method === "HEAD" ? null : response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: downstreamHeaders(response.headers, origins),
    });
  }

  private async proxySocket(request: Request, link: PreviewLink, target: string, port: PreviewPort, origins: { preview: string; port: number }): Promise<Response | undefined> {
    let response: Response;
    try {
      response = await port.fetch(target, { headers: upstreamHeaders(request.headers, origins, { socket: true }) });
    } catch {
      return undefined;
    }
    const upstream = response.webSocket;
    if (!upstream) return new Response(response.body, { status: response.status, headers: downstreamHeaders(response.headers, origins) });
    upstream.accept();
    const { browser, response: answer } = acceptVisitorSocket(response.headers.get("sec-websocket-protocol"));
    this.sockets.set(browser, { upstream, link: link.id });
    this.opened(link.id);
    this.host.visited();
    pipeSockets(browser, upstream, {
      visitorSpoke: () => this.host.visited(),
      ended: () => {
        this.sockets.delete(browser);
      },
    });
    return answer;
  }
}
