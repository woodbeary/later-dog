import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type IncomingHttpHeaders } from "node:http";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AttachState, ATTACH_CREDIT_LIMIT, byteFrame, creditFrame, EGRESS_PROTOCOL, encodeFrame, Frame, FrameReader, openFrame, readCredit, readOpen,
  Route, STREAM_WINDOW, type EgressFrame,
} from "./egress-frames.ts";
import { LOCAL_WINDOW, parseProxyRequest, runAttach, startDaemon, type Daemon } from "./egress-local.ts";

let dir: string;
let socketPath: string;
const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "egress-"));
  socketPath = join(dir, "run", "egress.sock");
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  rmSync(dir, { recursive: true, force: true });
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}

async function echoServer(): Promise<number> {
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("data", (chunk: Buffer) => socket.write(Buffer.concat([Buffer.from("echo:"), chunk])));
    socket.on("end", () => socket.end());
  });
  cleanups.push(() => { for (const socket of sockets) socket.destroy(); });
  return listen(server);
}

async function daemon(routeWaitMs = 2_000): Promise<Daemon> {
  const started = await startDaemon({ port: 0, socket: socketPath, routeWaitMs });
  cleanups.push(() => started.close());
  return started;
}

class Reader {
  private buffer = Buffer.alloc(0);
  private waiters: Array<() => void> = [];
  ended = false;
  constructor(socket: Socket) {
    socket.on("data", (chunk: Buffer) => { this.buffer = Buffer.concat([this.buffer, chunk]); this.wake(); });
    socket.on("close", () => { this.ended = true; this.wake(); });
  }
  private wake() { for (const waiter of this.waiters.splice(0)) waiter(); }
  async until(predicate: (text: string) => boolean): Promise<string> {
    while (!predicate(this.buffer.toString("latin1"))) {
      if (this.ended) throw new Error(`closed with ${JSON.stringify(this.buffer.toString("latin1"))}`);
      await new Promise<void>(resolve => this.waiters.push(resolve));
    }
    return this.buffer.toString("latin1");
  }
  async closed(): Promise<string> {
    while (!this.ended) await new Promise<void>(resolve => this.waiters.push(resolve));
    return this.buffer.toString("latin1");
  }
}

async function client(port: number): Promise<{ socket: Socket; reader: Reader }> {
  const socket = connect({ host: "127.0.0.1", port });
  await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  cleanups.push(() => { socket.destroy(); });
  return { socket, reader: new Reader(socket) };
}

class FakeAttach {
  readonly frames: EgressFrame[] = [];
  private readonly reader = new FrameReader();
  private waiters: Array<() => void> = [];
  readonly socket: Socket;
  constructor(path: string, private readonly onFrame: (attach: FakeAttach, frame: EgressFrame) => void = () => {}) {
    this.socket = connect(path);
    this.socket.on("data", (chunk: Buffer) => {
      for (const frame of this.reader.push(chunk)) {
        this.frames.push(frame);
        this.onFrame(this, frame);
      }
      for (const waiter of this.waiters.splice(0)) waiter();
    });
    cleanups.push(() => { this.socket.destroy(); });
  }
  send(frame: Buffer) { this.socket.write(frame); }
  async next(type: number, from = 0): Promise<EgressFrame> {
    for (;;) {
      const found = this.frames.slice(from).find(frame => frame.type === type);
      if (found) return found;
      await new Promise<void>(resolve => this.waiters.push(resolve));
    }
  }
}

