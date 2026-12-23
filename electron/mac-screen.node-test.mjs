import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { createMacScreen, SCREEN_PATH } from "./mac-screen.mjs";

const GRANT = "4f0e2b8a-3c1d-4e5f-8a9b-0c1d2e3f4a5b";
const SECRET = "b".repeat(64);
const READY = Object.freeze({ screen: true, need: null, app: "later.dog" });

function fakeEngine(readiness = READY) {
  const engine = {
    heard: [],
    streams: [],
    asked: 0,
    readiness,
    ready: async () => engine.readiness,
    requestAccess: async () => { engine.asked += 1; },
    connect() {
      const stream = new EventEmitter();
      stream.ended = false;
      stream.write = chunk => {
        engine.heard.push(Buffer.from(chunk));
        stream.emit("data", Buffer.concat([Buffer.from("echo:"), chunk]));
      };
      stream.destroy = () => {
        if (stream.ended) return;
        stream.ended = true;
        stream.emit("close", "done");
      };
      engine.streams.push(stream);
      process.nextTick(() => {
        stream.emit("connect");
        stream.emit("data", Buffer.from("RFB 003.008\n"));
      });
      return stream;
    },
  };
  return engine;
}

async function fakeHome() {
  const lines = [];
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  server.on("connection", (ws, req) => {
    const line = { ws, req, said: [], bytes: [], closed: once(ws, "close") };
    ws.on("message", (data, binary) => {
      if (binary) line.bytes.push(Buffer.from(data));
      else line.said.push(JSON.parse(data.toString()));
    });
    lines.push(line);
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    lines,
    close: () => new Promise(resolve => { for (const client of server.clients) client.terminate(); server.close(resolve); }),
  };
}

async function until(check, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error("timed out");
    await delay(10);
  }
}

const said = (line, t) => line.said.find(entry => entry.t === t);

test("a lent Mac keeps one line to its Cloud, signed as itself, and says whether its screen is ready", async t => {
  const engine = fakeEngine();
  const home = await fakeHome();
  const screen = createMacScreen({ engine, headers: async () => ({ authorization: "Bearer laterdog_sess_mac" }) });
  t.after(async () => { screen.stop(); await home.close(); });
  screen.start({ origin: home.origin, grantId: GRANT, secret: SECRET, live: () => true });
  const line = await until(() => home.lines[0]);
  assert.equal(line.req.url, `${SCREEN_PATH}${GRANT}/relay`);
  assert.equal(line.req.headers["x-laterdog-computer-secret"], SECRET);
  assert.equal(line.req.headers.authorization, "Bearer laterdog_sess_mac");
  assert.equal(line.req.headers.origin, home.origin);
  assert.deepEqual(await until(() => said(line, "hello")), { t: "hello", engine: 1, screen: true, need: null, app: "later.dog" });
  assert.equal(screen.connected(), true);
  engine.readiness = { screen: false, need: "locked", app: "later.dog" };
  line.ws.send(JSON.stringify({ t: "probe" }));
  assert.deepEqual(await until(() => said(line, "state")), { t: "state", screen: false, need: "locked", app: "later.dog" });
  screen.stop();
  await line.closed;
  assert.equal(home.lines.length, 1);
});

test("opening the screen starts later.dog's own stream only then, carries its bytes both ways and waits again", async t => {
  const engine = fakeEngine();
  const home = await fakeHome();
  const screen = createMacScreen({ engine });
  t.after(async () => { screen.stop(); await home.close(); });
  screen.start({ origin: home.origin, grantId: GRANT, secret: SECRET, live: () => true });
  const line = await until(() => home.lines[0]);
  await until(() => said(line, "hello"));
  assert.equal(engine.streams.length, 0);
  line.ws.send(JSON.stringify({ t: "open" }));
  await until(() => said(line, "opened"));
  await until(() => line.bytes.length > 0);
  assert.equal(Buffer.concat(line.bytes).toString(), "RFB 003.008\n");
  assert.equal(screen.viewers().length, 0, "an open screen nobody has spoken on is not a person watching");
  line.ws.send(Buffer.from("RFB 003.008\n"));
  await until(() => Buffer.concat(line.bytes).toString().includes("echo:"));
  assert.equal(Buffer.concat(engine.heard).toString(), "RFB 003.008\n");
  const next = await until(() => home.lines[1]);
  assert.deepEqual(await until(() => said(next, "hello")), { t: "hello", engine: 1, ...READY });
  assert.equal(screen.viewers().length, 1);
  line.ws.close();
  await until(() => screen.viewers().length === 0);
  assert.equal(engine.streams[0].ended, true);
});

