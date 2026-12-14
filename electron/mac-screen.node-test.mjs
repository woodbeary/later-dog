import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { createMacScreen, SCREEN_PATH, screenSharingOn } from "./mac-screen.mjs";

const GRANT = "4f0e2b8a-3c1d-4e5f-8a9b-0c1d2e3f4a5b";
const SECRET = "b".repeat(64);

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function fakeScreenSharing(banner = "RFB 003.889\n") {
  const heard = [];
  const server = net.createServer(socket => {
    socket.write(banner);
    socket.on("data", chunk => { heard.push(Buffer.from(chunk)); socket.write(Buffer.concat([Buffer.from("echo:"), chunk])); });
    socket.on("error", () => {});
  });
  const port = await listen(server);
  return { port, heard, close: () => new Promise(resolve => { server.close(resolve); }) };
}

async function quietPort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise(resolve => { server.close(resolve); });
  return port;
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

test("a lent Mac keeps one line to its Cloud, signed as itself, and says whether Screen Sharing is on", async t => {
  const sharing = await fakeScreenSharing();
  const home = await fakeHome();
  const screen = createMacScreen({ port: sharing.port, headers: async () => ({ authorization: "Bearer laterdog_sess_mac" }), user: () => "jo" });
  t.after(async () => { screen.stop(); await home.close(); await sharing.close(); });
  screen.start({ origin: home.origin, grantId: GRANT, secret: SECRET, live: () => true });
  const line = await until(() => home.lines[0]);
  assert.equal(line.req.url, `${SCREEN_PATH}${GRANT}/relay`);
  assert.equal(line.req.headers["x-laterdog-computer-secret"], SECRET);
  assert.equal(line.req.headers.authorization, "Bearer laterdog_sess_mac");
  assert.equal(line.req.headers.origin, home.origin);
  assert.deepEqual(await until(() => said(line, "hello")), { t: "hello", user: "jo", screen: true });
  assert.equal(screen.connected(), true);
  line.ws.send(JSON.stringify({ t: "probe" }));
  assert.deepEqual(await until(() => said(line, "state")), { t: "state", screen: true });
  screen.stop();
  await line.closed;
  assert.equal(home.lines.length, 1);
});

test("opening the screen connects to Screen Sharing on this Mac only then, carries its bytes both ways and waits again", async t => {
  const sharing = await fakeScreenSharing();
  const home = await fakeHome();
  const screen = createMacScreen({ port: sharing.port, user: () => "jo" });
  t.after(async () => { screen.stop(); await home.close(); await sharing.close(); });
  screen.start({ origin: home.origin, grantId: GRANT, secret: SECRET, live: () => true });
  const line = await until(() => home.lines[0]);
  await until(() => said(line, "hello"));
  assert.equal(sharing.heard.length, 0);
  line.ws.send(JSON.stringify({ t: "open" }));
  await until(() => said(line, "opened"));
  await until(() => line.bytes.length > 0);
  assert.equal(Buffer.concat(line.bytes).toString(), "RFB 003.889\n");
  line.ws.send(Buffer.from("RFB 003.008\n"));
  await until(() => Buffer.concat(line.bytes).toString().includes("echo:"));
  assert.equal(Buffer.concat(sharing.heard).toString(), "RFB 003.008\n");
  const next = await until(() => home.lines[1]);
  assert.deepEqual(await until(() => said(next, "hello")), { t: "hello", user: "jo", screen: true });
  assert.equal(screen.viewing(), 1);
  line.ws.close();
  await until(() => screen.viewing() === 0);
});

test("with Screen Sharing off the Mac says so and opens nothing", async t => {
  const port = await quietPort();
  const home = await fakeHome();
  const screen = createMacScreen({ port, user: () => "jo" });
  t.after(async () => { screen.stop(); await home.close(); });
  screen.start({ origin: home.origin, grantId: GRANT, secret: SECRET, live: () => true });
  const line = await until(() => home.lines[0]);
  assert.deepEqual(await until(() => said(line, "hello")), { t: "hello", user: "jo", screen: false });
  line.ws.send(JSON.stringify({ t: "open" }));
  assert.deepEqual(await until(() => said(line, "refused")), { t: "refused", screen: false });
  await line.closed;
});

