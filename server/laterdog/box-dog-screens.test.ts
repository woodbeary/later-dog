import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { json } from "../harness/http.ts";
import { resolveRequestAuth } from "../request-auth.ts";
import { attachUpgrades } from "../routes/upgrades.ts";
import { SessionRegistry } from "../sessions.ts";
import { boxGuestId } from "./box-machine.ts";
import { BOX_FULL, BOX_OPENING, boxFullWords, createBoxDogScreens, SCREEN_CLOSED, screenClosedWords, screenOpeningWords, type BoxScreenTiming } from "./box-dog-screens.ts";

const DOG = "f76928b3-a72b-4e6f-989a-7c41e33b11fb";
const NAME = "Ziggy";
const KEY = "ldk_box_test_key";
const HOME = { host: "home.example", origin: "https://home.example", "x-forwarded-proto": "https" };
const PICTURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

interface FakeBox {
  server: Server;
  port: number;
  open: Set<string>;
  failing: boolean;
  asleep: boolean;
  full: boolean;
  startingFor: number;
  openMs: number;
  calls: string[];
  ran: Array<{ dog: string; command: string }>;
  keys: Set<string>;
  heard: Buffer[];
  viewers: Set<WebSocket>;
}

let dir: string;
let sessions: SessionRegistry;
let phone: ReturnType<SessionRegistry["issue"]>;
let box: FakeBox;
let app: Server;
let port: number;
let screens: ReturnType<typeof createBoxDogScreens>;
const sockets = new Set<WebSocket>();

async function fakeBox(): Promise<FakeBox> {
  const fake: FakeBox = { server: createServer(), port: 0, open: new Set(), failing: false, asleep: false, full: false, startingFor: 0, openMs: 0, calls: [], ran: [], keys: new Set(), heard: [], viewers: new Set() };
  const viewers = new WebSocketServer({ noServer: true });
  const server = fake.server;
  server.on("request", (req, res) => {
    fake.calls.push(`${req.method} ${req.url}`);
    fake.keys.add(String(req.headers.authorization));
    if (fake.failing) { res.writeHead(500, { "content-type": "application/json" }); res.end("{}"); return; }
    if (req.method === "GET" && req.url === "/v1/box") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ box: null, maxDesktops: 6, perBox: 20, shards: [{ shard: 0, dogs: 3, status: { box: { uptimeMs: 1 }, desktops: [...fake.open].map((dog, display) => ({ dog, display, viewerPort: 6100 + display, openedAt: 1, idleMs: 0, restarts: 0 })) } }] }));
      return;
    }
    const opens = /^\/v1\/box\/desktops\/([\w-]+)$/.exec(req.url ?? "");
    if (req.method === "POST" && opens) {
      const answer = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (fake.startingFor > 0) { fake.startingFor -= 1; answer(503, { error: { code: "box_starting", message: "The personal box is starting; try again in a few seconds." } }); return; }
      if (fake.full && !fake.open.has(opens[1]!)) { answer(429, { error: { code: "box_full", message: "The box already shows 6 desktops." } }); return; }
      setTimeout(() => { fake.open.add(opens[1]!); answer(200, { desktop: { dog: opens[1], display: 11 }, profile: "present" }); }, fake.openMs);
      return;
    }
    const runs = /^\/v1\/box\/desktops\/([\w-]+)\/run$/.exec(req.url ?? "");
    if (req.method === "POST" && runs) {
      let text = "";
      req.on("data", (chunk) => { text += chunk; });
      req.on("end", () => {
        fake.ran.push({ dog: runs[1]!, command: String((JSON.parse(text) as { command: unknown }).command) });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, exitCode: 0, stdout: "", stderr: "" }));
      });
      return;
    }
    const shot = /^\/v1\/box\/desktops\/([\w-]+)\/screenshot$/.exec(req.url ?? "");
    if (req.method === "GET" && shot) {
      if (fake.asleep) { res.writeHead(503, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { code: "box_starting" } })); return; }
      if (!fake.open.has(shot[1]!)) { res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { code: "no_desktop" } })); return; }
      res.writeHead(200, { "content-type": "image/png" });
      res.end(PICTURE);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on("upgrade", (req, socket, head) => {
    fake.calls.push(`UPGRADE ${req.url}`);
    fake.keys.add(String(req.headers.authorization));
    const viewer = /^\/v1\/box\/desktops\/([\w-]+)\/viewer$/.exec(req.url ?? "");
    if (!viewer || !fake.open.has(viewer[1]!)) { socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n"); return; }
    viewers.handleUpgrade(req, socket, head, (ws) => {
      fake.viewers.add(ws);
      ws.on("message", (data) => fake.heard.push(Buffer.from(data as Buffer)));
      ws.on("close", () => fake.viewers.delete(ws));
      ws.send(Buffer.from("RFB 003.008\n"));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fake.port = (server.address() as AddressInfo).port;
  return fake;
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

function viewer(joinUrl: string, headers: Record<string, string> = {}): Promise<{ ws: WebSocket; got: Buffer[]; closed: Promise<number> }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${new URL(joinUrl).pathname}websockify`, { headers: { ...HOME, ...headers } });
  sockets.add(ws);
  const got: Buffer[] = [];
  ws.on("message", (data) => got.push(Buffer.from(data as Buffer)));
  const closed = once(ws, "close").then(([code]) => code as number);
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

const opens = (): number => box.calls.filter((line) => line === `POST /v1/box/desktops/${DOG}`).length;

async function stopApp(): Promise<void> {
  screens.close();
  for (const ws of [...sockets, ...box.viewers]) {
    ws.on("error", () => {});
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CLOSING) ws.terminate();
  }
  sockets.clear();
  await new Promise<void>((resolve) => { app.close(() => resolve()); app.closeAllConnections(); });
}

async function startApp(timing: Partial<BoxScreenTiming> = {}): Promise<void> {
  screens = createBoxDogScreens({
    cloudHome: true,
    onBox: (dog) => dog === DOG,
    live: (id) => sessions.isLive(id),
    service: () => ({ api: `http://127.0.0.1:${box.port}/v1`, key: KEY }),
    timing: { waitMs: 3_000, openMs: 3_000, retryMs: 10, ...timing },
  });
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, "http://localhost");
    if (await screens.serveLink(req, res, req.method!, url.pathname, json)) return;
    const gate = resolveRequestAuth(req, { sessions, cookieName: "test_session", url, streamPath: "/api/events", loopbackTrust: "service" });
    if (!gate.auth) return json(res, gate.status, { error: gate.error });
    const status = /^\/api\/bots\/([\w-]+)\/computer$/.exec(url.pathname);
    if (status && req.method === "GET") return json(res, 200, { surface: "cloud", backend: "box", ...(await screens.status(status[1]!)) });
    const op = /^\/api\/bots\/([\w-]+)\/computer\/(join|screenshot|provision)$/.exec(url.pathname);
    if (op && req.method === "POST") {
      const answered = await screens.answer(op[2] as "join" | "screenshot" | "provision", { dog: op[1]!, name: NAME, auth: gate.auth, req });
      return json(res, answered.status, answered.body);
    }
    json(res, 404, { error: "not found" });
  };
  app = createServer((req, res) => void handle(req, res));
  attachUpgrades(app, handle, [screens.upgrades]);
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  port = (app.address() as AddressInfo).port;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "laterdog-box-dog-screens-"));
  sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
  phone = sessions.issue({ label: "iPhone", scopes: ["admin", "client"] });
  box = await fakeBox();
  await startApp();
});

