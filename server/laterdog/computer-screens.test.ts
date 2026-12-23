import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { json, readBody } from "../harness/http.ts";
import { resolveRequestAuth } from "../request-auth.ts";
import { dispatchRoutes } from "../routes/table.ts";
import { attachUpgrades } from "../routes/upgrades.ts";
import { SessionRegistry } from "../sessions.ts";
import { createComputerScreens, MAC_AWAY_WORDS, readSaid, SCREEN_CLOSE, screenNeedWords } from "./computer-screens.ts";

const GRANT = randomUUID();
const SECRET = "c".repeat(64);
const HOME = { host: "home.example", origin: "https://home.example", "x-forwarded-proto": "https" };

let dir: string;
let sessions: SessionRegistry;
let mac: ReturnType<SessionRegistry["issue"]>;
let phone: ReturnType<SessionRegistry["issue"]>;
let member: ReturnType<SessionRegistry["issue"]>;
let lent: boolean;
let openMs: number | undefined;
let lineWaitMs: number | undefined;
let probeMs: number | undefined;
let app: Server;
let port: number;
let screens: ReturnType<typeof createComputerScreens>;
const sockets = new Set<WebSocket>();

interface FakeMac { ws: WebSocket; said: Array<Record<string, unknown>>; bytes: Buffer[]; closed: Promise<number> }

const facts = (screen: boolean, hello: Record<string, unknown>) => ({ screen, need: screen ? null : "screen", ...hello });

function relay(screen: boolean | ((probe: number) => boolean | undefined), headers: Record<string, string> = {}, hello: Record<string, unknown> = { engine: 1 }): Promise<FakeMac> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/computer-screens/${GRANT}/relay`, {
    headers: { ...HOME, cookie: `test_session=${mac.token}`, "x-laterdog-lending": "1", "x-laterdog-computer-secret": SECRET, ...headers },
  });
  sockets.add(ws);
  const line: FakeMac = { ws, said: [], bytes: [], closed: once(ws, "close").then(([code]) => code as number) };
  let probes = 0;
  ws.on("message", (data, binary) => {
    if (binary) { line.bytes.push(Buffer.from(data as Buffer)); return; }
    const said = JSON.parse(data.toString()) as Record<string, unknown>;
    line.said.push(said);
    const answer = said.t === "probe" ? (typeof screen === "function" ? screen(++probes) : screen) : undefined;
    if (answer !== undefined) ws.send(JSON.stringify({ t: "state", ...facts(answer, hello) }));
  });
  return new Promise((resolve, reject) => {
    ws.once("open", () => { ws.send(JSON.stringify({ t: "hello", ...facts(Boolean(typeof screen === "function" ? screen(0) : screen), hello) })); resolve(line); });
    ws.once("unexpected-response", (req, res) => { sockets.delete(ws); ws.on("error", () => {}); req.destroy(); reject(Object.assign(new Error("refused"), { status: res.statusCode })); });
    ws.once("error", reject);
  });
}

function call(method: string, path: string, token = phone.token, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path, method, headers: { ...HOME, authorization: `Bearer ${token}`, ...headers } }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : {} }));
    });
    req.once("error", reject);
    req.end();
  });
}

function viewer(joinUrl: string, headers: Record<string, string> = {}): Promise<{ ws: WebSocket; got: Buffer[]; closed: Promise<[number, string]> }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${new URL(joinUrl).pathname}websockify`, { headers: { ...HOME, ...headers } });
  sockets.add(ws);
  const got: Buffer[] = [];
  ws.on("message", (data) => got.push(Buffer.from(data as Buffer)));
  const closed = once(ws, "close").then(([code, reason]) => [code as number, String(reason)] as [number, string]);
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve({ ws, got, closed }));
    ws.once("unexpected-response", (req, res) => { sockets.delete(ws); ws.on("error", () => {}); req.destroy(); reject(Object.assign(new Error("refused"), { status: res.statusCode })); });
    ws.once("error", reject);
  });
}

