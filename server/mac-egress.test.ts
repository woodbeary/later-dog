import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeFrame, creditFrame, decodeFrame, encodeFrame, FRAME, MAX_PAYLOAD, MAX_STREAMS, readOpen, STREAM_WINDOW } from "../electron/mac-egress-frames.mjs";
import { createMacEgress } from "../electron/mac-egress.mjs";
import { json, readBody } from "./harness/http.ts";
import { MacEgress } from "./mac-egress.ts";
import { resolveRequestAuth } from "./request-auth.ts";
import { createMacEgressTunnel } from "./routes/mac-egress.ts";
import { dispatchRoutes } from "./routes/table.ts";
import { attachUpgrades } from "./routes/upgrades.ts";
import { SessionRegistry } from "./sessions.ts";
import { SharedComputers } from "./shared-computers.ts";

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const until = async (check: () => boolean, what: string, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (check()) return; await delay(5); }
  throw new Error(`timed out waiting for ${what}`);
};
const readAll = async (stream: Duplex) => { const chunks: Buffer[] = []; for await (const chunk of stream) chunks.push(chunk as Buffer); return Buffer.concat(chunks); };
const literalOnly = async (host: string) => {
  const family = net.isIP(host);
  if (!family) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  return [{ address: host, family }];
};
const quiet = <T extends Duplex | null>(stream: T): T => { stream?.on("error", () => {}); return stream; };
const listen = async (server: Server | net.Server) => { await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); return (server.address() as AddressInfo).port; };