test("a Mac without permission to show its screen says what it needs, opens nothing and has macOS ask once", async t => {
  const engine = fakeEngine({ screen: false, need: "screen", app: "later.dog" });
  const home = await fakeHome();
  const screen = createMacScreen({ engine });
  t.after(async () => { screen.stop(); await home.close(); });
  screen.start({ origin: home.origin, grantId: GRANT, secret: SECRET, live: () => true });
  const line = await until(() => home.lines[0]);
  assert.deepEqual(await until(() => said(line, "hello")), { t: "hello", engine: 1, screen: false, need: "screen", app: "later.dog" });
  line.ws.send(JSON.stringify({ t: "open" }));
  assert.deepEqual(await until(() => said(line, "refused")), { t: "refused", screen: false, need: "screen", app: "later.dog" });
  await line.closed;
  assert.equal(engine.streams.length, 0);
  assert.equal(engine.asked, 1);
  const next = await until(() => home.lines[1]);
  await until(() => said(next, "hello"));
  next.ws.send(JSON.stringify({ t: "open" }));
  await until(() => said(next, "refused"));
  assert.equal(engine.asked, 1);
});

test("a locked Mac asks macOS for nothing, since no permission is missing", async t => {
  const engine = fakeEngine({ screen: false, need: "locked", app: "later.dog" });
  const home = await fakeHome();
  const screen = createMacScreen({ engine });
  t.after(async () => { screen.stop(); await home.close(); });
  screen.start({ origin: home.origin, grantId: GRANT, secret: SECRET, live: () => true });
  const line = await until(() => home.lines[0]);
  await until(() => said(line, "hello"));
  line.ws.send(JSON.stringify({ t: "open" }));
  assert.deepEqual(await until(() => said(line, "refused")), { t: "refused", screen: false, need: "locked", app: "later.dog" });
  await line.closed;
  assert.equal(engine.asked, 0);
});

test("a screen that stops while open says why before it closes", async t => {
  const engine = fakeEngine();
  const home = await fakeHome();
  const screen = createMacScreen({ engine });
  t.after(async () => { screen.stop(); await home.close(); });
  screen.start({ origin: home.origin, grantId: GRANT, secret: SECRET, live: () => true });
  const line = await until(() => home.lines[0]);
  await until(() => said(line, "hello"));
  line.ws.send(JSON.stringify({ t: "open" }));
  await until(() => said(line, "opened"));
  engine.readiness = { screen: false, need: "locked", app: "later.dog" };
  engine.streams[0].emit("close", "This Mac locked");
  assert.deepEqual(await until(() => said(line, "refused")), { t: "refused", screen: false, need: "locked", app: "later.dog" });
  await line.closed;
  await until(() => screen.viewers().length === 0);
});

test("a Mac that stopped lending refuses to open its screen", async t => {
  const engine = fakeEngine();
  const home = await fakeHome();
  let lent = true;
  const screen = createMacScreen({ engine });
  t.after(async () => { screen.stop(); await home.close(); });
  screen.start({ origin: home.origin, grantId: GRANT, secret: SECRET, live: () => lent });
  const line = await until(() => home.lines[0]);
  await until(() => said(line, "hello"));
  lent = false;
  line.ws.send(JSON.stringify({ t: "open" }));
  assert.deepEqual(await until(() => said(line, "refused")), { t: "refused", screen: true, need: null });
  await line.closed;
  await delay(50);
  assert.equal(engine.streams.length, 0);
  assert.equal(home.lines.length, 1);
});

test("the line comes back after the Cloud drops it, and stopping ends every open screen", async t => {
  const engine = fakeEngine();
  const home = await fakeHome();
  const screen = createMacScreen({ engine, retryMs: [20, 20] });
  t.after(async () => { screen.stop(); await home.close(); });
  screen.start({ origin: home.origin, grantId: GRANT, secret: SECRET, live: () => true });
  const first = await until(() => home.lines[0]);
  await until(() => said(first, "hello"));
  first.ws.terminate();
  const second = await until(() => home.lines[1]);
  await until(() => said(second, "hello"));
  second.ws.send(JSON.stringify({ t: "open" }));
  await until(() => said(second, "opened"));
  second.ws.send(Buffer.from("RFB 003.008\n"));
  await until(() => screen.viewers().length === 1);
  screen.stop();
  await second.closed;
  assert.equal(screen.viewers().length, 0);
  assert.equal(screen.connected(), false);
  assert.equal(engine.streams[0].ended, true);
});

