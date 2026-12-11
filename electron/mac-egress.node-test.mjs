import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, randomBytes } from "node:crypto";
import net from "node:net";
import { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import {
  closeFrame, creditFrame, decodeFrame, encodeFrame, FRAME, HEADER_BYTES, MAX_PAYLOAD, MAX_STREAMS, MAX_STREAM_ID, openFrame, readClose, readCredit, readOpen,
  REFUSED, REPLACED, STREAM_WINDOW,
} from "./mac-egress-frames.mjs";
import { createMacEgress, egressUrl, onOwnNetwork, ownNetworks, publicAddress, RETRY_STEPS_MS, SETTLE_MS } from "./mac-egress.mjs";

const ORIGIN = "https://laterdog-u-fixture.fly.dev";
const GRANT = "4f0e2b8a-3c1d-4e5f-8a9b-0c1d2e3f4a5b";
const SECRET = "a".repeat(64);
const PUBLIC_V4 = "93.184.216.34";

function fakeSockets() {
  const made = [];
  class FakeSocket {
    constructor(url, init) {
      this.url = url; this.init = init; this.readyState = 0; this.sent = []; this.listeners = new Map(); this.binaryType = "blob";
      made.push(this);
    }
    addEventListener(type, listener) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
    emit(type, event = {}) { for (const listener of this.listeners.get(type) ?? []) listener(event); }
    open() { this.readyState = 1; this.emit("open"); }
    send(frame) { this.sent.push(Buffer.from(frame)); }
    close(code = 1005) {
      if (this.readyState === 3) return;
      this.readyState = 3; this.closedWith = code;
      queueMicrotask(() => this.emit("close", { code }));
    }
    hangUp(code) { this.readyState = 3; this.emit("close", { code }); }
    fail() { this.readyState = 3; this.emit("error"); this.emit("close", { code: 1006 }); }
    receive(frame) { this.emit("message", { data: frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) }); }
    frames() { return this.sent.map(bytes => decodeFrame(bytes)); }
  }
  return { FakeSocket, made };
}

function manualClock() {
  const timers = [];
  return {
    timers,
    setTimeout: (work, ms) => { const timer = { work, ms, done: false }; timers.push(timer); return timer; },
    clearTimeout: timer => { if (timer) timer.done = true; },
    waiting: () => timers.filter(timer => !timer.done),
    fire: () => { const next = timers.find(timer => !timer.done); assert.ok(next, "a timer is waiting"); next.done = true; next.work(); return next.ms; },
  };
}

const settle = () => new Promise(resolve => setImmediate(resolve));
const until = async (check, what, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await check()) return; await delay(5); }
  assert.fail(`timed out waiting for ${what}`);
};

function connectedDuplex() {
  const socket = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
  setImmediate(() => socket.emit("connect"));
  return socket;
}

