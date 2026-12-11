import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { connect, createServer, isIP, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  ATTACH_CREDIT_LIMIT, AttachState, byteFrame, CreditCap, creditFrame, EGRESS_HOST, EGRESS_PORT, EGRESS_PROTOCOL, EGRESS_SOCKET, encodeFrame,
  Frame, FrameReader, MAX_ATTACH_STREAMS, MAX_DATA_BYTES, openFrame, readCredit, Route, STREAM_WINDOW, type CreditRelease, type EgressFrame,
} from "./egress-frames.ts";

export const LOCAL_WINDOW = STREAM_WINDOW;
export const LOCAL_CREDIT_BATCH = 8 * 1024;
export const ROUTE_WAIT_MS = 12_000;
const DIAL_MS = 15_000;
const HEAD_LIMIT = 64 * 1024;
const MAX_STREAM_ID = 0xffff_ffff;
const ESTABLISHED = "HTTP/1.1 200 Connection Established\r\n\r\n";
const HOP_HEADERS = new Set(["proxy-connection", "proxy-authorization", "connection", "keep-alive"]);

export interface Target { host: string; port: number }
export type ProxyRequest =
  | { kind: "connect"; target: Target; rest: Buffer }
  | { kind: "http"; target: Target; head: Buffer; rest: Buffer }
  | { kind: "refused"; status: number; reason: string };

export type Dial = (target: Target) => Socket;

export const answer = (status: number, reason: string) =>
  `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`;

function turnAway(client: Socket, status: number, reason: string): void {
  if (client.destroyed) return;
  client.resume();
  client.end(answer(status, reason));
}

const refused = (status: number, reason: string): ProxyRequest => ({ kind: "refused", status, reason });

export function headEnd(buffer: Buffer): number {
  const end = buffer.indexOf("\r\n\r\n");
  return end < 0 ? -1 : end + 4;
}