function relayToServer(port: number) {
  const upstreams = new Map<number, { socket: Socket; credit: number; queue: Buffer[] }>();
  return (attach: FakeAttach, frame: EgressFrame) => {
    if (frame.type === Frame.open) {
      const upstream = connect({ host: "127.0.0.1", port });
      const entry = { socket: upstream, credit: 0, queue: [] as Buffer[] };
      upstreams.set(frame.id, entry);
      upstream.on("data", (chunk: Buffer) => { entry.queue.push(chunk); flush(attach, frame.id); });
      upstream.on("end", () => attach.send(encodeFrame(Frame.end, frame.id)));
      upstream.once("connect", () => {
        attach.send(byteFrame(Frame.route, frame.id, Route.mac));
        attach.send(creditFrame(frame.id, 64 * 1024));
      });
      cleanups.push(() => { upstream.destroy(); });
      return;
    }
    const entry = upstreams.get(frame.id);
    if (!entry) return;
    if (frame.type === Frame.credit) { entry.credit += readCredit(frame.payload); flush(attach, frame.id); }
    else if (frame.type === Frame.data) { entry.socket.write(frame.payload); attach.send(creditFrame(frame.id, frame.payload.length)); }
    else if (frame.type === Frame.end) entry.socket.end();
    else if (frame.type === Frame.close) entry.socket.destroy();
  };
  function flush(attach: FakeAttach, id: number) {
    const entry = upstreams.get(id)!;
    while (entry.queue.length && entry.credit > 0) {
      const head = entry.queue[0];
      const size = Math.min(head.length, entry.credit);
      attach.send(encodeFrame(Frame.data, id, head.subarray(0, size)));
      entry.credit -= size;
      if (size === head.length) entry.queue.shift();
      else entry.queue[0] = head.subarray(size);
    }
  }
}

describe("reading what a client asks the proxy", () => {
  it("takes a CONNECT authority, IPv6 included", () => {
    expect(parseProxyRequest(Buffer.from("CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\nhello"))).toEqual({
      kind: "connect", target: { host: "example.test", port: 443 }, rest: Buffer.from("hello"),
    });
    expect(parseProxyRequest(Buffer.from("CONNECT [2001:db8::1]:8443 HTTP/1.1\r\n\r\n"))).toMatchObject({ kind: "connect", target: { host: "2001:db8::1", port: 8443 } });
    expect(parseProxyRequest(Buffer.from("CONNECT example.test HTTP/1.1\r\n\r\n"))).toMatchObject({ kind: "refused", status: 400 });
  });

  it("rewrites an absolute-form request to origin-form with Connection: close", () => {
    const parsed = parseProxyRequest(Buffer.from("GET http://example.test:8080/a/b?c=1 HTTP/1.1\r\nHost: example.test:8080\r\nProxy-Connection: keep-alive\r\nConnection: keep-alive\r\nAccept: */*\r\n\r\nbody"));
    expect(parsed).toMatchObject({ kind: "http", target: { host: "example.test", port: 8080 } });
    if (parsed.kind !== "http") throw new Error("not http");
    expect(parsed.head.toString()).toBe("GET /a/b?c=1 HTTP/1.1\r\nHost: example.test:8080\r\nAccept: */*\r\nConnection: close\r\n\r\n");
    expect(parsed.rest.toString()).toBe("body");
  });

  it("adds a Host header when the client left it out and defaults to port 80", () => {
    const parsed = parseProxyRequest(Buffer.from("GET http://example.test/ HTTP/1.0\r\n\r\n"));
    if (parsed.kind !== "http") throw new Error("not http");
    expect(parsed.target).toEqual({ host: "example.test", port: 80 });
    expect(parsed.head.toString()).toBe("GET / HTTP/1.0\r\nHost: example.test\r\nConnection: close\r\n\r\n");
  });

  it("refuses origin-form and https absolute-form requests", () => {
    expect(parseProxyRequest(Buffer.from("GET / HTTP/1.1\r\nHost: x\r\n\r\n"))).toMatchObject({ kind: "refused", status: 400 });
    expect(parseProxyRequest(Buffer.from("GET https://example.test/ HTTP/1.1\r\n\r\n"))).toMatchObject({ kind: "refused", status: 400 });
  });
});