async function openTunnel(options = {}) {
  const { FakeSocket, made } = fakeSockets();
  const dialed = [];
  const looked = [];
  const egress = createMacEgress({
    WebSocket: FakeSocket,
    cookie: async () => "laterdog_session=cookie-value",
    lookup: async host => { looked.push(host); if (!(host in (options.answers ?? {}))) throw new Error("ENOTFOUND"); return options.answers[host]; },
    dial: options.dial ?? (target => { dialed.push(target); return connectedDuplex(); }),
    ...(options.vetAddress ? { vetAddress: options.vetAddress } : {}),
    ...(options.networks ? { networks: options.networks } : {}),
    ...(options.ports ? { ports: options.ports } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  egress.start({ origin: ORIGIN, grantId: GRANT, secret: SECRET, live: options.live ?? (() => true) });
  await settle();
  const socket = made.at(-1);
  socket.open();
  return { egress, socket, made, dialed, looked };
}

const closeOf = (socket, stream) => socket.frames().find(frame => frame?.type === FRAME.CLOSE && frame.stream === stream);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

test("every frame survives a round trip through the shared codec", () => {
  const open = decodeFrame(openFrame(7, "example.com", 443));
  assert.deepEqual([open.type, open.stream, readOpen(open.payload)], [FRAME.OPEN, 7, { host: "example.com", port: 443 }]);
  const data = randomBytes(MAX_PAYLOAD);
  const decoded = decodeFrame(encodeFrame(FRAME.DATA, MAX_STREAM_ID, data));
  assert.deepEqual([decoded.type, decoded.stream], [FRAME.DATA, MAX_STREAM_ID]);
  assert.ok(decoded.payload.equals(data));
  assert.equal(readCredit(decodeFrame(creditFrame(3, STREAM_WINDOW)).payload), STREAM_WINDOW);
  assert.deepEqual(decodeFrame(encodeFrame(FRAME.OPENED, 3)), { type: FRAME.OPENED, stream: 3, payload: Buffer.alloc(0) });
  assert.equal(decodeFrame(encodeFrame(FRAME.END, 3)).type, FRAME.END);
  assert.deepEqual(readClose(decodeFrame(closeFrame(3)).payload), {});
  assert.deepEqual(readClose(decodeFrame(closeFrame(3, REFUSED)).payload), { error: REFUSED });
  assert.equal(readClose(decodeFrame(closeFrame(3, "x".repeat(5000))).payload).error.length, 200);
  assert.equal(decodeFrame(encodeFrame(FRAME.DATA, 9, Buffer.from("hi"))).payload.toString(), "hi");
  assert.equal(readOpen(decodeFrame(openFrame(1, "2606:4700::1111", 80)).payload).host, "2606:4700::1111");
});

test("the codec holds the limits: 64 KiB payloads, a 256 KiB window, 64 streams, u32 stream ids", () => {
  assert.deepEqual([MAX_PAYLOAD, STREAM_WINDOW, MAX_STREAMS, HEADER_BYTES], [64 * 1024, 256 * 1024, 64, 5]);
  assert.throws(() => encodeFrame(FRAME.DATA, 1, Buffer.alloc(MAX_PAYLOAD + 1)), RangeError);
  assert.throws(() => encodeFrame(FRAME.DATA, 0, Buffer.from("x")), RangeError);
  assert.throws(() => encodeFrame(FRAME.DATA, MAX_STREAM_ID + 1, Buffer.from("x")), RangeError);
  assert.throws(() => encodeFrame(99, 1), RangeError);
  assert.throws(() => creditFrame(1, 0), RangeError);
  assert.throws(() => creditFrame(1, STREAM_WINDOW + 1), RangeError);
  assert.throws(() => openFrame(1, "bad host", 443), RangeError);
  assert.throws(() => openFrame(1, "example.com", 0), RangeError);
  const oversize = Buffer.alloc(HEADER_BYTES + MAX_PAYLOAD + 1);
  oversize.writeUInt8(FRAME.DATA, 0); oversize.writeUInt32BE(1, 1);
  assert.equal(decodeFrame(oversize), null);
  const header = (type, stream, payload = Buffer.alloc(0)) => {
    const frame = Buffer.alloc(HEADER_BYTES + payload.length);
    frame.writeUInt8(type, 0); frame.writeUInt32BE(stream, 1); payload.copy(frame, HEADER_BYTES);
    return frame;
  };
  assert.equal(decodeFrame(Buffer.alloc(HEADER_BYTES - 1)), null);
  assert.equal(decodeFrame(header(0, 1)), null);
  assert.equal(decodeFrame(header(FRAME.OPENED, 0)), null);
  assert.equal(decodeFrame(header(FRAME.DATA, 1)), null, "a DATA frame carries bytes");
  assert.equal(decodeFrame(header(FRAME.END, 1, Buffer.from("x"))), null);
  assert.equal(decodeFrame(header(FRAME.CREDIT, 1, Buffer.from([0, 0, 0, 0]))), null);
  assert.equal(decodeFrame(header(FRAME.CREDIT, 1, Buffer.from([0, 4, 0, 1]))), null);
  assert.equal(decodeFrame(header(FRAME.CREDIT, 1, Buffer.from([0, 1]))), null);
  assert.equal(decodeFrame(header(FRAME.OPEN, 1, Buffer.from(JSON.stringify({ host: "example.com", port: 443, extra: 1 })))), null);
  assert.equal(decodeFrame(header(FRAME.OPEN, 1, Buffer.from(JSON.stringify({ host: "a b", port: 443 })))), null);
  assert.equal(decodeFrame(header(FRAME.OPEN, 1, Buffer.from(JSON.stringify({ host: "example.com", port: 70000 })))), null);
  assert.equal(decodeFrame(header(FRAME.OPEN, 1, Buffer.from("not json"))), null);
  assert.equal(decodeFrame(header(FRAME.CLOSE, 1, Buffer.from(JSON.stringify({ error: 5 })))), null);
});

test("only public addresses pass, including every IPv4-mapped and translated form of a private one", () => {
  for (const address of [
    "0.0.0.0", "0.1.2.3", "10.0.0.1", "100.64.0.1", "100.127.255.254", "127.0.0.1", "127.255.255.255", "169.254.169.254", "172.16.0.1", "172.31.255.255",
    "192.168.1.10", "192.0.0.8", "192.0.2.1", "198.18.0.1", "224.0.0.1", "239.255.255.250", "255.255.255.255",
    "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "fe80::1%en0", "ff02::1", "2001:db8::1", "64:ff9b::a00:1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "::ffff:192.168.0.1", "::ffff:0:10.0.0.1", "::127.0.0.1", "2002:a00:1::1",
    "not an address", "", "1.2.3", "localhost",
  ]) assert.equal(publicAddress(address), false, address);
  for (const address of [PUBLIC_V4, "8.8.8.8", "1.1.1.1", "100.128.0.1", "172.32.0.1", "2606:4700::1111", "2a00:1450:4001::200e", "::ffff:8.8.8.8", "64:ff9b::808:808"]) {
    assert.equal(publicAddress(address), true, address);
  }
});

const HOME_LAN = {
  lo0: [{ address: "127.0.0.1", cidr: "127.0.0.1/8", internal: true }, { address: "::1", cidr: "::1/128", internal: true }],
  en0: [
    { address: "192.168.1.20", cidr: "192.168.1.20/24", internal: false },
    { address: "2601:600:8a80:1234:aaaa:bbbb:cccc:dddd", cidr: "2601:600:8a80:1234:aaaa:bbbb:cccc:dddd/64", internal: false },
    { address: "fe80::1c2b:3a4d:5e6f:7081%en0", cidr: "fe80::1c2b:3a4d:5e6f:7081/64", internal: false },
  ],
  en5: [{ address: "81.2.69.170", cidr: "81.2.69.170/27", internal: false }],
};

test("the Mac's own networks count as its LAN even where their addresses are public: the IPv6 site around it and a public subnet it sits on", () => {
  const own = ownNetworks(HOME_LAN);
  for (const address of ["2601:600:8a80:1234::1", "2601:600:8a80:1234:aaaa:bbbb:cccc:dddd", "2601:600:8a80:5678::10", "81.2.69.161", "81.2.69.191", "::ffff:81.2.69.170"]) {
    assert.equal(publicAddress(address), true, `${address} looks public on its own`);
    assert.equal(onOwnNetwork(address, own), true, address);
  }
  for (const address of ["2601:600:8a81::1", "2606:4700::1111", "81.2.69.192", PUBLIC_V4, "127.0.0.2", "not an address"]) assert.equal(onOwnNetwork(address, own), false, address);
  assert.deepEqual(ownNetworks({}), []);
});

test("the Mac refuses a public name that points into its own networks, and dials only the answer outside them", async () => {
  const answers = {
    "router.example": [{ address: "2601:600:8a80:1234::1", family: 6 }],
    "neighbour.example": [{ address: "81.2.69.165", family: 4 }],
    "split.example": [{ address: "2601:600:8a80:9999::7", family: 6 }, { address: PUBLIC_V4, family: 4 }],
    "2601:600:8a80:1234::1": [{ address: "2601:600:8a80:1234::1", family: 6 }],
  };
  const { socket, dialed, egress } = await openTunnel({ answers, networks: () => ownNetworks(HOME_LAN) });
  socket.receive(openFrame(1, "router.example", 443));
  socket.receive(openFrame(2, "neighbour.example", 80));
  socket.receive(openFrame(3, "2601:600:8a80:1234::1", 443));
  socket.receive(openFrame(4, "split.example", 443));
  await until(() => [1, 2, 3].every(id => closeOf(socket, id)) && socket.frames().some(frame => frame.type === FRAME.OPENED && frame.stream === 4), "the refusals and the one open");
  for (const id of [1, 2, 3]) assert.deepEqual(readClose(closeOf(socket, id).payload), { error: REFUSED }, String(id));
  assert.deepEqual(dialed.map(target => [target.host, target.port]), [[PUBLIC_V4, 443]]);
  egress.stop();
});

test("the Mac refuses every destination when it cannot read its own networks", async () => {
  const { socket, dialed, egress } = await openTunnel({ answers: { "web.example": [{ address: PUBLIC_V4, family: 4 }] }, networks: () => { throw new Error("no interfaces"); } });
  socket.receive(openFrame(1, "web.example", 443));
  await until(() => closeOf(socket, 1), "the refusal");
  assert.deepEqual(readClose(closeOf(socket, 1).payload), { error: REFUSED });
  assert.deepEqual(dialed, []);
  egress.stop();
});

test("the tunnel goes to the home over TLS with the lending marks, the grant's secret and the session cookie", async () => {
  assert.equal(egressUrl(ORIGIN, GRANT), `wss://laterdog-u-fixture.fly.dev/api/egress/mac/${GRANT}`);
  assert.equal(egressUrl("http://127.0.0.1:8799/x?y=1", GRANT), `ws://127.0.0.1:8799/api/egress/mac/${GRANT}`);
  assert.throws(() => egressUrl("http://home.example", GRANT), /HTTPS/);
  const { socket, egress } = await openTunnel();
  assert.equal(socket.url, `wss://laterdog-u-fixture.fly.dev/api/egress/mac/${GRANT}`);
  assert.deepEqual(socket.init.headers, { origin: ORIGIN, "x-laterdog-lending": "1", "x-laterdog-computer-secret": SECRET, cookie: "laterdog_session=cookie-value" });
  assert.equal(socket.binaryType, "arraybuffer");
  assert.equal(egress.connected(), true);
  egress.stop();
  assert.equal(egress.connected(), false);
});

test("the Mac refuses private destinations after DNS and every port but 80 and 443, and never dials them", async () => {
  const answers = {
    "rebind.example": [{ address: "127.0.0.1", family: 4 }],
    "mapped.example": [{ address: "::ffff:127.0.0.1", family: 6 }],
    "lan.example": [{ address: "192.168.1.10", family: 4 }],
    "metadata.example": [{ address: "169.254.169.254", family: 4 }],
    "cgnat.example": [{ address: "100.64.0.1", family: 4 }],
    "unique-local.example": [{ address: "fd00::1", family: 6 }],
    "link-local.example": [{ address: "fe80::1", family: 6 }],
    "multicast.example": [{ address: "224.0.0.1", family: 4 }],
    "zero.example": [{ address: "0.0.0.0", family: 4 }],
    "unspecified.example": [{ address: "::", family: 6 }],
    "web.example": [{ address: PUBLIC_V4, family: 4 }],
  };
  const { socket, dialed, looked, egress } = await openTunnel({ answers });
  const names = Object.keys(answers).filter(name => name !== "web.example");
  names.forEach((name, index) => socket.receive(openFrame(index + 1, name, 443)));
  socket.receive(openFrame(100, "web.example", 22));
  socket.receive(openFrame(101, "web.example", 8443));
  socket.receive(openFrame(102, PUBLIC_V4, 25));
  await until(() => names.every((_, index) => closeOf(socket, index + 1)) && [100, 101, 102].every(id => closeOf(socket, id)), "every refusal");
  for (const id of [...names.map((_, index) => index + 1), 100, 101, 102]) assert.deepEqual(readClose(closeOf(socket, id).payload), { error: REFUSED }, String(id));
  assert.deepEqual(dialed, []);
  assert.ok(!looked.includes("web.example"), "a refused port is refused before DNS");
  assert.equal(egress.streams(), 0);
  egress.stop();
});

test("the Mac dials only the vetted public answer of a name that also resolves privately, and a name that does not resolve falls back", async () => {
  const answers = { "mixed.example": [{ address: "10.0.0.5", family: 4 }, { address: "::ffff:192.168.0.1", family: 6 }, { address: PUBLIC_V4, family: 4 }] };
  const { socket, dialed, egress } = await openTunnel({ answers });
  socket.receive(openFrame(1, "mixed.example", 443));
  await until(() => socket.frames().some(frame => frame.type === FRAME.OPENED && frame.stream === 1), "the stream to open");
  assert.deepEqual(dialed.map(target => [target.host, target.port]), [[PUBLIC_V4, 443]]);
  socket.receive(openFrame(2, "nowhere.example", 443));
  await until(() => closeOf(socket, 2), "the unresolved close");
  assert.deepEqual(readClose(closeOf(socket, 2).payload), { error: "unresolved" }, "not a refusal, so the home goes direct");
  egress.stop();
});

test("the Mac holds at most 64 streams and closes the tunnel on a frame that breaks the protocol", async () => {
  const pending = () => new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
  const answers = { "web.example": [{ address: PUBLIC_V4, family: 4 }] };
  const { socket, egress } = await openTunnel({ answers, dial: pending });
  for (let id = 1; id <= MAX_STREAMS; id++) socket.receive(openFrame(id, "web.example", 443));
  await until(() => egress.streams() === MAX_STREAMS, "64 streams");
  socket.receive(openFrame(MAX_STREAMS + 1, "web.example", 443));
  assert.deepEqual(readClose(closeOf(socket, MAX_STREAMS + 1).payload), { error: "busy" });
  socket.receive(openFrame(1, "web.example", 443));
  assert.equal(socket.closedWith, 1002, "an id already in use");
  assert.equal(egress.streams(), 0);
  egress.stop();

  const second = await openTunnel({ answers });
  second.socket.receive(Buffer.from([1, 2, 3]));
  assert.equal(second.socket.closedWith, 1002, "a frame too short to read");
  second.egress.stop();
});

test("the Mac sends no more than the window to a slow reader at the home, and resumes as credit returns", async t => {
  const body = randomBytes(2 * 1024 * 1024 + 17);
  const server = net.createServer(socket => { socket.end(body); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const { socket, egress } = await openTunnel({
    answers: { "local.example": [{ address: "127.0.0.1", family: 4 }] }, vetAddress: address => address === "127.0.0.1", ports: [port], dial: net.connect,
  });
  socket.receive(openFrame(1, "local.example", port));
  const dataBytes = () => socket.frames().filter(frame => frame.type === FRAME.DATA && frame.stream === 1).reduce((sum, frame) => sum + frame.payload.length, 0);
  await until(() => dataBytes() === STREAM_WINDOW, "a full window");
  await delay(150);
  assert.equal(dataBytes(), STREAM_WINDOW, "nothing past the window without credit");
  assert.ok(socket.frames().every(frame => frame.type !== FRAME.DATA || frame.payload.length <= MAX_PAYLOAD));
  socket.receive(creditFrame(1, 100_000));
  await until(() => dataBytes() === STREAM_WINDOW + 100_000, "exactly the credit given");
  await delay(100);
  assert.equal(dataBytes(), STREAM_WINDOW + 100_000);
  let credited = STREAM_WINDOW + 100_000;
  const sawEnd = () => socket.frames().some(frame => frame.type === FRAME.END && frame.stream === 1);
  while (!sawEnd()) {
    if (dataBytes() === credited) { socket.receive(creditFrame(1, STREAM_WINDOW)); credited += STREAM_WINDOW; }
    await delay(2);
  }
  socket.receive(encodeFrame(FRAME.END, 1));
  await until(() => closeOf(socket, 1), "the stream to close once both sides ended");
  const frames = socket.frames().filter(frame => frame.stream === 1);
  const received = Buffer.concat(frames.filter(frame => frame.type === FRAME.DATA).map(frame => frame.payload));
  assert.equal(sha(received), sha(body));
  const kinds = frames.map(frame => frame.type).filter(type => type !== FRAME.DATA);
  assert.deepEqual(kinds, [FRAME.OPENED, FRAME.END, FRAME.CLOSE]);
  assert.deepEqual(readClose(frames.at(-1).payload), {});
  egress.stop();
});

test("the Mac credits the home only for bytes it has handed to the destination, and refuses data past the window", async t => {
  const seen = [];
  let peer;
  const server = net.createServer(socket => { peer = socket; socket.on("data", chunk => seen.push(chunk)); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { peer?.destroy(); server.close(); });
  const port = server.address().port;
  const { socket, egress } = await openTunnel({
    answers: { "local.example": [{ address: "127.0.0.1", family: 4 }] }, vetAddress: address => address === "127.0.0.1", ports: [port], dial: net.connect,
  });
  socket.receive(openFrame(1, "local.example", port));
  await until(() => socket.frames().some(frame => frame.type === FRAME.OPENED), "the stream to open");
  const body = randomBytes(STREAM_WINDOW);
  for (let offset = 0; offset < body.length; offset += MAX_PAYLOAD) socket.receive(encodeFrame(FRAME.DATA, 1, body.subarray(offset, offset + MAX_PAYLOAD)));
  const credit = () => socket.frames().filter(frame => frame.type === FRAME.CREDIT).reduce((sum, frame) => sum + readCredit(frame.payload), 0);
  await until(() => credit() === STREAM_WINDOW, "credit for the whole window");
  await until(() => Buffer.concat(seen).length === body.length, "the bytes at the destination");
  assert.equal(sha(Buffer.concat(seen)), sha(body));
  for (let offset = 0; offset < body.length; offset += MAX_PAYLOAD) socket.receive(encodeFrame(FRAME.DATA, 1, body.subarray(offset, offset + MAX_PAYLOAD)));
  assert.equal(socket.closedWith, undefined, "a whole window is fine");
  socket.receive(encodeFrame(FRAME.DATA, 1, Buffer.from("x")));
  assert.equal(socket.closedWith, 1002, "one byte past the window is not");
  assert.equal(egress.streams(), 0);
  egress.stop();
});

test("the Mac retries at 2, 5, 15 and 60 seconds only while lending stays connected, and from 2 seconds again after a good link", async () => {
  const clock = manualClock();
  const { FakeSocket, made } = fakeSockets();
  let live = true;
  const egress = createMacEgress({ WebSocket: FakeSocket, clock, lookup: async () => [] });
  egress.start({ origin: ORIGIN, grantId: GRANT, secret: SECRET, live: () => live });
  await settle();
  const waits = [];
  for (let attempt = 0; attempt < 5; attempt++) {
    made.at(-1).fail();
    assert.equal(clock.waiting().length, 1);
    waits.push(clock.fire());
    await settle();
  }
  assert.deepEqual(waits, [...RETRY_STEPS_MS, 60_000]);
  assert.deepEqual(RETRY_STEPS_MS, [2000, 5000, 15_000, 60_000]);
  made.at(-1).open();
  made.at(-1).hangUp(1006);
  assert.equal(clock.fire(), 2000, "a link that opened resets the steps");
  await settle();
  live = false;
  const before = made.length;
  made.at(-1).fail();
  assert.equal(clock.waiting().length, 0, "no retry once lending is not connected");
  egress.start({ origin: ORIGIN, grantId: GRANT, secret: SECRET, live: () => live });
  await settle();
  assert.equal(made.length, before, "a start while lending is down does nothing");
  live = true;
  egress.start({ origin: ORIGIN, grantId: GRANT, secret: SECRET, live: () => live });
  await settle();
  assert.equal(made.length, before + 1, "the next lending connect starts it again");
  egress.stop();
  assert.equal(made.at(-1).closedWith, 1000);
  assert.equal(clock.waiting().length, 0);
});

test("a Mac replaced by another waits for the home to say the tunnel is free, and a link the home no longer holds is replaced", async () => {
  const clock = manualClock();
  let now = 1_000_000;
  const { FakeSocket, made } = fakeSockets();
  const egress = createMacEgress({ WebSocket: FakeSocket, clock, now: () => now, lookup: async () => [] });
  const start = () => egress.start({ origin: ORIGIN, grantId: GRANT, secret: SECRET });
  start();
  await settle();
  made.at(-1).open();
  made.at(-1).hangUp(REPLACED);
  assert.equal(egress.connected(), false);
  assert.equal(clock.waiting().length, 0, "a replaced Mac does not take the tunnel back");
  start();
  await settle();
  assert.equal(made.length, 1, "nor when lending reconnects");
  egress.homeHolds("other");
  assert.equal(clock.waiting().length, 0);
  egress.homeHolds("none");
  assert.equal(clock.fire(), 2000);
  await settle();
  assert.equal(made.length, 2);
  made.at(-1).open();
  egress.homeHolds("none");
  egress.homeHolds("other");
  assert.equal(made.at(-1).readyState, 1, "a link that just opened is left to settle");
  now += SETTLE_MS;
  egress.homeHolds("this");
  assert.equal(made.at(-1).readyState, 1);
  egress.homeHolds("none");
  assert.equal(made.at(-1).closedWith, 1000, "the home does not hold this link, so it is dead");
  assert.equal(clock.fire(), 2000);
  await settle();
  made.at(-1).open();
  now += SETTLE_MS;
  egress.homeHolds("other");
  assert.equal(made.at(-1).closedWith, 1000, "another Mac carries the traffic now");
  assert.equal(clock.waiting().length, 0);
  egress.homeHolds("bogus");
  assert.equal(clock.waiting().length, 0);
  egress.stop();
});