async function until<T>(check: () => T | undefined | false, ms = 4_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const opened = (line: FakeMac) => line.said.some((said) => said.t === "open");

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "laterdog-computer-screens-"));
  sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
  mac = sessions.issue({ label: "Mac", scopes: ["admin", "client"] });
  phone = sessions.issue({ label: "iPhone", scopes: ["admin", "client"] });
  member = sessions.issue({ label: "Guest", scopes: ["client"] });
  lent = true;
  screens = createComputerScreens({
    cloudHome: true,
    live: (id) => sessions.isLive(id),
    lender: (id, session, secret) => lent && id === GRANT && session === mac.session.id && secret === SECRET ? { id, name: "Jo's Mac mini" } : null,
    known: () => [{ id: GRANT, name: "Jo's Mac mini", online: lent }],
    label: (id) => sessions.list().find((session) => session.id === id)?.label,
    openMs,
    lineWaitMs,
    probeMs,
  });
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, "http://localhost");
    if (await screens.serveLink(req, res, req.method!, url.pathname, json)) return;
    const gate = resolveRequestAuth(req, { sessions, cookieName: "test_session", url, streamPath: "/api/events", loopbackTrust: "service" });
    if (!gate.auth) return json(res, gate.status, { error: gate.error });
    const handled = await dispatchRoutes([screens.route], { req, res, url, path: url.pathname, method: req.method!, auth: gate.auth, json, readBody });
    if (!handled) json(res, 404, { error: "not found" });
  };
  app = createServer((req, res) => void handle(req, res));
  attachUpgrades(app, handle, [screens.upgrades]);
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  port = (app.address() as AddressInfo).port;
});

afterEach(async () => {
  screens.close();
  for (const ws of sockets) {
    ws.on("error", () => {});
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CLOSING) ws.terminate();
  }
  sockets.clear();
  await new Promise<void>((resolve) => { app.close(() => resolve()); app.closeAllConnections(); });
  rmSync(dir, { recursive: true, force: true });
});