describe("the egress daemon", () => {
  it("tunnels CONNECT straight to the destination when no attach is present", async () => {
    const target = await echoServer();
    const proxy = await daemon();
    const { socket, reader } = await client(proxy.port);
    socket.write(`CONNECT 127.0.0.1:${target} HTTP/1.1\r\nHost: 127.0.0.1:${target}\r\n\r\n`);
    expect(await reader.until(text => text.includes("\r\n\r\n"))).toMatch(/^HTTP\/1\.1 200 /);
    socket.write("hi");
    expect(await reader.until(text => text.includes("echo:hi"))).toContain("echo:hi");
    expect(proxy.attached()).toBe(false);
  });

  it("forwards absolute-form HTTP in origin-form with Connection: close", async () => {
    const seen: Array<{ url?: string; headers: IncomingHttpHeaders }> = [];
    const web = createHttpServer((req, res) => { seen.push({ url: req.url, headers: req.headers }); res.end("page"); });
    const port = await listen(web as unknown as Server);
    const proxy = await daemon();
    const { socket, reader } = await client(proxy.port);
    socket.write(`GET http://127.0.0.1:${port}/where?q=1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nProxy-Connection: keep-alive\r\n\r\n`);
    const reply = await reader.closed();
    expect(reply).toMatch(/^HTTP\/1\.1 200 /);
    expect(reply.endsWith("page")).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe("/where?q=1");
    expect(seen[0].headers.connection).toBe("close");
    expect(seen[0].headers["proxy-connection"]).toBeUndefined();
  });

  it("asks the attach and carries a CONNECT through it to a local server when the answer is mac", async () => {
    const target = await echoServer();
    const proxy = await daemon();
    const attach = new FakeAttach(socketPath, relayToServer(target));
    const hello = await attach.next(Frame.hello);
    expect(hello.payload[0]).toBe(EGRESS_PROTOCOL);
    await expect.poll(() => proxy.attached()).toBe(true);
    const { socket, reader } = await client(proxy.port);
    socket.write("CONNECT shop.example.test:443 HTTP/1.1\r\n\r\n");
    const open = await attach.next(Frame.open);
    expect(readOpen(open.payload)).toEqual({ host: "shop.example.test", port: 443 });
    expect(await reader.until(text => text.includes("\r\n\r\n"))).toMatch(/^HTTP\/1\.1 200 /);
    const window = await attach.next(Frame.credit);
    expect(readCredit(window.payload)).toBe(LOCAL_WINDOW);
    socket.write("through the mac");
    expect(await reader.until(text => text.includes("echo:through the mac"))).toContain("echo:through the mac");
    socket.end();
    await attach.next(Frame.end);
    await reader.closed();
    await attach.next(Frame.close);
  });

  it("carries absolute-form HTTP through the attach in origin-form with Connection: close", async () => {
    const seen: Array<{ url?: string; headers: IncomingHttpHeaders }> = [];
    const web = createHttpServer((req, res) => { seen.push({ url: req.url, headers: req.headers }); res.end("via the mac"); });
    const port = await listen(web as unknown as Server);
    const proxy = await daemon();
    const attach = new FakeAttach(socketPath, relayToServer(port));
    await attach.next(Frame.hello);
    await expect.poll(() => proxy.attached()).toBe(true);
    const { socket, reader } = await client(proxy.port);
    socket.write("GET http://shop.example.test/cart?item=2 HTTP/1.1\r\nHost: shop.example.test\r\nProxy-Connection: keep-alive\r\n\r\n");
    const open = await attach.next(Frame.open);
    expect(readOpen(open.payload)).toEqual({ host: "shop.example.test", port: 80 });
    const reply = await reader.closed();
    expect(reply).toMatch(/^HTTP\/1\.1 200 /);
    expect(reply.endsWith("via the mac")).toBe(true);
    expect(seen).toEqual([expect.objectContaining({ url: "/cart?item=2" })]);
    expect(seen[0].headers).toMatchObject({ host: "shop.example.test", connection: "close" });
    expect(seen[0].headers["proxy-connection"]).toBeUndefined();
  });

  it("dials direct when the attach answers direct", async () => {
    const target = await echoServer();
    const proxy = await daemon();
    const attach = new FakeAttach(socketPath, (side, frame) => {
      if (frame.type === Frame.open) side.send(byteFrame(Frame.route, frame.id, Route.direct));
    });
    await attach.next(Frame.hello);
    await expect.poll(() => proxy.attached()).toBe(true);
    const { socket, reader } = await client(proxy.port);
    socket.write(`CONNECT 127.0.0.1:${target} HTTP/1.1\r\n\r\n`);
    await attach.next(Frame.open);
    expect(await reader.until(text => text.includes("\r\n\r\n"))).toMatch(/^HTTP\/1\.1 200 /);
    socket.write("direct");
    expect(await reader.until(text => text.includes("echo:direct"))).toContain("echo:direct");
    expect(attach.frames.filter(frame => frame.type === Frame.data)).toHaveLength(0);
  });

  it("does not ask at all once the home says the Mac is out of reach", async () => {
    const target = await echoServer();
    const proxy = await daemon();
    const attach = new FakeAttach(socketPath);
    await attach.next(Frame.hello);
    attach.send(byteFrame(Frame.state, 0, AttachState.direct));
    await expect.poll(() => proxy.attached()).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 20));
    const { socket, reader } = await client(proxy.port);
    socket.write(`CONNECT 127.0.0.1:${target} HTTP/1.1\r\n\r\n`);
    await reader.until(text => text.includes("\r\n\r\n"));
    socket.write("quiet");
    await reader.until(text => text.includes("echo:quiet"));
    expect(attach.frames.some(frame => frame.type === Frame.open)).toBe(false);
  });

  it("goes direct when the home does not answer in time", async () => {
    const target = await echoServer();
    const proxy = await daemon(50);
    const attach = new FakeAttach(socketPath);
    await attach.next(Frame.hello);
    await expect.poll(() => proxy.attached()).toBe(true);
    const { socket, reader } = await client(proxy.port);
    socket.write(`CONNECT 127.0.0.1:${target} HTTP/1.1\r\n\r\n`);
    await attach.next(Frame.open);
    await reader.until(text => text.includes("\r\n\r\n"));
    socket.write("late");
    expect(await reader.until(text => text.includes("echo:late"))).toContain("echo:late");
  });

  it("closes a stream whose home sends more than it was granted", async () => {
    const proxy = await daemon();
    const attach = new FakeAttach(socketPath, (side, frame) => {
      if (frame.type === Frame.open) side.send(byteFrame(Frame.route, frame.id, Route.mac));
    });
    await attach.next(Frame.hello);
    await expect.poll(() => proxy.attached()).toBe(true);
    const { socket, reader } = await client(proxy.port);
    socket.write("CONNECT flood.example.test:443 HTTP/1.1\r\n\r\n");
    const open = await attach.next(Frame.open);
    await reader.until(text => text.includes("\r\n\r\n"));
    const marker = attach.frames.length;
    attach.send(encodeFrame(Frame.data, open.id, Buffer.alloc(LOCAL_WINDOW + 1, 1)));
    const closed = await attach.next(Frame.close, marker);
    expect(closed.id).toBe(open.id);
    await reader.closed();
  });

  it("drops the previous attach when a new one connects", async () => {
    const proxy = await daemon();
    const first = new FakeAttach(socketPath);
    await first.next(Frame.hello);
    const gone = new Promise<void>(resolve => first.socket.once("close", () => resolve()));
    const second = new FakeAttach(socketPath);
    await second.next(Frame.hello);
    await gone;
    expect(proxy.attached()).toBe(true);
  });
});