describe("bytes through the Mac, end to end in one process", () => {
  let dir: string;
  let sessions: SessionRegistry;
  let app: Server;
  let appPort: number;
  let macEgress: MacEgress;
  let tunnel: ReturnType<typeof createMacEgressTunnel>;
  let grants: Map<string, { session: string; secret: string; name: string }>;
  const closers: Array<() => unknown> = [];

  const lend = (name: string) => {
    const session = sessions.issue({ label: name, scopes: ["admin", "client"] });
    const grant = { id: randomUUID(), secret: randomBytes(32).toString("hex") };
    grants.set(grant.id, { session: session.session.id, secret: grant.secret, name });
    return { ...grant, session };
  };

  const mac = (lent: ReturnType<typeof lend>, ports: number[], options: Parameters<typeof createMacEgress>[0] = {}) => {
    const client = createMacEgress({
      cookie: async () => `test_session=${lent.session.token}`, vetAddress: (address) => address === "127.0.0.1", ports, lookup: literalOnly, ...options,
    });
    client.start({ origin: `http://127.0.0.1:${appPort}`, grantId: lent.id, secret: lent.secret });
    closers.push(() => client.stop());
    return client;
  };

  const tcp = async (onSocket: (socket: net.Socket) => void) => {
    const server = net.createServer(onSocket);
    const port = await listen(server);
    closers.push(() => new Promise((resolve) => { server.close(resolve); for (const socket of sockets) socket.destroy(); }));
    const sockets = new Set<net.Socket>();
    server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
    return port;
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "laterdog-mac-egress-"));
    sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
    grants = new Map();
    macEgress = new MacEgress();
    sessions.onSessionRevoked(() => macEgress.recheck());
    tunnel = createMacEgressTunnel({
      cloudHome: true,
      live: (id) => sessions.isLive(id),
      lender: (id, session, secret) => {
        const grant = grants.get(id);
        return grant && grant.session === session && grant.secret === secret ? { id, name: grant.name } : null;
      },
      accept: (ws, lent, allowed) => macEgress.accept(ws, lent, allowed),
    });
    const handle = async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url!, "http://localhost");
      const gate = resolveRequestAuth(req, { sessions, cookieName: "test_session", url, streamPath: "/api/events", loopbackTrust: "service" });
      if (!gate.auth) return json(res, gate.status, { error: gate.error });
      if (!await dispatchRoutes([tunnel.route], { req, res, url, path: url.pathname, method: req.method!, auth: gate.auth, json, readBody })) json(res, 404, { error: "not found" });
    };
    app = createServer((req, res) => void handle(req, res));
    attachUpgrades(app, handle, [tunnel.upgrades]);
    appPort = await listen(app);
  });

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    macEgress.close();
    tunnel.close();
    await new Promise<void>((resolve) => { app.close(() => resolve()); app.closeAllConnections(); });
    rmSync(dir, { recursive: true, force: true });
  });

  it("carries a megabyte each way to a local server and closes cleanly", async () => {
    const echo = await tcp((socket) => socket.pipe(socket));
    const lent = lend("Jo's MacBook Air");
    const changes: boolean[] = [];
    macEgress.onChange(() => changes.push(macEgress.connected()));
    mac(lent, [echo]);
    await until(() => macEgress.connected(), "the Mac's tunnel");
    expect(macEgress.current()).toEqual({ id: lent.id, name: "Jo's MacBook Air" });
    expect(changes).toEqual([true]);
    const stream = quiet((await macEgress.open("127.0.0.1", echo))!);
    expect(stream).not.toBeNull();
    const body = randomBytes(1024 * 1024 + 3);
    const back = readAll(stream);
    stream.end(body);
    expect(sha(await back)).toBe(sha(body));
    await until(() => stream.destroyed, "the stream to close");
  });

  it("holds a slow reader at the home to one window, then delivers every byte", async () => {
    const body = randomBytes(4 * 1024 * 1024);
    const source = await tcp((socket) => socket.end(body));
    const client = mac(lend("Jo's MacBook Air"), [source]);
    await until(() => macEgress.connected(), "the Mac's tunnel");
    const stream = quiet((await macEgress.open("127.0.0.1", source))!);
    await until(() => stream.readableLength >= STREAM_WINDOW - MAX_PAYLOAD, "a window to arrive");
    await delay(200);
    expect(stream.readableLength).toBeLessThanOrEqual(STREAM_WINDOW + stream.readableHighWaterMark);
    expect(client.streams()).toBe(1);
    stream.end();
    expect(sha(await readAll(stream))).toBe(sha(body));
  });

  it("stops writing toward a destination that does not read, without buffering at the home", async () => {
    let paused: net.Socket | undefined;
    const sink = await tcp((socket) => { paused = socket; socket.pause(); });
    mac(lend("Jo's MacBook Air"), [sink]);
    await until(() => macEgress.connected(), "the Mac's tunnel");
    const stream = quiet((await macEgress.open("127.0.0.1", sink))!);
    const chunk = Buffer.alloc(MAX_PAYLOAD, 7);
    let written = 0;
    for (;;) {
      do written += chunk.length; while (stream.write(chunk));
      const drained = await Promise.race([once(stream, "drain").then(() => true), delay(300).then(() => false)]);
      if (!drained) break;
    }
    const held = stream.writableLength;
    expect(held).toBeGreaterThan(0);
    expect(held).toBeLessThanOrEqual(stream.writableHighWaterMark + chunk.length);
    await delay(200);
    expect(stream.writableLength).toBe(held);
    let arrived = 0;
    paused!.on("data", (data: Buffer) => { arrived += data.length; });
    paused!.resume();
    stream.end();
    await until(() => arrived === written, "every byte once the destination reads", 15_000);
  });

  it("gives a refused destination a closed stream, and an unreachable one nothing so the caller goes direct", async () => {
    const quiet = await tcp(() => {});
    const closedPort = await (async () => { const probe = net.createServer(); const port = await listen(probe); await new Promise((resolve) => probe.close(resolve)); return port; })();
    mac(lend("Jo's MacBook Air"), [quiet, closedPort, 443]);
    await until(() => macEgress.connected(), "the Mac's tunnel");
    const refused = (await macEgress.open("127.0.0.2", quiet))!;
    expect(refused).not.toBeNull();
    expect(await readAll(refused)).toEqual(Buffer.alloc(0));
    const unlistedPort = (await macEgress.open("127.0.0.1", 80))!;
    expect(unlistedPort).not.toBeNull();
    expect(await readAll(unlistedPort)).toEqual(Buffer.alloc(0));
    expect(await macEgress.open("does-not-resolve.invalid", 443)).toBeNull();
    expect(await macEgress.open("127.0.0.1", closedPort)).toBeNull();
    expect(await macEgress.open("bad host name", 443)).toBeNull();
    expect(await macEgress.open("127.0.0.1", 70_000)).toBeNull();
  });

  it("says which Mac holds the tunnel, and a Mac that leaves takes its streams with it", async () => {
    const echo = await tcp((socket) => socket.pipe(socket));
    const lent = lend("Jo's MacBook Air");
    const client = mac(lent, [echo]);
    await until(() => macEgress.connected(), "the Mac's tunnel");
    expect(macEgress.holder(lent.id)).toBe("this");
    expect(macEgress.holder(randomUUID())).toBe("other");
    const stream = (await macEgress.open("127.0.0.1", echo))!;
    const failed = once(stream, "error");
    client.stop();
    expect(String((await failed)[0])).toContain("went away");
    await until(() => !macEgress.connected(), "the tunnel to drop");
    expect(macEgress.current()).toBeNull();
    expect(macEgress.holder(lent.id)).toBe("none");
    expect(await macEgress.open("127.0.0.1", echo)).toBeNull();
  });

  it("lets the newest Mac win, and the replaced Mac does not take it back", async () => {
    const echo = await tcp((socket) => socket.pipe(socket));
    const first = lend("Jo's MacBook Air");
    const second = lend("Studio");
    const timers: number[] = [];
    const firstMac = mac(first, [echo], { clock: { setTimeout: (_work, ms) => { timers.push(ms); return ms; }, clearTimeout: () => {} } });
    await until(() => macEgress.current()?.id === first.id, "the first Mac");
    const secondMac = mac(second, [echo]);
    await until(() => macEgress.current()?.id === second.id, "the second Mac");
    await until(() => !firstMac.connected(), "the first Mac to hear it was replaced");
    expect(timers).toEqual([]);
    expect(secondMac.connected()).toBe(true);
    const stream = quiet((await macEgress.open("127.0.0.1", echo))!);
    const back = readAll(stream);
    stream.end(Buffer.from("through the second Mac"));
    expect((await back).toString()).toBe("through the second Mac");
  });

  it("closes the tunnel when the Mac's session is revoked or its lending ends", async () => {
    const lent = lend("Jo's MacBook Air");
    mac(lent, [443]);
    await until(() => macEgress.connected(), "the Mac's tunnel");
    sessions.revoke(lent.session.session.id);
    await until(() => !macEgress.connected(), "the tunnel to close");
    const again = lend("Jo's MacBook Air");
    mac(again, [443]);
    await until(() => macEgress.current()?.id === again.id, "the next tunnel");
    grants.delete(again.id);
    expect(await macEgress.open("example.com", 443)).toBeNull();
    expect(macEgress.connected()).toBe(false);
  });
});