function authority(text: string): Target | null {
  const bracketed = /^\[([0-9a-fA-F:.]+)\]:(\d{1,5})$/.exec(text);
  const plain = /^([^\s:[\]/@]+):(\d{1,5})$/.exec(text);
  const found = bracketed ?? plain;
  if (!found) return null;
  const port = Number(found[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (bracketed && isIP(found[1]) !== 6) return null;
  return { host: found[1].toLowerCase(), port };
}

export function parseProxyRequest(buffer: Buffer): ProxyRequest {
  const end = headEnd(buffer);
  if (end < 0) return refused(400, "Bad Request");
  const lines = buffer.subarray(0, end - 4).toString("latin1").split("\r\n");
  const rest = Buffer.from(buffer.subarray(end));
  const requestLine = /^([A-Z]+) (\S+) (HTTP\/1\.[01])$/.exec(lines[0] ?? "");
  if (!requestLine) return refused(400, "Bad Request");
  const [, method, target, version] = requestLine;
  if (method === "CONNECT") {
    const where = authority(target);
    return where ? { kind: "connect", target: where, rest } : refused(400, "Bad Request");
  }
  let url: URL;
  try { url = new URL(target); } catch { return refused(400, "Bad Request"); }
  if (url.protocol !== "http:") return refused(400, "Bad Request");
  if (url.username || url.password) return refused(400, "Bad Request");
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (!host) return refused(400, "Bad Request");
  const kept = lines.slice(1).filter(line => !HOP_HEADERS.has(line.slice(0, line.indexOf(":")).trim().toLowerCase()));
  const named = kept.some(line => line.slice(0, line.indexOf(":")).trim().toLowerCase() === "host");
  const head = [
    `${method} ${url.pathname}${url.search} ${version}`,
    ...(named ? [] : [`Host: ${url.host}`]),
    ...kept,
    "Connection: close",
    "",
    "",
  ].join("\r\n");
  return { kind: "http", target: { host, port: url.port ? Number(url.port) : 80 }, head: Buffer.from(head, "latin1"), rest };
}

const directDial: Dial = (target) => connect({ host: target.host, port: target.port, allowHalfOpen: true });

interface MacStream {
  id: number;
  socket: Socket;
  sendCredit: number;
  queue: Buffer[];
  queued: number;
  received: number;
  consumed: number;
  credited: number;
  clientEnded: boolean;
  endSent: boolean;
  homeEnded: boolean;
  closed: boolean;
}

interface Waiting { resolve: (route: number) => void; timer: NodeJS.Timeout }

class AttachSide {
  readonly streams = new Map<number, MacStream>();
  readonly waiting = new Map<number, Waiting>();
  state: number = AttachState.ask;
  private next = 1;
  private reader = new FrameReader();
  gone = false;
  readonly socket: Socket;
  private readonly onFrame: (attach: AttachSide, frame: EgressFrame) => void;
  private readonly onGone: (attach: AttachSide) => void;
  constructor(socket: Socket, onFrame: (attach: AttachSide, frame: EgressFrame) => void, onGone: (attach: AttachSide) => void) {
    this.socket = socket;
    this.onFrame = onFrame;
    this.onGone = onGone;
    socket.on("data", (chunk: Buffer) => {
      let frames: EgressFrame[];
      try { frames = this.reader.push(chunk); } catch { socket.destroy(); return; }
      for (const frame of frames) {
        if (this.gone) return;
        this.onFrame(this, frame);
      }
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => this.drop());
    this.send(byteFrame(Frame.hello, 0, EGRESS_PROTOCOL));
  }
  send(frame: Buffer): void {
    if (!this.gone && !this.socket.destroyed) this.socket.write(frame);
  }
  allocate(): number | null {
    for (let tries = 0; tries < 1024; tries++) {
      const id = this.next;
      this.next = this.next >= MAX_STREAM_ID ? 1 : this.next + 1;
      if (!this.streams.has(id) && !this.waiting.has(id)) return id;
    }
    return null;
  }
  drop(): void {
    if (this.gone) return;
    this.gone = true;
    for (const waiting of this.waiting.values()) { clearTimeout(waiting.timer); waiting.resolve(Route.direct); }
    this.waiting.clear();
    for (const stream of this.streams.values()) { stream.closed = true; stream.socket.destroy(); }
    this.streams.clear();
    this.socket.destroy();
    this.onGone(this);
  }
}

export interface DaemonOptions {
  host?: string;
  port?: number;
  socket?: string;
  dial?: Dial;
  routeWaitMs?: number;
}

export interface Daemon {
  port: number;
  attached(): boolean;
  close(): Promise<void>;
}

export async function startDaemon(options: DaemonOptions = {}): Promise<Daemon> {
  const dial = options.dial ?? directDial;
  const routeWaitMs = options.routeWaitMs ?? ROUTE_WAIT_MS;
  const socketPath = options.socket ?? EGRESS_SOCKET;
  let attach: AttachSide | null = null;
  const clients = new Set<Socket>();

  const goDirect = (client: Socket, request: Exclude<ProxyRequest, { kind: "refused" }>) => {
    const upstream = dial(request.target);
    let connected = false;
    const timer = setTimeout(() => { if (!connected) upstream.destroy(new Error("dial timed out")); }, DIAL_MS);
    timer.unref();
    upstream.once("connect", () => {
      connected = true;
      clearTimeout(timer);
      if (request.kind === "connect") client.write(ESTABLISHED);
      else upstream.write(request.head);
      if (request.rest.length) upstream.write(request.rest);
      client.pipe(upstream);
      upstream.pipe(client);
      client.resume();
    });
    upstream.on("error", () => {
      clearTimeout(timer);
      if (connected) client.destroy();
      else turnAway(client, 502, "Bad Gateway");
    });
    client.on("close", hadError => {
      if (hadError || !connected) upstream.destroy();
      else upstream.end();
    });
  };

  const grant = (side: AttachSide, stream: MacStream) => {
    const owed = stream.consumed + LOCAL_WINDOW - stream.credited;
    if (owed <= 0 || stream.closed) return;
    if (owed < LOCAL_CREDIT_BATCH && stream.received > stream.consumed) return;
    stream.credited += owed;
    side.send(creditFrame(stream.id, owed));
  };

  const pump = (side: AttachSide, stream: MacStream) => {
    while (stream.queue.length && stream.sendCredit > 0 && !stream.closed) {
      const head = stream.queue[0];
      const size = Math.min(head.length, stream.sendCredit, MAX_DATA_BYTES);
      side.send(encodeFrame(Frame.data, stream.id, head.subarray(0, size)));
      stream.sendCredit -= size;
      stream.queued -= size;
      if (size === head.length) stream.queue.shift();
      else stream.queue[0] = head.subarray(size);
    }
    if (stream.closed) return;
    if (stream.queue.length) stream.socket.pause();
    else if (stream.clientEnded && !stream.endSent) { stream.endSent = true; side.send(encodeFrame(Frame.end, stream.id)); }
    else stream.socket.resume();
  };

  const closeStream = (side: AttachSide, stream: MacStream, tell: boolean) => {
    if (stream.closed) return;
    stream.closed = true;
    side.streams.delete(stream.id);
    if (tell) side.send(encodeFrame(Frame.close, stream.id));
    if (!tell && stream.homeEnded) stream.socket.destroySoon();
    else stream.socket.destroy();
  };

  const goMac = (side: AttachSide, id: number, client: Socket, request: Exclude<ProxyRequest, { kind: "refused" }>) => {
    const stream: MacStream = {
      id, socket: client, sendCredit: 0, queue: [], queued: 0, received: 0, consumed: 0, credited: LOCAL_WINDOW,
      clientEnded: false, endSent: false, homeEnded: false, closed: false,
    };
    side.streams.set(id, stream);
    side.send(creditFrame(id, LOCAL_WINDOW));
    if (request.kind === "connect") client.write(ESTABLISHED);
    const first = request.kind === "connect" ? request.rest : Buffer.concat([request.head, request.rest]);
    if (first.length) { stream.queue.push(first); stream.queued += first.length; }
    client.on("data", (chunk: Buffer) => {
      stream.queue.push(chunk);
      stream.queued += chunk.length;
      pump(side, stream);
    });
    client.on("end", () => { stream.clientEnded = true; pump(side, stream); });
    client.on("close", () => closeStream(side, stream, true));
    pump(side, stream);
  };

  const fromHome = (side: AttachSide, frame: EgressFrame) => {
    if (frame.type === Frame.state) { side.state = frame.payload[0] === AttachState.direct ? AttachState.direct : AttachState.ask; return; }
    if (frame.type === Frame.route) {
      const waiting = side.waiting.get(frame.id);
      if (!waiting) { if (frame.payload[0] === Route.mac) side.send(encodeFrame(Frame.close, frame.id)); return; }
      side.waiting.delete(frame.id);
      clearTimeout(waiting.timer);
      waiting.resolve(frame.payload[0] ?? Route.direct);
      return;
    }
    const stream = side.streams.get(frame.id);
    if (!stream) return;
    switch (frame.type) {
      case Frame.credit:
        stream.sendCredit += readCredit(frame.payload);
        pump(side, stream);
        return;
      case Frame.data: {
        const size = frame.payload.length;
        if (stream.received + size - stream.credited > 0) { closeStream(side, stream, true); return; }
        stream.received += size;
        stream.socket.write(frame.payload, () => { stream.consumed += size; grant(side, stream); });
        return;
      }
      case Frame.end:
        stream.homeEnded = true;
        stream.socket.end();
        return;
      case Frame.close:
        closeStream(side, stream, false);
        return;
    }
  };

  const ask = (side: AttachSide, target: Target, answered: (route: number, id: number) => void) => {
    const id = side.allocate();
    if (id === null) { answered(Route.direct, 0); return; }
    const timer = setTimeout(() => {
      if (side.waiting.delete(id)) answered(Route.direct, id);
    }, routeWaitMs);
    timer.unref();
    side.waiting.set(id, { resolve: route => answered(route, id), timer });
    side.send(openFrame(id, target.host, target.port));
  };

  const serve = (client: Socket) => {
    clients.add(client);
    client.setNoDelay(true);
    client.on("error", () => client.destroy());
    client.on("close", () => clients.delete(client));
    let head = Buffer.alloc(0);
    const reading = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      if (headEnd(head) < 0) {
        if (head.length > HEAD_LIMIT) { client.off("data", reading); turnAway(client, 431, "Request Header Fields Too Large"); }
        return;
      }
      client.off("data", reading);
      client.pause();
      const request = parseProxyRequest(head);
      if (request.kind === "refused") { turnAway(client, request.status, request.reason); return; }
      const side = attach;
      if (!side || side.state === AttachState.direct || side.streams.size + side.waiting.size >= MAX_ATTACH_STREAMS) { goDirect(client, request); return; }
      ask(side, request.target, (route, id) => {
        if (client.destroyed) { if (route === Route.mac) side.send(encodeFrame(Frame.close, id)); return; }
        if (route === Route.mac && !side.gone) goMac(side, id, client, request);
        else if (route === Route.refused) turnAway(client, 403, "Forbidden");
        else goDirect(client, request);
      });
    };
    client.on("data", reading);
  };

  const proxy = createServer({ allowHalfOpen: true }, serve);
  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(options.port ?? EGRESS_PORT, options.host ?? EGRESS_HOST, () => { proxy.off("error", reject); resolve(); });
  });
  proxy.on("error", () => {});

  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
  rmSync(socketPath, { force: true });
  const attachments: Server = createServer(socket => {
    const previous = attach;
    attach = new AttachSide(socket, fromHome, gone => { if (attach === gone) attach = null; });
    previous?.drop();
  });
  await new Promise<void>((resolve, reject) => {
    attachments.once("error", reject);
    attachments.listen(socketPath, () => { attachments.off("error", reject); resolve(); });
  });
  attachments.on("error", () => {});
  chmodSync(socketPath, 0o600);

  const address = proxy.address();
  return {
    port: typeof address === "object" && address ? address.port : 0,
    attached: () => attach !== null,
    async close() {
      attach?.drop();
      for (const client of clients) client.destroy();
      await Promise.all([
        new Promise<void>(resolve => proxy.close(() => resolve())),
        new Promise<void>(resolve => attachments.close(() => resolve())),
      ]);
      rmSync(socketPath, { force: true });
    },
  };
}

