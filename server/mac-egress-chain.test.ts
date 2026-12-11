import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type WebSocket from "ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMacEgress } from "../electron/mac-egress.mjs";
import { json, readBody } from "./harness/http.ts";
import { ComputerEgress, type EgressMachine, type MacMode } from "./laterdog/computer-egress.ts";
import { runAttach, startDaemon, type Daemon } from "./laterdog/egress-local.ts";
import { MacEgress } from "./mac-egress.ts";
import { resolveRequestAuth } from "./request-auth.ts";
import { createMacEgressTunnel } from "./routes/mac-egress.ts";
import { dispatchRoutes } from "./routes/table.ts";
import { attachUpgrades } from "./routes/upgrades.ts";
import { SessionRegistry } from "./sessions.ts";

const until = async (check: () => boolean, what: string, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (check()) return; await delay(5); }
  throw new Error(`timed out waiting for ${what}`);
};
const listen = async (server: Server | net.Server) => { await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); return (server.address() as AddressInfo).port; };

class ProcessStream extends EventEmitter {
  readyState = 1;
  private input: PassThrough | null = null;
  private readonly daemonSocket: string;
  constructor(daemonSocket: string) { super(); this.daemonSocket = daemonSocket; }
  send(text: string) {
    const frame = JSON.parse(text) as { channel: string; data?: string };
    if (frame.channel === "start") {
      const input = new PassThrough();
      const output = new PassThrough();
      this.input = input;
      output.on("data", (chunk: Buffer) => this.emit("message", Buffer.from(JSON.stringify({ channel: "stdout", data: chunk.toString("base64") }))));
      void runAttach({ input, output, socket: this.daemonSocket }).then((code) => {
        this.emit("message", Buffer.from(JSON.stringify({ channel: "exit", code })));
        this.close();
      });
    } else if (frame.channel === "stdin" && frame.data) this.input?.write(Buffer.from(frame.data, "base64"));
    else if (frame.channel === "stop") this.input?.end();
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.input?.end();
    this.emit("close");
  }
}