afterEach(async () => {
  await stopApp();
  await new Promise<void>((resolve) => { box.server.close(() => resolve()); box.server.closeAllConnections(); });
  rmSync(dir, { recursive: true, force: true });
});

describe("a dog whose screen lives on the personal box", () => {
  it("shows its open desktop, and the link carries the screen both ways with the home's key kept on the home", async () => {
    box.open.add(DOG);
    expect(await call("GET", `/api/bots/${DOG}/computer`)).toEqual({
      status: 200,
      body: { surface: "cloud", backend: "box", configured: true, place: "box", box: { boxId: boxGuestId(DOG), state: "running", desktopAvailable: true } },
    });
    const joined = await call("POST", `/api/bots/${DOG}/computer/join`);
    expect(joined.status).toBe(200);
    expect(joined.body).toEqual({ joinUrl: expect.any(String), state: "running", place: "box" });
    const joinUrl = String(joined.body.joinUrl);
    expect(joinUrl).toMatch(new RegExp(`^https://home\\.example/api/box-screens/desktop/${DOG}/\\d{10}\\.[A-Za-z0-9_-]{43}/$`));
    expect(await call("GET", `${new URL(joinUrl).pathname}status`, "none")).toEqual({ status: 200, body: { state: "running" } });

    const view = await viewer(joinUrl);
    await until(() => view.got.length > 0);
    expect(view.got[0]!.toString()).toBe("RFB 003.008\n");
    view.ws.send(Buffer.from("RFB 003.008\n"));
    await until(() => box.heard.length > 0);
    expect(box.heard[0]!.toString()).toBe("RFB 003.008\n");
    expect(box.calls).toContain(`UPGRADE /v1/box/desktops/${DOG}/viewer`);
    expect([...box.keys]).toEqual([`Bearer ${KEY}`]);
  });

  it("opens the screen for whoever asks for it, whether or not the dog is using its browser", async () => {
    expect((await call("GET", `/api/bots/${DOG}/computer`)).body).toMatchObject({ place: "box", box: { state: "stopped", desktopAvailable: false } });
    expect(opens()).toBe(0);

    const joined = await call("POST", `/api/bots/${DOG}/computer/join`);
    expect(joined.status).toBe(200);
    expect(opens()).toBe(1);
    expect((await call("GET", `/api/bots/${DOG}/computer`)).body).toMatchObject({ box: { state: "running", desktopAvailable: true } });
    const view = await viewer(String(joined.body.joinUrl));
    await until(() => view.got.length > 0);

    box.open.delete(DOG);
    expect(await call("POST", `/api/bots/${DOG}/computer/provision`)).toEqual({ status: 200, body: { ready: true, place: "box" } });
    expect(opens()).toBe(2);
    expect((await call("POST", `/api/bots/${DOG}/computer/provision`)).status).toBe(200);
    expect(opens()).toBe(2);
    expect([...box.keys]).toEqual([`Bearer ${KEY}`]);
  });

  it("gives a screen it just opened the keyboard, so typing works before any tap, and leaves one already open alone", async () => {
    expect((await call("POST", `/api/bots/${DOG}/computer/join`)).status).toBe(200);
    await until(() => box.ran.length > 0);
    expect(box.ran).toEqual([{ dog: DOG, command: expect.stringMatching(/--class chromium windowactivate; xdotool getactivewindow && exit 0;/) }]);
    expect((await call("POST", `/api/bots/${DOG}/computer/join`)).status).toBe(200);
    expect((await call("POST", `/api/bots/${DOG}/computer/provision`)).status).toBe(200);
    expect(box.ran).toHaveLength(1);
  });

  it("opens it once for several people asking at the same time, and says it is starting meanwhile", async () => {
    box.openMs = 150;
    const asks = [1, 2, 3].map(() => call("POST", `/api/bots/${DOG}/computer/join`));
    await until(() => opens() > 0);
    expect((await call("GET", `/api/bots/${DOG}/computer`)).body).toMatchObject({ box: { state: "starting", desktopAvailable: false } });
    expect((await Promise.all(asks)).map((answer) => answer.status)).toEqual([200, 200, 200]);
    expect(opens()).toBe(1);
  });

  it("waits for a cloud computer that is itself starting", async () => {
    box.startingFor = 2;
    expect((await call("POST", `/api/bots/${DOG}/computer/provision`)).status).toBe(200);
    expect(opens()).toBe(3);
  });

  it("says the screen is still opening when it takes long, then hands it over", async () => {
    await stopApp();
    await startApp({ waitMs: 30 });
    box.openMs = 200;
    expect(await call("POST", `/api/bots/${DOG}/computer/join`)).toEqual({ status: 503, body: { error: screenOpeningWords(NAME), code: BOX_OPENING } });
    await until(() => box.open.has(DOG));
    expect((await call("POST", `/api/bots/${DOG}/computer/join`)).status).toBe(200);
    expect(opens()).toBe(1);
  });

  it("says so when every screen of the cloud computer is taken", async () => {
    box.full = true;
    const words = boxFullWords(NAME);
    expect(words).toBe("The cloud computer already shows as many screens as it can. Ziggy's opens as soon as one of them closes.");
    for (const op of ["join", "provision"]) expect(await call("POST", `/api/bots/${DOG}/computer/${op}`)).toEqual({ status: 503, body: { error: words, code: BOX_FULL } });
    box.full = false;
    expect((await call("POST", `/api/bots/${DOG}/computer/join`)).status).toBe(200);
  });

  it("refuses a join without a signed-in device before opening anything", async () => {
    expect((await call("POST", `/api/bots/${DOG}/computer/join`, phone.token, { origin: "https://elsewhere.example" })).status).toBe(403);
    expect(opens()).toBe(0);
  });

  it("calls a closed screen closed when only a picture was asked for, and opens nothing", async () => {
    expect(screenClosedWords(NAME)).toBe("Ziggy's screen is closed right now.");
    expect(await call("POST", `/api/bots/${DOG}/computer/screenshot`)).toEqual({ status: 409, body: { error: screenClosedWords(NAME), code: SCREEN_CLOSED } });
    expect(box.calls.every((line) => line.startsWith("GET "))).toBe(true);
  });

  it("hands back a picture of the open desktop", async () => {
    box.open.add(DOG);
    expect(await call("POST", `/api/bots/${DOG}/computer/screenshot`)).toEqual({ status: 200, body: { png: PICTURE.toString("base64"), format: "png" } });
  });

  it("ends the live screen when the dog's desktop closes, says it is asleep, and opens it again for whoever comes back", async () => {
    box.open.add(DOG);
    const joinUrl = String((await call("POST", `/api/bots/${DOG}/computer/join`)).body.joinUrl);
    const view = await viewer(joinUrl);
    const far = await until(() => [...box.viewers][0]);
    box.open.delete(DOG);
    far.close(1000, "desktop closed");
    expect(await view.closed).toBe(1000);
    expect(await call("GET", `${new URL(joinUrl).pathname}status`, "none")).toEqual({ status: 200, body: { state: "sleeping" } });
    expect(opens()).toBe(0);
    const back = await viewer(joinUrl);
    await until(() => back.got.length > 0);
    expect(opens()).toBe(1);
  });

  it("tells a viewer why its screen could not open again", async () => {
    box.open.add(DOG);
    const joinUrl = String((await call("POST", `/api/bots/${DOG}/computer/join`)).body.joinUrl);
    box.open.delete(DOG);
    box.full = true;
    const view = await viewer(joinUrl);
    expect(await view.closed).toBe(1011);
    expect(await call("GET", `${new URL(joinUrl).pathname}status`, "none")).toEqual({ status: 200, body: { state: "error", problem: boxFullWords(NAME) } });
  });

  it("keeps a watched screen open, and stops once the viewer leaves", async () => {
    await stopApp();
    await startApp({ touchMs: 20 });
    box.open.add(DOG);
    const joinUrl = String((await call("POST", `/api/bots/${DOG}/computer/join`)).body.joinUrl);
    const view = await viewer(joinUrl);
    await until(() => opens() >= 2);
    view.ws.close();
    await view.closed;
    await until(() => box.viewers.size === 0);
    const after = opens();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(opens() - after).toBeLessThanOrEqual(1);
  });

  it("stops honouring a link once its device is signed out, and refuses a viewer from another site", async () => {
    box.open.add(DOG);
    const joinUrl = String((await call("POST", `/api/bots/${DOG}/computer/join`)).body.joinUrl);
    await expect(viewer(joinUrl, { origin: "https://elsewhere.example" })).rejects.toMatchObject({ status: 403 });
    const view = await viewer(joinUrl);
    sessions.revoke(phone.session.id);
    expect(await view.closed).toBe(4003);
    expect(await call("GET", `${new URL(joinUrl).pathname}status`, "none")).toEqual({ status: 404, body: { error: "This screen link ended. Open the screen again from later.dog." } });
    await expect(viewer(joinUrl)).rejects.toMatchObject({ status: 404 });
  }, 15_000);

  it("says the box did not answer when the box service fails", async () => {
    box.failing = true;
    const failure = { status: 502, body: { error: "The personal box did not answer. Try again in a moment." } };
    expect(await call("POST", `/api/bots/${DOG}/computer/join`)).toEqual(failure);
    expect(await call("POST", `/api/bots/${DOG}/computer/screenshot`)).toEqual(failure);
  });

  it("asks the box once for a burst of status checks, and checks afresh before handing out a link", async () => {
    box.open.add(DOG);
    for (let i = 0; i < 4; i++) expect((await call("GET", `/api/bots/${DOG}/computer`)).body).toMatchObject({ box: { state: "running" } });
    expect(box.calls.filter((line) => line === "GET /v1/box")).toHaveLength(1);
    box.open.delete(DOG);
    expect((await call("POST", `/api/bots/${DOG}/computer/join`)).status).toBe(200);
    expect(box.calls.filter((line) => line === "GET /v1/box")).toHaveLength(2);
    expect(opens()).toBe(1);
  });

  it("calls a screen closed while the box itself is asleep", async () => {
    box.open.add(DOG);
    box.asleep = true;
    expect(await call("POST", `/api/bots/${DOG}/computer/screenshot`)).toEqual({ status: 409, body: { error: screenClosedWords(NAME), code: SCREEN_CLOSED } });
  });

  it("keeps other dogs on their own computers", () => {
    expect(screens.onBox(DOG)).toBe(true);
    expect(screens.onBox("bbbc74dc-af4a-4d39-b438-75c65ad534bc")).toBe(false);
  });
});