export interface AttachOptions {
  input: Readable;
  output: Writable;
  socket?: string;
  limit?: number;
  connectTo?: (path: string) => Socket;
}

export function runAttach(options: AttachOptions): Promise<number> {
  const { input, output } = options;
  const cap = new CreditCap(options.limit ?? ATTACH_CREDIT_LIMIT);
  const daemon = (options.connectTo ?? (path => connect(path)))(options.socket ?? EGRESS_SOCKET);
  const fromHome = new FrameReader();
  const fromDaemon = new FrameReader();
  return new Promise(resolve => {
    let finished = false;
    const finish = (code: number) => {
      if (finished) return;
      finished = true;
      input.off("data", homeData);
      daemon.destroy();
      resolve(code);
    };
    const toHome = (frame: Buffer) => {
      if (!output.write(frame)) {
        daemon.pause();
        output.once("drain", () => daemon.resume());
      }
    };
    const toDaemon = (frame: Buffer) => {
      if (!daemon.write(frame)) {
        input.pause();
        daemon.once("drain", () => input.resume());
      }
    };
    const release = (released: CreditRelease) => {
      for (const [id, bytes] of released) toHome(creditFrame(id, bytes));
    };
    const homeData = (chunk: Buffer) => {
      let frames: EgressFrame[];
      try { frames = fromHome.push(chunk); } catch { finish(3); return; }
      for (const frame of frames) {
        if (frame.type === Frame.ping) { toHome(encodeFrame(Frame.pong, frame.id, frame.payload)); continue; }
        toDaemon(encodeFrame(frame.type, frame.id, frame.payload));
        if (frame.type === Frame.data) release(cap.received(frame.id, frame.payload.length));
        else if (frame.type === Frame.close) release(cap.closed(frame.id));
      }
    };
    daemon.on("data", (chunk: Buffer) => {
      let frames: EgressFrame[];
      try { frames = fromDaemon.push(chunk); } catch { finish(3); return; }
      for (const frame of frames) {
        if (frame.type === Frame.credit) { release(cap.grant(frame.id, readCredit(frame.payload))); continue; }
        toHome(encodeFrame(frame.type, frame.id, frame.payload));
        if (frame.type === Frame.close) release(cap.closed(frame.id));
      }
    });
    daemon.once("connect", () => input.on("data", homeData));
    daemon.on("error", () => finish(2));
    daemon.on("close", () => finish(0));
    input.once("end", () => finish(0));
    input.once("error", () => finish(0));
  });
}

async function main(mode: string | undefined): Promise<void> {
  if (mode === "daemon") {
    let daemon: Daemon;
    try { daemon = await startDaemon(); } catch (error) {
      process.exit((error as NodeJS.ErrnoException).code === "EADDRINUSE" ? 0 : 1);
    }
    const stop = () => { void daemon.close().finally(() => process.exit(0)); };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    process.on("SIGHUP", () => {});
    return;
  }
  if (mode === "attach") {
    const code = await runAttach({ input: process.stdin, output: process.stdout });
    process.stdout.write("", () => process.exit(code));
    return;
  }
  process.stderr.write("usage: egress-local daemon | attach\n");
  process.exit(64);
}

if (import.meta.main) void main(process.argv[2]);