describe("seeing a lent Mac's screen from the person's own devices", () => {
  it("joins the phone to the Mac's screen and carries the bytes both ways", async () => {
    const line = await relay(true);
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    expect(joined.status).toBe(200);
    expect(joined.body).toEqual({ joinUrl: expect.any(String), name: "Jo's Mac mini", screen: true });
    const joinUrl = String(joined.body.joinUrl);
    expect(joinUrl).toMatch(new RegExp(`^https://home\\.example/api/computer-screens/desktop/${GRANT}/\\d{10}\\.[A-Za-z0-9_-]{43}/$`));
    expect(await call("GET", `${new URL(joinUrl).pathname}status`, "none")).toEqual({ status: 200, body: { state: "running" } });

    const view = await viewer(joinUrl);
    view.ws.send(Buffer.from("too early"));
    await until(() => opened(line));
    line.ws.send(JSON.stringify({ t: "opened" }));
    line.ws.send(Buffer.from("RFB 003.889\n"));
    await until(() => view.got.length > 0);
    expect(Buffer.concat(view.got).toString()).toBe("RFB 003.889\n");
    view.ws.send(Buffer.from("RFB 003.008\n"));
    await until(() => line.bytes.length >= 2);
    expect(Buffer.concat(line.bytes).toString()).toBe("too earlyRFB 003.008\n");

    view.ws.close();
    expect(await line.closed).toBe(1000);
  });

  it("says what later.dog still needs on the Mac instead of handing out a link", async () => {
    await relay(false);
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    expect(joined).toEqual({ status: 409, body: { error: screenNeedWords("screen"), online: true, screen: false, need: "screen" } });
    expect(screenNeedWords("screen")).toBe("later.dog needs permission to see this Mac's screen. On the Mac, open System Settings → Privacy & Security → Screen & System Audio Recording and turn on later.dog.");
    const listed = await call("GET", "/api/computer-screens");
    expect(listed.body).toEqual({ macs: [{ id: GRANT, name: "Jo's Mac mini", online: true, screen: false, need: "screen", app: "later.dog" }] });
  });

  it("names the app to turn on, so later.dog Dev's Mac points at node", async () => {
    await relay(false, {}, { engine: 1, need: "screen-and-control", app: "node" });
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    expect(joined.body.error).toBe("later.dog needs permission to see and control this Mac. On the Mac, open System Settings → Privacy & Security and turn on node under Screen & System Audio Recording and under Accessibility.");
    expect(screenNeedWords("control")).toBe("later.dog needs permission to control this Mac. On the Mac, open System Settings → Privacy & Security → Accessibility and turn on later.dog.");
  });

  it("says a locked Mac is locked, since no one can unlock it from here", async () => {
    await relay(false, {}, { engine: 1, need: "locked" });
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    expect(joined).toEqual({ status: 409, body: { error: "This Mac is locked. Unlock it, then try again.", online: true, screen: false, need: "locked" } });
  });

  it("hands the tap to a Mac that lacks a permission, so later.dog there can ask macOS for it", async () => {
    const line = await relay(false, {}, { engine: 1, need: "screen-and-control" });
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    expect(joined).toEqual({ status: 409, body: { error: screenNeedWords("screen-and-control"), online: true, screen: false, need: "screen-and-control" } });
    await until(() => opened(line));
    line.ws.send(JSON.stringify({ t: "refused", screen: false, need: "screen-and-control" }));
    expect(await line.closed).toBe(1000);
    const fresh = await relay(false, {}, { engine: 1, need: "screen-and-control" });
    expect((await call("GET", "/api/computer-screens")).body).toEqual({ macs: [{ id: GRANT, name: "Jo's Mac mini", online: true, screen: false, need: "screen-and-control", app: "later.dog" }] });
    expect((await call("POST", `/api/computer-screens/${GRANT}/join`)).status).toBe(409);
    await until(() => opened(fresh));
  });

  it("leaves a locked Mac, and one whose later.dog needs an update, alone, since macOS has nothing to grant them", async () => {
    const locked = await relay(false, {}, { engine: 1, need: "locked" });
    expect((await call("POST", `/api/computer-screens/${GRANT}/join`)).body.need).toBe("locked");
    const old = await relay(true, {}, { user: "jo" });
    expect(await locked.closed).toBe(SCREEN_CLOSE.replaced);
    expect((await call("POST", `/api/computer-screens/${GRANT}/join`)).body.need).toBe("update");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(opened(locked) || opened(old)).toBe(false);
  });

  it("asks a Mac whose later.dog predates its own screen stream to update, whatever it says about its screen", async () => {
    await relay(true, {}, { user: "jo" });
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    expect(joined).toEqual({ status: 409, body: { error: "Update later.dog on this Mac to see its screen here.", online: true, screen: false, need: "update" } });
  });

  it("marks the Mac that is asking as here, so a Mac's own app doesn't offer it its own screen", async () => {
    await relay(true);
    const own = await call("GET", "/api/computer-screens", mac.token);
    expect(own.body).toEqual({ macs: [{ id: GRANT, name: "Jo's Mac mini", online: true, screen: true, need: null, app: "later.dog", here: true }] });
    const fromPhone = await call("GET", "/api/computer-screens");
    expect(fromPhone.body).toEqual({ macs: [{ id: GRANT, name: "Jo's Mac mini", online: true, screen: true, need: null, app: "later.dog" }] });
  });

  it("closes the phone's screen when the Mac can no longer show it after the link was made", async () => {
    const line = await relay(true);
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    const view = await viewer(String(joined.body.joinUrl));
    await until(() => opened(line));
    line.ws.send(JSON.stringify({ t: "refused", screen: false, need: "screen" }));
    expect((await view.closed)[0]).toBe(SCREEN_CLOSE.notReady);
    const status = await call("GET", `${new URL(String(joined.body.joinUrl)).pathname}status`, "none");
    expect(status.body).toMatchObject({ state: "error" });
  });

  it("asks the Mac afresh for a screen's status, so one that closed because a permission was turned off says so", async () => {
    const first = await relay(true);
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    const view = await viewer(String(joined.body.joinUrl));
    await until(() => opened(first));
    first.ws.send(JSON.stringify({ t: "opened" }));
    await relay((probe) => probe === 0);
    first.ws.close();
    await view.closed;
    const status = await call("GET", `${new URL(String(joined.body.joinUrl)).pathname}status`, "none");
    expect(status.body).toEqual({ state: "error", problem: screenNeedWords("screen") });
  });

  it("tells the phone the Mac is away when it has no line to the Cloud", async () => {
    expect(await call("POST", `/api/computer-screens/${GRANT}/join`)).toEqual({ status: 409, body: { error: MAC_AWAY_WORDS, online: true, screen: null } });
    expect((await call("POST", `/api/computer-screens/${randomUUID()}/join`)).status).toBe(404);
    const line = await relay(true);
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    line.ws.close();
    await line.closed;
    lent = false;
    const linkPath = new URL(String(joined.body.joinUrl)).pathname;
    expect((await call("GET", `${linkPath}status`, "none")).body).toEqual({ state: "sleeping" });
    const view = await viewer(String(joined.body.joinUrl));
    expect((await view.closed)[0]).toBe(SCREEN_CLOSE.macAway);
  });

  it("says the Mac is away as soon as its screen line closes, while its lending still counts it online", async () => {
    const line = await relay(true);
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    const linkPath = new URL(String(joined.body.joinUrl)).pathname;
    line.ws.close();
    await line.closed;
    expect(lent).toBe(true);
    expect((await call("GET", `${linkPath}status`, "none")).body).toEqual({ state: "sleeping" });
    expect(await call("POST", `/api/computer-screens/${GRANT}/join`)).toEqual({ status: 409, body: { error: MAC_AWAY_WORDS, online: true, screen: true } });
  });

  it("keeps a Mac that is renewing its line reachable: its status says running and a new join is let in", async () => {
    const first = await relay(true);
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    await viewer(String(joined.body.joinUrl));
    await until(() => opened(first));
    const linkPath = new URL(String(joined.body.joinUrl)).pathname;
    expect((await call("GET", `${linkPath}status`, "none")).body).toEqual({ state: "running" });
    expect((await call("POST", `/api/computer-screens/${GRANT}/join`)).status).toBe(200);
  });

  it("holds a viewer that comes while the Mac renews its waiting line, and pairs it with the next one", async () => {
    const first = await relay(true);
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    const joinUrl = String(joined.body.joinUrl);
    const one = await viewer(joinUrl);
    await until(() => opened(first));
    const two = await viewer(joinUrl);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(two.ws.readyState).toBe(WebSocket.OPEN);
    const second = await relay(true);
    await until(() => opened(second));
    second.ws.send(JSON.stringify({ t: "opened" }));
    second.ws.send(Buffer.from("RFB 003.889\n"));
    await until(() => two.got.length > 0);
    expect(Buffer.concat(two.got).toString()).toBe("RFB 003.889\n");
    expect(one.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("lets only the owner's own devices in, and only the lent Mac carry its screen", async () => {
    await expect(relay(true, { "x-laterdog-computer-secret": "d".repeat(64) })).rejects.toMatchObject({ status: 403 });
    await expect(relay(true, { cookie: `test_session=${member.token}` })).rejects.toMatchObject({ status: 403 });
    await expect(relay(true, { origin: "https://evil.example" })).rejects.toMatchObject({ status: 403 });
    await relay(true);
    expect((await call("POST", `/api/computer-screens/${GRANT}/join`, member.token)).status).toBe(403);
    expect((await call("GET", "/api/computer-screens", member.token)).status).toBe(403);
    expect((await call("POST", `/api/computer-screens/${GRANT}/join`, phone.token, { origin: "https://evil.example" })).status).toBe(403);
    expect((await call("POST", `/api/computer-screens/${GRANT}/join`, "laterdog_sess_wrong")).status).toBe(401);
  });

  it("ends a link with the phone's session, and never opens a made-up one", async () => {
    await relay(true);
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    const linkPath = new URL(String(joined.body.joinUrl)).pathname;
    const forged = linkPath.replace(/\.[A-Za-z0-9_-]{43}\/$/, `.${"A".repeat(43)}/`);
    expect((await call("GET", `${forged}status`, "none")).status).toBe(404);
    await expect(viewer(`https://home.example${forged}`)).rejects.toMatchObject({ status: 404 });
    await expect(viewer(String(joined.body.joinUrl), { origin: "https://evil.example" })).rejects.toMatchObject({ status: 403 });
    sessions.revoke(phone.session.id);
    expect((await call("GET", `${linkPath}status`, "none")).status).toBe(404);
    await expect(viewer(String(joined.body.joinUrl))).rejects.toMatchObject({ status: 404 });
  });

  it("tells the Mac which of the person's devices is opening its screen", async () => {
    const line = await relay(true);
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    await viewer(String(joined.body.joinUrl));
    await until(() => opened(line));
    expect(line.said.find((said) => said.t === "open")).toEqual({ t: "open", by: "iPhone" });
  });

  it("says screen sharing is off on a Mac that turned it off, and has macOS asked for nothing", async () => {
    const line = await relay(false, {}, { engine: 1, need: "off" });
    expect(screenNeedWords("off")).toBe("Screen sharing is turned off on this Mac. On the Mac, allow it again from later.dog in the menu bar or in Settings.");
    expect(await call("POST", `/api/computer-screens/${GRANT}/join`)).toEqual({ status: 409, body: { error: screenNeedWords("off"), online: true, screen: false, need: "off" } });
    expect(opened(line)).toBe(false);
  });

  it("ends an open screen when the Mac turns sharing off, and status says why", async () => {
    const line = await relay(true);
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    const view = await viewer(String(joined.body.joinUrl));
    await until(() => opened(line));
    line.ws.send(JSON.stringify({ t: "opened" }));
    line.ws.send(JSON.stringify({ t: "refused", screen: false, need: "off" }));
    expect((await view.closed)[0]).toBe(SCREEN_CLOSE.notReady);
    expect((await call("GET", `${new URL(String(joined.body.joinUrl)).pathname}status`, "none")).body).toEqual({ state: "error", problem: screenNeedWords("off") });
  });

  it("keeps one waiting line per Mac and reads only plain messages from it", async () => {
    const first = await relay(true);
    await relay(true);
    expect(await first.closed).toBe(SCREEN_CLOSE.replaced);
    expect(readSaid("{\"t\":\"hello\",\"engine\":1,\"screen\":true,\"need\":null,\"app\":\"jo; rm -rf\"}")).toEqual({ t: "hello", engine: true, screen: true, need: null, app: "later.dog" });
    expect(readSaid("{\"t\":\"state\",\"screen\":false,\"need\":\"anything\"}")).toEqual({ t: "state", screen: false, need: "screen", app: "later.dog" });
    expect(readSaid("not json")).toBeNull();
    expect(readSaid("{\"t\":\"open\"}")).toBeNull();
  });
});

describe("a Mac that goes quiet with its line still up, as when its lid closes", () => {
  beforeAll(() => { openMs = 300; lineWaitMs = 300; probeMs = 200; });
  afterAll(() => { openMs = undefined; lineWaitMs = undefined; probeMs = undefined; });

  it("calls a Mac away whose line stays up but stops answering, in the join and in status, until it is heard from again", async () => {
    let answering = true;
    const line = await relay(() => (answering ? true : undefined));
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    expect(joined.status).toBe(200);
    const status = `${new URL(String(joined.body.joinUrl)).pathname}status`;
    answering = false;
    expect(await call("POST", `/api/computer-screens/${GRANT}/join`)).toMatchObject({ status: 409, body: { error: MAC_AWAY_WORDS } });
    expect((await call("GET", status, "none")).body).toEqual({ state: "sleeping" });
    answering = true;
    line.ws.send(JSON.stringify({ t: "state", screen: true }));
    let after = await call("GET", status, "none");
    for (const end = Date.now() + 2_000; after.body.state !== "running" && Date.now() < end;) after = await call("GET", status, "none");
    expect(after.body).toEqual({ state: "running" });
    expect((await call("POST", `/api/computer-screens/${GRANT}/join`)).status).toBe(200);
  });

  it("tells a viewer at once that a Mac whose line stopped answering is away, without asking it to open", async () => {
    let answering = true;
    const line = await relay(() => (answering ? true : undefined));
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    answering = false;
    expect((await call("GET", `${new URL(String(joined.body.joinUrl)).pathname}status`, "none")).body).toEqual({ state: "sleeping" });
    const view = await viewer(String(joined.body.joinUrl));
    expect((await view.closed)[0]).toBe(SCREEN_CLOSE.macAway);
    expect(opened(line)).toBe(false);
  });

  it("keeps a Mac that answers late counted as answering when two checks overlap", async () => {
    let answering = true;
    const line = await relay(() => (answering ? true : undefined));
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    const status = `${new URL(String(joined.body.joinUrl)).pathname}status`;
    answering = false;
    const first = call("GET", status, "none");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = call("GET", status, "none");
    expect((await first).body).toEqual({ state: "sleeping" });
    line.ws.send(JSON.stringify({ t: "state", screen: true }));
    expect((await second).body).toEqual({ state: "running" });
  });

  it("calls the Mac away when it never answers the open, and the next status and join say so at once", async () => {
    const line = await relay(true);
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    const view = await viewer(String(joined.body.joinUrl));
    await until(() => opened(line));
    expect((await view.closed)[0]).toBe(SCREEN_CLOSE.macAway);
    const linkPath = new URL(String(joined.body.joinUrl)).pathname;
    expect((await call("GET", `${linkPath}status`, "none")).body).toEqual({ state: "sleeping" });
    expect(await call("POST", `/api/computer-screens/${GRANT}/join`)).toMatchObject({ status: 409, body: { error: MAC_AWAY_WORDS } });
  });

  it("tells a viewer that waited for the quiet Mac's fresh line that it is away, and status says so at once", async () => {
    const line = await relay(true);
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    const joinUrl = String(joined.body.joinUrl);
    const first = await viewer(joinUrl);
    await until(() => opened(line));
    first.ws.close();
    await first.closed;
    const second = await viewer(joinUrl);
    expect((await second.closed)[0]).toBe(SCREEN_CLOSE.macAway);
    expect((await call("GET", `${new URL(joinUrl).pathname}status`, "none")).body).toEqual({ state: "sleeping" });
  });

  it("lets the next join through when a Mac that was just given permission opens for the asking tap", async () => {
    const line = await relay(false);
    expect((await call("POST", `/api/computer-screens/${GRANT}/join`)).status).toBe(409);
    await until(() => opened(line));
    line.ws.send(JSON.stringify({ t: "opened" }));
    expect(await line.closed).toBe(1000);
    expect((await call("GET", "/api/computer-screens")).body.macs).toEqual([{ id: GRANT, name: "Jo's Mac mini", online: true, screen: true, need: null, app: "later.dog" }]);
    await relay(true);
    expect((await call("POST", `/api/computer-screens/${GRANT}/join`)).status).toBe(200);
  });

  it("calls a Mac away that neither answers the asking tap nor dials a fresh line", async () => {
    const line = await relay(false);
    expect((await call("POST", `/api/computer-screens/${GRANT}/join`)).body.need).toBe("screen");
    await until(() => opened(line));
    expect(await line.closed).toBe(1000);
    expect(await call("POST", `/api/computer-screens/${GRANT}/join`)).toEqual({ status: 409, body: { error: MAC_AWAY_WORDS, online: true, screen: false } });
  });

  it("keeps the screen words for a Mac that dialed a fresh line but never opened its screen", async () => {
    const first = await relay(true);
    const joined = await call("POST", `/api/computer-screens/${GRANT}/join`);
    const view = await viewer(String(joined.body.joinUrl));
    await until(() => opened(first));
    await relay(true);
    expect((await view.closed)[0]).toBe(SCREEN_CLOSE.notReady);
  });
});