test("a Mac that stopped lending refuses to open its screen", async t => {
  const sharing = await fakeScreenSharing();
  const home = await fakeHome();
  let lent = true;
  const screen = createMacScreen({ port: sharing.port, user: () => "jo" });
  t.after(async () => { screen.stop(); await home.close(); await sharing.close(); });
  screen.start({ origin: home.origin, grantId: GRANT, secret: SECRET, live: () => lent });
  const line = await until(() => home.lines[0]);
  await until(() => said(line, "hello"));
  lent = false;
  line.ws.send(JSON.stringify({ t: "open" }));
  assert.deepEqual(await until(() => said(line, "refused")), { t: "refused", screen: true });
  await line.closed;
  await delay(50);
  assert.equal(sharing.heard.length, 0);
  assert.equal(home.lines.length, 1);
});

test("the line comes back after the Cloud drops it, and stopping ends every open screen", async t => {
  const sharing = await fakeScreenSharing();
  const home = await fakeHome();
  const screen = createMacScreen({ port: sharing.port, user: () => "jo", retryMs: [20, 20] });
  t.after(async () => { screen.stop(); await home.close(); await sharing.close(); });
  screen.start({ origin: home.origin, grantId: GRANT, secret: SECRET, live: () => true });
  const first = await until(() => home.lines[0]);
  await until(() => said(first, "hello"));
  first.ws.terminate();
  const second = await until(() => home.lines[1]);
  await until(() => said(second, "hello"));
  second.ws.send(JSON.stringify({ t: "open" }));
  await until(() => said(second, "opened"));
  await until(() => screen.viewing() === 1);
  screen.stop();
  await second.closed;
  assert.equal(screen.viewing(), 0);
  assert.equal(screen.connected(), false);
});

test("a Mac that wakes from sleep dials a fresh line and ends the screens it had open, since a line from before sleep can be dead without saying so", async t => {
  const sharing = await fakeScreenSharing();
  const home = await fakeHome();
  let slept = 0;
  const screen = createMacScreen({ port: sharing.port, user: () => "jo", now: () => Date.now() + slept, wakeCheckMs: 20, sleptAfterMs: 1000 });
  t.after(async () => { screen.stop(); await home.close(); await sharing.close(); });
  screen.start({ origin: home.origin, grantId: GRANT, secret: SECRET, live: () => true });
  const before = await until(() => home.lines[0]);
  await until(() => said(before, "hello"));
  before.ws.send(JSON.stringify({ t: "open" }));
  await until(() => screen.viewing() === 1);
  const standing = await until(() => home.lines[1]);
  await until(() => said(standing, "hello"));
  await delay(100);
  assert.equal(home.lines.length, 2);
  slept = 60_000;
  const woke = await until(() => home.lines[2]);
  assert.deepEqual(await until(() => said(woke, "hello")), { t: "hello", user: "jo", screen: true });
  await standing.closed;
  await before.closed;
  assert.equal(screen.viewing(), 0);
  assert.equal(screen.connected(), true);
  await delay(100);
  assert.equal(home.lines.length, 3);
});

test("only a real Screen Sharing answer counts as on", async t => {
  const sharing = await fakeScreenSharing();
  const other = await fakeScreenSharing("HTTP/1.1 400 Bad Request\r\n\r\n");
  t.after(async () => { await sharing.close(); await other.close(); });
  assert.equal(await screenSharingOn({ port: sharing.port }), true);
  assert.equal(await screenSharingOn({ port: other.port }), false);
  assert.equal(await screenSharingOn({ port: await quietPort() }), false);
});
