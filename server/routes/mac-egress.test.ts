import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { json, readBody } from "../harness/http.ts";
import { resolveRequestAuth } from "../request-auth.ts";
import { SessionRegistry } from "../sessions.ts";
import { createMacEgressTunnel, isMacEgressTunnelPath } from "./mac-egress.ts";
import { dispatchRoutes, PASS, type RouteHandler } from "./table.ts";
import { attachUpgrades, type PendingUpgrade, type UpgradeOwner } from "./upgrades.ts";

const GRANT = randomUUID();
const SECRET = "c".repeat(64);
const remoteHeaders = { host: "home.example", origin: "https://home.example", "x-forwarded-proto": "https" };

let dir: string;
let sessions: SessionRegistry;
let admin: ReturnType<SessionRegistry["issue"]>;
let member: ReturnType<SessionRegistry["issue"]>;
let app: Server;
let port: number;
let cloudHome: boolean;
let accepted: Array<{ mac: { id: string; name: string }; allowed: () => boolean }>;
let tunnel: ReturnType<typeof createMacEgressTunnel>;
const peers = new Set<Duplex>();

const otherPending = new Map<IncomingMessage, PendingUpgrade>();
const otherOwner: UpgradeOwner = { owns: (path) => path === "/api/other/socket", stopped: () => false, pending: otherPending };
const otherRoute: RouteHandler = async ({ res, path, json: answer }) => path === "/api/other/socket" ? answer(res, 409, { from: "other" }) : PASS;

function upgrade(path = `/api/egress/mac/${GRANT}`, extra: Record<string, string> = {}) {
  return new Promise<{ status: number; body?: string }>((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path, headers: {
      ...remoteHeaders, cookie: `test_session=${admin.token}`, "x-laterdog-lending": "1", "x-laterdog-computer-secret": SECRET,
      Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13", ...extra,
    } });
    req.once("upgrade", (res, socket) => { peers.add(socket); resolve({ status: res.statusCode! }); });
    req.once("response", (res) => {
      let body = "";
      res.on("data", (chunk) => body += chunk);
      res.on("end", () => resolve({ status: res.statusCode!, body }));
    });
    req.once("error", reject);
    req.end();
  });
}

function plain(method: string, path = `/api/egress/mac/${GRANT}`) {
  return new Promise<number>((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path, method, headers: { ...remoteHeaders, cookie: `test_session=${admin.token}` } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode!));
    });
    req.once("error", reject);
    req.end();
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "laterdog-mac-egress-route-"));
  sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
  admin = sessions.issue({ label: "Mac", scopes: ["admin", "client"] });
  member = sessions.issue({ label: "Member", scopes: ["client"] });
  cloudHome = true;
  accepted = [];
  tunnel = createMacEgressTunnel({
    get cloudHome() { return cloudHome; },
    live: (id) => sessions.isLive(id),
    lender: (id, session, secret) => id === GRANT && session === admin.session.id && secret === SECRET ? { id, name: "Jo's MacBook Air" } : null,
    accept: (ws, mac, allowed) => { accepted.push({ mac, allowed }); ws.on("error", () => {}); },
  });
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, "http://localhost");
    const gate = resolveRequestAuth(req, { sessions, cookieName: "test_session", url, streamPath: "/api/events", loopbackTrust: "service" });
    if (!gate.auth) return json(res, gate.status, { error: gate.error });
    const handled = await dispatchRoutes([tunnel.route, otherRoute], { req, res, url, path: url.pathname, method: req.method!, auth: gate.auth, json, readBody });
    if (!handled) json(res, 404, { error: "not found" });
  };
  app = createServer((req, res) => void handle(req, res));
  attachUpgrades(app, handle, [tunnel.upgrades, otherOwner]);
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  port = (app.address() as AddressInfo).port;
});

afterEach(async () => {
  tunnel.close();
  for (const peer of peers) peer.destroy();
  peers.clear();
  await new Promise<void>((resolve) => { app.close(() => resolve()); app.closeAllConnections(); });
  rmSync(dir, { recursive: true, force: true });
});

describe("the Mac's internet tunnel into a Cloud home", () => {
  it("lets the home's own lent Mac in, and stays allowed only while its session and lending last", async () => {
    expect((await upgrade()).status).toBe(101);
    expect(accepted.map((entry) => entry.mac)).toEqual([{ id: GRANT, name: "Jo's MacBook Air" }]);
    const [{ allowed }] = accepted;
    expect(allowed()).toBe(true);
    sessions.revoke(admin.session.id);
    expect(allowed()).toBe(false);
  });

  it("refuses everyone else before any socket is accepted", async () => {
    for (const [extra, expected] of [
      [{ cookie: "" }, 403],
      [{ cookie: "test_session=revoked" }, 401],
      [{ origin: "https://evil.example" }, 403],
      [{ "x-laterdog-computer-secret": "d".repeat(64) }, 403],
      [{ "x-laterdog-computer-secret": "" }, 403],
    ] as const) {
      expect((await upgrade(undefined, extra)).status, JSON.stringify(extra)).toBe(expected);
    }
    expect((await upgrade(undefined, { cookie: `test_session=${member.token}` })).status).toBe(403);
    expect((await upgrade(`/api/egress/mac/${randomUUID()}`)).status).toBe(403);
    sessions.revoke(admin.session.id);
    expect((await upgrade()).status).toBe(401);
    expect(accepted).toEqual([]);
  });

  it("answers ordinary requests on the tunnel path without opening anything", async () => {
    expect(await plain("GET")).toBe(426);
    expect(await plain("POST")).toBe(405);
    expect((await upgrade(undefined, { "sec-websocket-key": "" })).status).toBe(400);
    expect(accepted).toEqual([]);
  });

  it("is not there outside a Cloud home or on other paths, and other upgrade owners keep theirs", async () => {
    expect((await upgrade("/api/egress/mac/not-a-grant")).status).toBe(404);
    expect((await upgrade("/api/egress/mac")).status).toBe(404);
    expect((await upgrade("/api/nobody/socket")).status).toBe(404);
    expect((await upgrade("/api/other/socket")).status).toBe(409);
    cloudHome = false;
    expect((await upgrade()).status).toBe(404);
    expect(await plain("GET")).toBe(404);
    expect(accepted).toEqual([]);
  });

  it("names its tunnel paths, not the egress switch, so a long-lived tunnel never holds workspace maintenance", () => {
    expect(isMacEgressTunnelPath(`/api/egress/mac/${GRANT}`)).toBe(true);
    expect(isMacEgressTunnelPath("/api/egress")).toBe(false);
    expect(isMacEgressTunnelPath("/api/shared-computers/x/poll")).toBe(false);
  });

  it("drops new tunnels once the home is stopping", async () => {
    tunnel.close();
    await expect(upgrade()).rejects.toThrow();
    expect(accepted).toEqual([]);
  });
});
