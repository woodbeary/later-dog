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
import { SHOW_BROWSER } from "./box-browser.ts";
import { boxGuestId } from "./box-machine.ts";
import type { BoxRoom } from "./box-room.ts";
import { BOX_FULL, BOX_FULL_WORDS, BOX_OPENING, createBoxDogScreens, SCREEN_CLOSED, screenClosedWords, screenOpeningWords, type BoxScreenTiming } from "./box-dog-screens.ts";

const DOG = "f76928b3-a72b-4e6f-989a-7c41e33b11fb";
const NAME = "Ziggy";
const KEY = "ldk_box_test_key";
const HOME = { host: "home.example", origin: "https://home.example", "x-forwarded-proto": "https" };
const PICTURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

interface FakeBox {
  server: Server;
  port: number;
  open: Set<string>;
  broken: Set<string>;
  hangsUp: boolean;
  opensBroken: number;
  closeMs: number;
  runMs: number;
  failing: boolean;
  asleep: boolean;
  shotRefused?: { code: string; message: string };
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
let makeRoom: BoxRoom["make"] | undefined;
let tidied: string[];
let tidyGate: Promise<void> | undefined;
let pressed: string[];
const sockets = new Set<WebSocket>();

async function fakeBox(): Promise<FakeBox> {
  const fake: FakeBox = { server: createServer(), port: 0, open: new Set(), broken: new Set(), hangsUp: false, opensBroken: 0, closeMs: 0, runMs: 0, failing: false, asleep: false, full: false, startingFor: 0, openMs: 0, calls: [], ran: [], keys: new Set(), heard: [], viewers: new Set() };
  const viewers = new WebSocketServer({ noServer: true });
  const server = fake.server;
  server.on("request", (req, res) => {
    fake.calls.push(`${req.method} ${req.url}`);
    fake.keys.add(String(req.headers.authorization));
    if (fake.failing) { res.writeHead(500, { "content-type": "application/json" }); res.end("{}"); return; }
    if (req.method === "GET" && req.url === "/v1/box") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ box: null, maxDesktops: 6, perBox: 20, shards: [{ shard: 0, dogs: 3, status: { box: { uptimeMs: 1 }, desktops: [...fake.open].map((dog, display) => ({ dog, display, viewerPort: 6100 + display, openedAt: 1, idleMs: 0, restarts: fake.broken.has(dog) ? 5 : 0 })) } }] }));
      return;
    }
    const opens = /^\/v1\/box\/desktops\/([\w-]+)$/.exec(req.url ?? "");
    if (req.method === "POST" && opens) {
      const answer = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (fake.startingFor > 0) { fake.startingFor -= 1; answer(503, { error: { code: "box_starting", message: "The personal box is starting; try again in a few seconds." } }); return; }
      if (fake.full && !fake.open.has(opens[1]!)) { answer(429, { error: { code: "box_full", message: "The box already shows 6 desktops." } }); return; }
      setTimeout(() => {
        if (!fake.open.has(opens[1]!) && fake.opensBroken > 0) { fake.opensBroken -= 1; fake.broken.add(opens[1]!); }
        fake.open.add(opens[1]!);
        answer(200, { desktop: { dog: opens[1], display: 11, restarts: fake.broken.has(opens[1]!) ? 1 : 0 }, profile: "present" });
      }, fake.openMs);
      return;
    }
    if (req.method === "DELETE" && opens) {
      fake.open.delete(opens[1]!);
      setTimeout(() => {
        fake.broken.delete(opens[1]!);
        fake.calls.push(`CLOSED ${opens[1]}`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ closed: true }));
      }, fake.closeMs);
      return;
    }
    const runs = /^\/v1\/box\/desktops\/([\w-]+)\/run$/.exec(req.url ?? "");
    if (req.method === "POST" && runs) {
      let text = "";
      req.on("data", (chunk) => { text += chunk; });
      req.on("end", () => {
        fake.ran.push({ dog: runs[1]!, command: String((JSON.parse(text) as { command: unknown }).command) });
        setTimeout(() => {
          fake.calls.push(`RAN ${runs[1]}`);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, exitCode: 0, stdout: "", stderr: "" }));
        }, fake.runMs);
      });
      return;
    }
    const shot = /^\/v1\/box\/desktops\/([\w-]+)\/screenshot$/.exec(req.url ?? "");
    if (req.method === "GET" && shot) {
      if (fake.asleep) { res.writeHead(503, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { code: "box_starting" } })); return; }
      if (!fake.open.has(shot[1]!)) { res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { code: "no_desktop" } })); return; }
      if (fake.shotRefused) { res.writeHead(503, { "content-type": "application/json" }); res.end(JSON.stringify({ error: fake.shotRefused })); return; }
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
    const broken = fake.broken.has(viewer?.[1] ?? "");
    if (!viewer || !fake.open.has(viewer[1]!) || (broken && !fake.hangsUp)) { socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n"); return; }
    viewers.handleUpgrade(req, socket, head, (ws) => {
      if (broken) { ws.close(1000); return; }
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
    timing: { waitMs: 3_000, openMs: 3_000, retryMs: 10, settleMs: 10, ...timing },
    room: { make: async () => makeRoom ? makeRoom() : false },
    pressed: (dog) => { pressed.push(dog); },
    tidy: async (dog, moment) => {
      await tidyGate;
      tidied.push(`${dog} ${moment} after ${box.calls.filter((line) => line === `RAN ${dog}`).length}`);
    },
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
  makeRoom = undefined;
  tidied = [];
  tidyGate = undefined;
  pressed = [];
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

  it("brings the browser up front for whoever opens the screen, so there is always something to use and typing works before any tap", async () => {
    expect((await call("POST", `/api/bots/${DOG}/computer/join`)).status).toBe(200);
    await until(() => box.ran.length === 1);
    expect(box.ran).toEqual([{ dog: DOG, command: SHOW_BROWSER }]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((await call("POST", `/api/bots/${DOG}/computer/join`)).status).toBe(200);
    await until(() => box.ran.length === 2);
    expect(opens()).toBe(1);
  });

  it("looks after the browser once a press settles, so closing or minimising it never leaves a black screen", async () => {
    box.open.add(DOG);
    const view = await viewer(String((await call("POST", `/api/bots/${DOG}/computer/join`)).body.joinUrl));
    await until(() => view.got.length > 0 && box.ran.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 30));

    const hover = Buffer.from([5, 0, 0, 10, 0, 10]);
    const press = Buffer.from([5, 1, 0, 10, 0, 10]);
    view.ws.send(hover);
    await until(() => box.heard.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(box.ran).toHaveLength(1);

    for (const message of [press, hover, press, hover]) view.ws.send(message);
    await until(() => box.ran.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(box.ran).toHaveLength(2);

    view.ws.send(Buffer.from([4, 1, 0, 0, 0, 0, 0xff, 0x0d]));
    await until(() => box.ran.length === 3);
    expect(box.heard).toHaveLength(6);
  });

  it("closes a screen that opened without its display all the way, and opens it again before handing it over", async () => {
    box.opensBroken = 1;
    box.closeMs = 60;
    expect((await call("POST", `/api/bots/${DOG}/computer/join`)).status).toBe(200);
    expect(box.calls.filter((line) => /^(POST|DELETE|CLOSED) (\/v1\/box\/desktops\/)?[\w-]+$/.test(line))).toEqual([
      `POST /v1/box/desktops/${DOG}`, `DELETE /v1/box/desktops/${DOG}`, `CLOSED ${DOG}`, `POST /v1/box/desktops/${DOG}`,
    ]);
    expect(box.broken.has(DOG)).toBe(false);
  });

  it.each([["refuses the viewer", false], ["hangs up before any picture", true]])("replaces an open screen that %s, and gives up after one new screen", async (_, hangsUp) => {
    box.hangsUp = hangsUp;
    box.open.add(DOG);
    box.broken.add(DOG);
    const joinUrl = String((await call("POST", `/api/bots/${DOG}/computer/join`)).body.joinUrl);
    const view = await viewer(joinUrl);
    await until(() => view.got.length > 0);
    expect(box.calls.filter((line) => line.startsWith("DELETE"))).toHaveLength(1);
    expect(opens()).toBe(1);
    view.ws.close();
    await view.closed;

    box.broken.add(DOG);
    box.opensBroken = 5;
    const again = await viewer(joinUrl);
    expect(await again.closed).toBe(1011);
    expect(box.calls.filter((line) => line.startsWith("DELETE"))).toHaveLength(2);
  });

  it("waits for its own browser check before it replaces a screen, and starts none until the new one is open", async () => {
    box.open.add(DOG);
    box.broken.add(DOG);
    box.runMs = 120;
    box.closeMs = 40;
    const view = await viewer(String((await call("POST", `/api/bots/${DOG}/computer/join`)).body.joinUrl));
    await until(() => view.got.length > 0);
    await until(() => box.calls.filter((line) => line === `RAN ${DOG}`).length >= 2);
    const steps = box.calls.filter((line) => line.includes(DOG) && !line.startsWith("UPGRADE"));
    const running = `POST /v1/box/desktops/${DOG}/run`;
    const closing = steps.indexOf(`DELETE /v1/box/desktops/${DOG}`);
    const opened = steps.indexOf(`POST /v1/box/desktops/${DOG}`);
    expect(steps.slice(0, closing).filter((line) => line === running)).toHaveLength(steps.slice(0, closing).filter((line) => line === `RAN ${DOG}`).length);
    expect(steps.slice(closing, opened)).toEqual([`DELETE /v1/box/desktops/${DOG}`, `CLOSED ${DOG}`]);
    expect(steps.slice(opened)).toEqual([`POST /v1/box/desktops/${DOG}`, running, `RAN ${DOG}`]);
  });

  it("has the browser's tabs tidied once it is up, for a screen it opened and for one that was open already", async () => {
    box.runMs = 60;
    expect((await call("POST", `/api/bots/${DOG}/computer/join`)).status).toBe(200);
    expect(tidied).toEqual([]);
    await until(() => tidied.length === 1);
    expect((await call("POST", `/api/bots/${DOG}/computer/join`)).status).toBe(200);
    await until(() => tidied.length === 2);
    expect(tidied).toEqual([`${DOG} opened after 1`, `${DOG} joined after 2`]);
    expect(await screens.isOpen(DOG)).toBe(true);
    box.open.delete(DOG);
    expect(await screens.isOpen(DOG)).toBe(false);
  });

  it("knows when somebody is using the screen, not just watching it, and has it tidied when they leave", async () => {
    box.open.add(DOG);
    const joinUrl = String((await call("POST", `/api/bots/${DOG}/computer/join`)).body.joinUrl);
    await until(() => tidied.length === 1);
    const watching = await viewer(joinUrl);
    await until(() => watching.got.length > 0);
    watching.ws.send(Buffer.from([5, 0, 0, 10, 0, 10]));
    await until(() => box.heard.length === 1);
    expect([screens.using(DOG), screens.presses(DOG)]).toEqual([false, 0]);
    watching.ws.close();
    await until(() => !screens.watching(DOG));
    expect(tidied).toHaveLength(1);

    const using = await viewer(joinUrl);
    await until(() => using.got.length > 0);
    for (const message of [Buffer.from([5, 1, 0, 10, 0, 10]), Buffer.from([5, 0, 0, 10, 0, 10]), Buffer.from([4, 1, 0, 0, 0, 0, 0xff, 0x0d])]) using.ws.send(message);
    await until(() => box.heard.length === 4);
    expect([screens.using(DOG), screens.presses(DOG)]).toEqual([true, 2]);
    expect(pressed).toEqual([DOG, DOG]);
    expect(tidied).toHaveLength(1);
    using.ws.close();
    await until(() => tidied.length === 2);
    expect(tidied[1]).toMatch(`${DOG} left`);
    expect([screens.using(DOG), screens.presses(DOG)]).toEqual([false, 2]);
  });

  it("knows which dogs somebody is watching", async () => {
    box.open.add(DOG);
    expect(screens.watching(DOG)).toBe(false);
    const view = await viewer(String((await call("POST", `/api/bots/${DOG}/computer/join`)).body.joinUrl));
    expect(screens.watching(DOG)).toBe(true);
    expect(screens.watching("bbbc74dc-af4a-4d39-b438-75c65ad534bc")).toBe(false);
    view.ws.close();
    await until(() => !screens.watching(DOG));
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
    expect(BOX_FULL_WORDS).toBe("All the cloud computer's screens are in use right now. Try again in a few minutes.");
    for (const op of ["join", "provision"]) expect(await call("POST", `/api/bots/${DOG}/computer/${op}`)).toEqual({ status: 503, body: { error: BOX_FULL_WORDS, code: BOX_FULL } });
    box.full = false;
    expect((await call("POST", `/api/bots/${DOG}/computer/join`)).status).toBe(200);
  });

  it("opens on a full cloud computer once another dog's unused screen has made room", async () => {
    box.full = true;
    let asked = 0;
    makeRoom = async () => { asked += 1; box.full = asked < 2; return true; };
    expect((await call("POST", `/api/bots/${DOG}/computer/join`)).status).toBe(200);
    expect(asked).toBe(2);
    expect(opens()).toBe(3);
  });

  it("stops asking for room when somebody else keeps taking it", async () => {
    box.full = true;
    let asked = 0;
    makeRoom = async () => { asked += 1; return true; };
    expect(await call("POST", `/api/bots/${DOG}/computer/join`)).toEqual({ status: 503, body: { error: BOX_FULL_WORDS, code: BOX_FULL } });
    expect(asked).toBe(4);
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

  it("takes the picture of a screen that just opened once its tabs are tidied, and does not wait for ever", async () => {
    await stopApp();
    await startApp({ tidyMs: 400 });
    const pictures = () => box.calls.filter((line) => line.endsWith("/screenshot")).length;
    let tidy = () => {};
    tidyGate = new Promise((resolve) => { tidy = resolve; });
    expect((await call("POST", `/api/bots/${DOG}/computer/provision`)).body).toEqual({ ready: true, place: "box" });
    const picture = call("POST", `/api/bots/${DOG}/computer/screenshot`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(pictures()).toBe(0);
    tidy();
    expect((await picture).status).toBe(200);
    expect(tidied).toHaveLength(1);
    expect(pictures()).toBe(1);

    tidyGate = new Promise(() => {});
    await call("POST", `/api/bots/${DOG}/computer/join`);
    const asked = Date.now();
    expect((await call("POST", `/api/bots/${DOG}/computer/screenshot`)).status).toBe(200);
    expect(Date.now() - asked).toBeGreaterThanOrEqual(350);
    expect(tidied).toHaveLength(1);
  });

  it("knows which of its dogs' screens are open right now", async () => {
    box.open.add(DOG);
    box.open.add("bbbc74dc-af4a-4d39-b438-75c65ad534bc");
    expect(await screens.openNow()).toEqual([DOG]);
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
    expect(await call("GET", `${new URL(joinUrl).pathname}status`, "none")).toEqual({ status: 200, body: { state: "error", problem: BOX_FULL_WORDS } });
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

  it("says what failed when the picture of an open screen cannot be taken, rather than that it is closed", async () => {
    box.open.add(DOG);
    for (const refused of [{ code: "no_screenshot", message: "The desktop could not be captured." }, { code: "box_unresponsive", message: "The computer did not say how much room its disk has." }]) {
      box.shotRefused = refused;
      expect(await call("POST", `/api/bots/${DOG}/computer/screenshot`)).toEqual({ status: 502, body: { error: `The picture of Ziggy's screen could not be taken. ${refused.message}` } });
    }
  });

  it("keeps other dogs on their own computers", () => {
    expect(screens.onBox(DOG)).toBe(true);
    expect(screens.onBox("bbbc74dc-af4a-4d39-b438-75c65ad534bc")).toBe(false);
  });
});