describe("the script as a computer runs it", () => {
  it("starts under plain node and names its two modes", () => {
    const ran = spawnSync(process.execPath, [join(import.meta.dirname, "egress-local.ts")], { encoding: "utf8" });
    expect(ran.stderr).toBe("usage: egress-local daemon | attach\n");
    expect(ran.status).toBe(64);
  });
});

describe("the attach bridge", () => {
  async function fakeDaemon() {
    const frames: EgressFrame[] = [];
    const reader = new FrameReader();
    let peer: Socket | undefined;
    const waiters: Array<() => void> = [];
    const server = createServer(socket => {
      peer = socket;
      socket.on("data", (chunk: Buffer) => { frames.push(...reader.push(chunk)); for (const waiter of waiters.splice(0)) waiter(); });
      for (const waiter of waiters.splice(0)) waiter();
    });
    await new Promise<void>(resolve => server.listen(join(dir, "fake.sock"), resolve));
    cleanups.push(() => new Promise<void>(resolve => { peer?.destroy(); server.close(() => resolve()); }));
    return {
      path: join(dir, "fake.sock"),
      frames,
      async peer(): Promise<Socket> { while (!peer) await new Promise<void>(resolve => waiters.push(resolve)); return peer; },
      async until(predicate: () => boolean) { while (!predicate()) await new Promise<void>(resolve => waiters.push(resolve)); },
    };
  }

  function homeSide(output: PassThrough) {
    const reader = new FrameReader();
    const frames: EgressFrame[] = [];
    const waiters: Array<() => void> = [];
    output.on("data", chunk => { frames.push(...reader.push(chunk)); for (const waiter of waiters.splice(0)) waiter(); });
    return {
      frames,
      credit: (id?: number) => frames.filter(frame => frame.type === Frame.credit && (id === undefined || frame.id === id)).reduce((sum, frame) => sum + readCredit(frame.payload), 0),
      async until(predicate: () => boolean) { while (!predicate()) await new Promise<void>(resolve => waiters.push(resolve)); },
    };
  }

  it("keeps the credit it grants the home at 2 MiB or less and releases more as data arrives", async () => {
    const daemonSide = await fakeDaemon();
    const input = new PassThrough();
    const output = new PassThrough();
    const home = homeSide(output);
    const done = runAttach({ input, output, socket: daemonSide.path });
    const peer = await daemonSide.peer();
    const streams = 80;
    for (let id = 1; id <= streams; id++) peer.write(creditFrame(id, 64 * 1024));
    await home.until(() => home.credit() >= ATTACH_CREDIT_LIMIT);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(home.credit()).toBe(ATTACH_CREDIT_LIMIT);
    const first = home.credit(1);
    expect(first).toBe(64 * 1024);
    input.write(encodeFrame(Frame.data, 1, Buffer.alloc(32 * 1024, 7)));
    await home.until(() => home.credit() === ATTACH_CREDIT_LIMIT + 32 * 1024);
    await daemonSide.until(() => daemonSide.frames.some(frame => frame.type === Frame.data && frame.id === 1));
    input.write(encodeFrame(Frame.close, 2));
    await home.until(() => home.credit() === ATTACH_CREDIT_LIMIT + 32 * 1024 + 64 * 1024);
    input.end();
    expect(await done).toBe(0);
  });

  it("answers pings itself and forwards everything else both ways", async () => {
    const daemonSide = await fakeDaemon();
    const input = new PassThrough();
    const output = new PassThrough();
    const home = homeSide(output);
    const done = runAttach({ input, output, socket: daemonSide.path });
    const peer = await daemonSide.peer();
    input.write(encodeFrame(Frame.ping, 9, Buffer.from("n")));
    await home.until(() => home.frames.some(frame => frame.type === Frame.pong));
    expect(home.frames.find(frame => frame.type === Frame.pong)).toMatchObject({ id: 9, payload: Buffer.from("n") });
    peer.write(openFrame(4, "example.test", 443));
    await home.until(() => home.frames.some(frame => frame.type === Frame.open));
    input.write(byteFrame(Frame.route, 4, Route.mac));
    await daemonSide.until(() => daemonSide.frames.some(frame => frame.type === Frame.route));
    expect(daemonSide.frames.some(frame => frame.type === Frame.ping)).toBe(false);
    input.end();
    expect(await done).toBe(0);
  });

  it("exits with a failure code when the daemon is not there", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    expect(await runAttach({ input, output, socket: join(dir, "missing.sock") })).toBe(2);
  });

  it("uses a per-stream window that fits every allowed stream under the cap", () => {
    expect(LOCAL_WINDOW).toBe(STREAM_WINDOW);
    expect(LOCAL_WINDOW * 64).toBeLessThanOrEqual(ATTACH_CREDIT_LIMIT);
  });
});