class FakeWs extends EventEmitter {
  readyState = 1;
  sent: Buffer[] = [];
  closedWith: number | undefined;
  send(frame: Buffer) { this.sent.push(Buffer.from(frame)); }
  close(code?: number) { if (this.readyState === 3) return; this.closedWith = code; this.readyState = 3; this.emit("close"); }
  terminate() { this.close(1006); }
  ping() {}
  frames() { return this.sent.map((bytes) => decodeFrame(bytes)!); }
  from(frame: Buffer) { this.emit("message", frame, true); }
}

describe("the home side of the tunnel", () => {
  const MAC = { id: "11111111-1111-4111-8111-111111111111", name: "Jo's MacBook Air" };
  const accept = (egress: MacEgress, allowed?: () => boolean) => {
    const ws = new FakeWs();
    egress.accept(ws as unknown as WebSocket, MAC, allowed);
    return ws;
  };
  const openStream = async (egress: MacEgress, ws: FakeWs) => {
    const opening = egress.open("example.com", 443);
    const open = ws.frames().filter((frame) => frame.type === FRAME.OPEN).at(-1)!;
    expect(readOpen(open.payload)).toEqual({ host: "example.com", port: 443 });
    ws.from(encodeFrame(FRAME.OPENED, open.stream));
    return { stream: quiet((await opening)!), id: open.stream };
  };

  it("never sends past the Mac's credit and resumes when credit comes back", async () => {
    const egress = new MacEgress();
    const ws = accept(egress);
    const { stream, id } = await openStream(egress, ws);
    const body = randomBytes(STREAM_WINDOW * 2);
    stream.write(body);
    const sent = () => ws.frames().filter((frame) => frame.type === FRAME.DATA).reduce((sum, frame) => sum + frame.payload.length, 0);
    await delay(20);
    expect(sent()).toBe(STREAM_WINDOW);
    expect(ws.frames().every((frame) => frame.type !== FRAME.DATA || frame.payload.length <= MAX_PAYLOAD)).toBe(true);
    ws.from(creditFrame(id, 1000));
    await delay(5);
    expect(sent()).toBe(STREAM_WINDOW + 1000);
    ws.from(creditFrame(id, STREAM_WINDOW - 1000));
    await delay(5);
    expect(sent()).toBe(STREAM_WINDOW * 2);
    const data = Buffer.concat(ws.frames().filter((frame) => frame.type === FRAME.DATA).map((frame) => frame.payload));
    expect(sha(data)).toBe(sha(body));
    egress.close();
  });

  it("closes the link on anything that breaks the protocol", async () => {
    const tooMuchCredit = new MacEgress();
    const first = accept(tooMuchCredit);
    const { id } = await openStream(tooMuchCredit, first);
    first.from(creditFrame(id, 1));
    expect(first.closedWith).toBe(1002);
    expect(tooMuchCredit.connected()).toBe(false);

    const overrun = new MacEgress();
    const second = accept(overrun);
    const opened = await openStream(overrun, second);
    const lost = new Promise<unknown>((resolve) => opened.stream.once("error", resolve));
    for (let sent = 0; sent < STREAM_WINDOW; sent += MAX_PAYLOAD) second.from(encodeFrame(FRAME.DATA, opened.id, Buffer.alloc(MAX_PAYLOAD)));
    expect(second.closedWith).toBeUndefined();
    second.from(encodeFrame(FRAME.DATA, opened.id, Buffer.from("x")));
    expect(second.closedWith).toBe(1002);
    expect(String(await lost)).toContain("went away");

    for (const bad of [Buffer.from("short"), encodeFrame(FRAME.OPEN, 1, Buffer.from(JSON.stringify({ host: "example.com", port: 443 })))]) {
      const egress = new MacEgress();
      const ws = accept(egress);
      ws.from(bad);
      expect(ws.closedWith).toBe(1002);
    }
    const text = new MacEgress();
    const ws = accept(text);
    ws.emit("message", Buffer.from(encodeFrame(FRAME.END, 1)), false);
    expect(ws.closedWith).toBe(1002);
  });

  it("hands over a stream the Mac opened and lost in the same message batch without an error nobody hears", async () => {
    const egress = new MacEgress();
    const ws = accept(egress);
    const opening = egress.open("example.com", 443);
    const open = ws.frames().find((frame) => frame.type === FRAME.OPEN)!;
    await new Promise<void>((resolve) => setImmediate(() => {
      ws.from(encodeFrame(FRAME.OPENED, open.stream));
      ws.from(closeFrame(open.stream, "ECONNRESET"));
      resolve();
    }));
    const stream = (await opening)!;
    expect(stream).not.toBeNull();
    await until(() => stream.destroyed, "the lost stream to close");
    expect(egress.connected()).toBe(true);
    egress.close();
  });

  it("answers a late OPENED with a close, gives up on an open the Mac never answers, and holds at most 64 streams", async () => {
    const egress = new MacEgress({ openMs: 20 });
    const ws = accept(egress);
    expect(await egress.open("example.com", 443)).toBeNull();
    const late = ws.frames().find((frame) => frame.type === FRAME.OPEN)!;
    expect(ws.frames().some((frame) => frame.type === FRAME.CLOSE && frame.stream === late.stream)).toBe(true);
    ws.from(encodeFrame(FRAME.OPENED, late.stream));
    expect(ws.closedWith).toBeUndefined();
    const openings = Array.from({ length: MAX_STREAMS }, () => egress.open("example.com", 443));
    expect(await egress.open("example.com", 443)).toBeNull();
    ws.from(closeFrame(ws.frames().filter((frame) => frame.type === FRAME.OPEN).at(-1)!.stream, "busy"));
    expect((await Promise.all(openings)).filter((stream) => stream === null)).toHaveLength(MAX_STREAMS);
    egress.close();
  });

  it("refuses to open once the Mac may no longer carry traffic, and tells listeners", async () => {
    let allowed = true;
    const egress = new MacEgress();
    let told = 0;
    const stop = egress.onChange(() => told++);
    const ws = accept(egress, () => allowed);
    expect(told).toBe(1);
    allowed = false;
    expect(await egress.open("example.com", 443)).toBeNull();
    expect(ws.closedWith).toBe(1008);
    expect(egress.connected()).toBe(false);
    expect(told).toBe(2);
    stop();
    accept(egress);
    expect(told).toBe(2);
    egress.close();
  });

  it("drops the tunnel of a Mac that stopped asking for work even while something on the way still answers its pings, so connections go direct", async () => {
    vi.useFakeTimers();
    try {
      const broker = new SharedComputers(() => true);
      const secret = "c".repeat(64);
      const owner = { session: "mac-session", person: "cloud-home" };
      broker.register({ ...MAC, environmentId: randomUUID(), folders: [{ id: randomUUID(), name: "Home", write: true }], terminal: true, computer: true, home: true }, owner, secret);
      const egress = new MacEgress({ pingMs: 30_000 });
      const ws = accept(egress, () => broker.lender(MAC.id, owner.session, secret, owner.person)?.id === MAC.id);
      ws.ping = () => { queueMicrotask(() => ws.emit("pong")); };
      await vi.advanceTimersByTimeAsync(30_000);
      expect(egress.holder(MAC.id)).toBe("this");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(ws.closedWith).toBe(1008);
      expect(egress.holder(MAC.id)).toBe("none");
      expect(await egress.open("example.com", 443)).toBeNull();
      egress.close();
      broker.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