test("a Mac that wakes from sleep dials a fresh line and ends the screens it had open, since a line from before sleep can be dead without saying so", async t => {
  const engine = fakeEngine();
  const home = await fakeHome();
  let slept = 0;
  const screen = createMacScreen({ engine, now: () => Date.now() + slept, wakeCheckMs: 20, sleptAfterMs: 1000 });
  t.after(async () => { screen.stop(); await home.close(); });
  screen.start({ origin: home.origin, grantId: GRANT, secret: SECRET, live: () => true });
  const before = await until(() => home.lines[0]);
  await until(() => said(before, "hello"));
  before.ws.send(JSON.stringify({ t: "open" }));
  await until(() => said(before, "opened"));
  before.ws.send(Buffer.from("RFB 003.008\n"));
  await until(() => screen.viewers().length === 1);
  const standing = await until(() => home.lines[1]);
  await until(() => said(standing, "hello"));
  await delay(100);
  assert.equal(home.lines.length, 2);
  slept = 60_000;
  const woke = await until(() => home.lines[2]);
  assert.deepEqual(await until(() => said(woke, "hello")), { t: "hello", engine: 1, ...READY });
  await standing.closed;
  await before.closed;
  assert.equal(screen.viewers().length, 0);
  assert.equal(screen.connected(), true);
  await delay(100);
  assert.equal(home.lines.length, 3);
});

async function openViewer(home, index, open = {}) {
  const line = await until(() => home.lines[index]);
  await until(() => said(line, "hello"));
  line.ws.send(JSON.stringify({ t: "open", ...open }));
  await until(() => said(line, "opened"));
  return line;
}
const speak = line => line.ws.send(Buffer.from("RFB 003.008\n"));

test("a viewer is listed once it speaks, under the name the Cloud gave, and counts as controlling only while its input arrives", async t => {
  const engine = fakeEngine();
  const home = await fakeHome();
  const screen = createMacScreen({ engine, calmMs: 150 });
  const heard = [];
  screen.watch(() => heard.push(screen.viewers()));
  t.after(async () => { screen.stop(); await home.close(); });
  screen.start({ origin: home.origin, grantId: GRANT, secret: SECRET, live: () => true });
  const phone = await openViewer(home, 0, { by: "later.dog for\u0007 iPhone\u202e" });
  assert.deepEqual(screen.viewers(), [], "the Cloud asking is not a person watching");
  speak(phone);
  await until(() => screen.viewers().length === 1);
  assert.deepEqual(heard.at(-1), [{ by: "later.dog for iPhone", controlling: false }]);
  engine.streams[0].emit("input");
  assert.deepEqual(heard.at(-1), [{ by: "later.dog for iPhone", controlling: true }]);
  const changes = heard.length;
  engine.streams[0].emit("input");
  assert.equal(heard.length, changes, "more input while controlling is no news");
  await until(() => screen.viewers()[0].controlling === false);
  assert.deepEqual(heard.at(-1), [{ by: "later.dog for iPhone", controlling: false }]);
  const unnamed = await openViewer(home, 1);
  speak(unnamed);
  await until(() => screen.viewers().length === 2);
  assert.equal(screen.viewers()[1].by, "One of your devices");
  phone.ws.close();
  unnamed.ws.close();
  await until(() => screen.viewers().length === 0);
  assert.deepEqual(heard.at(-1), []);
});

test("turning screen sharing off ends every screen saying why, refuses the next one without asking macOS, and turning it on says the Mac is ready again", async t => {
  const engine = fakeEngine();
  const home = await fakeHome();
  const screen = createMacScreen({ engine });
  t.after(async () => { screen.stop(); await home.close(); });
  screen.start({ origin: home.origin, grantId: GRANT, secret: SECRET, live: () => true });
  const line = await openViewer(home, 0);
  speak(line);
  await until(() => screen.viewers().length === 1);
  const standing = await until(() => home.lines[1]);
  await until(() => said(standing, "hello"));
  screen.share(false);
  assert.deepEqual(screen.viewers(), []);
  assert.equal(engine.streams[0].ended, true);
  assert.deepEqual(await until(() => said(line, "refused")), { t: "refused", screen: false, need: "off" });
  await line.closed;
  assert.deepEqual(await until(() => said(standing, "state")), { t: "state", screen: false, need: "off" });
  standing.ws.send(JSON.stringify({ t: "open" }));
  assert.deepEqual(await until(() => said(standing, "refused")), { t: "refused", screen: false, need: "off" });
  await standing.closed;
  assert.equal(engine.streams.length, 1);
  assert.equal(engine.asked, 0);
  const next = await until(() => home.lines[2]);
  assert.deepEqual(await until(() => said(next, "hello")), { t: "hello", engine: 1, screen: false, need: "off" });
  screen.share(true);
  assert.deepEqual(await until(() => said(next, "state")), { t: "state", ...READY });
});