describe("a dog's connection from its computer through the home and the Mac", () => {
  let dir: string;
  let sessions: SessionRegistry;
  let app: Server;
  let appPort: number;
  let macEgress: MacEgress;
  let tunnel: ReturnType<typeof createMacEgressTunnel>;
  let grants: Map<string, { session: string; secret: string; name: string }>;
  let daemon: Daemon;
  let relay: ComputerEgress;
  let macDestination: number;
  let directDestination: number;
  let macMode: MacMode;
  const directDials: string[] = [];
  const closers: Array<() => unknown> = [];

  const destination = async (label: string) => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {});
      socket.on("data", (chunk: Buffer) => socket.write(`${label}:${chunk.toString("latin1")}`));
      socket.on("end", () => socket.end());
    });
    const port = await listen(server);
    closers.push(() => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(resolve); }));
    return port;
  };

  const lendMac = (name: string) => {
    const session = sessions.issue({ label: name, scopes: ["admin", "client"] });
    const grant = { id: randomUUID(), secret: randomBytes(32).toString("hex") };
    grants.set(grant.id, { session: session.session.id, secret: grant.secret, name });
    const client = createMacEgress({
      cookie: async () => `test_session=${session.token}`,
      lookup: async (host) => host === "shop.example.test" ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "10.0.0.5", family: 4 }],
      vetAddress: (address) => address === "127.0.0.1",
      dial: (options) => net.connect({ ...options, port: macDestination }),
    });
    client.start({ origin: `http://127.0.0.1:${appPort}`, grantId: grant.id, secret: grant.secret });
    closers.push(() => client.stop());
    return client;
  };

  const machine = (socket: string): EgressMachine => ({
    key: "cmp_own",
    personalBox: false,
    box: { exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }), write: async () => {} },
    stream: async () => new ProcessStream(socket) as unknown as WebSocket,
  });

  const connectThrough = (host: string) => {
    const socket = net.connect({ host: "127.0.0.1", port: daemon.port });
    closers.push(() => socket.destroy());
    const seen = { text: "", closed: false };
    socket.on("data", (chunk: Buffer) => { seen.text += chunk.toString("latin1"); });
    socket.on("error", () => {});
    socket.on("close", () => { seen.closed = true; });
    socket.write(`CONNECT ${host}:443 HTTP/1.1\r\n\r\n`);
    return { socket, seen };
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "laterdog-egress-chain-"));
    sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
    grants = new Map();
    directDials.length = 0;
    macMode = "ask";
    macEgress = new MacEgress();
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
    macDestination = await destination("mac");
    directDestination = await destination("direct");
    const socket = join(dir, "run", "egress.sock");
    daemon = await startDaemon({
      port: 0, socket, routeWaitMs: 3_000,
      dial: (target) => { directDials.push(target.host); return net.connect({ host: "127.0.0.1", port: directDestination, allowHalfOpen: true }); },
    });
    relay = new ComputerEgress({
      tunnel: macEgress,
      setting: () => ({ on: true }),
      macMode: () => macMode,
      ownerTurn: () => true,
      turnLive: () => true,
      script: () => Buffer.from("egress script"),
      timing: { lingerMs: 40, sweepMs: 50, ensureMs: 60_000, pingMs: 60_000, routeMs: 2_000, retryMs: [10] },
    });
    macEgress.onChange(() => relay.refresh());
    await relay.forTool("t1", "dog-1", machine(socket));
  });

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    relay.close();
    macEgress.close();
    tunnel.close();
    await daemon.close();
    await new Promise<void>((resolve) => { app.close(() => resolve()); app.closeAllConnections(); });
    rmSync(dir, { recursive: true, force: true });
  });

  it("leaves through the Mac while it is connected", async () => {
    lendMac("Jo's MacBook Air");
    await until(() => macEgress.connected(), "the Mac's tunnel");
    await until(() => relay.holding()[0]?.attached === true, "the computer's attach stream");
    const { socket, seen } = connectThrough("shop.example.test");
    await until(() => seen.text.includes("\r\n\r\n"), "the proxy's answer");
    expect(seen.text).toMatch(/^HTTP\/1\.1 200 /);
    socket.write("hello");
    await until(() => seen.text.includes("mac:hello"), "bytes from the destination the Mac reached");
    expect(directDials).toEqual([]);
  });

  it("closes open connections cleanly when the Mac drops mid-stream, and sends new ones direct", async () => {
    const mac = lendMac("Jo's MacBook Air");
    await until(() => macEgress.connected(), "the Mac's tunnel");
    await until(() => relay.holding()[0]?.attached === true, "the computer's attach stream");
    const open = connectThrough("shop.example.test");
    open.socket.write("before");
    await until(() => open.seen.text.includes("mac:before"), "the first bytes through the Mac");
    mac.stop();
    await until(() => open.seen.closed, "the open connection to close");
    await until(() => !daemon.attached(), "the attach stream to close");
    const next = connectThrough("shop.example.test");
    await until(() => next.seen.text.includes("\r\n\r\n"), "the proxy's answer");
    expect(next.seen.text).toMatch(/^HTTP\/1\.1 200 /);
    next.socket.write("after");
    await until(() => next.seen.text.includes("direct:after"), "the next connection to go direct");
    expect(directDials).toEqual(["shop.example.test"]);
  });

  it("goes back through the Mac once it reconnects", async () => {
    const first = lendMac("Jo's MacBook Air");
    await until(() => macEgress.connected(), "the Mac's tunnel");
    first.stop();
    await until(() => !macEgress.connected(), "the tunnel to drop");
    lendMac("Jo's MacBook Air");
    await until(() => macEgress.connected(), "the tunnel to come back");
    await until(() => relay.holding()[0]?.attached === true && daemon.attached(), "the attach stream to reopen");
    const { socket, seen } = connectThrough("shop.example.test");
    await until(() => seen.text.includes("\r\n\r\n"), "the proxy's answer");
    socket.write("again");
    await until(() => seen.text.includes("mac:again"), "bytes through the Mac again");
    expect(directDials).toEqual([]);
  });

  it("gives a private destination the Mac refused a closed stream, never a direct one", async () => {
    lendMac("Jo's MacBook Air");
    await until(() => macEgress.connected(), "the Mac's tunnel");
    await until(() => relay.holding()[0]?.attached === true, "the computer's attach stream");
    const { seen } = connectThrough("printer.example.test");
    await until(() => seen.closed, "the connection to close");
    expect(seen.text).not.toContain("direct:");
    expect(directDials).toEqual([]);
  });

  it("goes direct while the owner keeps the Mac to itself", async () => {
    lendMac("Jo's MacBook Air");
    await until(() => macEgress.connected(), "the Mac's tunnel");
    await until(() => relay.holding()[0]?.attached === true, "the computer's attach stream");
    macMode = "never";
    const { socket, seen } = connectThrough("shop.example.test");
    await until(() => seen.text.includes("\r\n\r\n"), "the proxy's answer");
    socket.write("kept");
    await until(() => seen.text.includes("direct:kept"), "the connection to go direct");
  });
});
