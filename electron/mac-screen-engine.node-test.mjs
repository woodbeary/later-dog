import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { createHelperEngine, createMacScreenEngine, HELPER_SAYS, needOf, SCREEN_NEED } from "./mac-screen-engine.mjs";
import { RFB_VERSION } from "./mac-screen-rfb.mjs";

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };

function fakeInput(access = { control: true, screen: true, locked: false }) {
  const made = [];
  const make = () => {
    const input = {
      access,
      acts: [],
      pasted: [],
      count: 7,
      clipboard: "",
      closed: false,
      act: action => input.acts.push(action),
      status: async () => input.access,
      clipboardCount: async () => input.count,
      readClipboard: async () => input.clipboard,
      writeClipboard: async text => { input.pasted.push(text); input.count += 1; return input.count; },
      requested: 0,
      requestAccess: async () => { input.requested += 1; },
      close: () => { input.closed = true; },
    };
    made.push(input);
    return input;
  };
  return { make, made };
}

function fakeCapture() {
  const capture = { opened: [], failures: [], closed: 0, refreshed: 0 };
  capture.size = () => ({ id: "1", width: 1280, height: 800 });
  capture.open = async size => {
    capture.opened.push(size);
    return {
      width: size.width,
      height: size.height,
      collect: async options => ({ width: 1280, height: 800, rects: [{ x: 0, y: 0, w: 64, h: 64, jpeg: Buffer.alloc(5), options }] }),
      refresh: () => { capture.refreshed += 1; },
      onFailure: listener => capture.failures.push(listener),
      close: () => { capture.closed += 1; },
    };
  };
  return capture;
}

function fakeClock() {
  const clock = { ticks: [] };
  clock.setInterval = fn => { clock.ticks.push(fn); return clock.ticks.length; };
  clock.clearInterval = id => { clock.ticks[id - 1] = null; };
  clock.tick = async () => { for (const fn of clock.ticks) fn?.(); await settle(); };
  return clock;
}

function engineWith(access, options = {}) {
  const input = fakeInput(access);
  const capture = fakeCapture();
  const clock = fakeClock();
  const awake = { started: 0, stopped: 0 };
  const engine = createMacScreenEngine({ capture, input: input.make, clock, awake: () => { awake.started += 1; return () => { awake.stopped += 1; }; }, ...options });
  return { engine, input, capture, clock, awake };
}

async function viewer(endpoint) {
  const heard = [];
  const closed = new Promise(resolve => endpoint.once("close", resolve));
  endpoint.on("data", chunk => heard.push(Buffer.from(chunk)));
  await new Promise(resolve => endpoint.once("connect", resolve));
  await settle();
  endpoint.write(Buffer.from(RFB_VERSION));
  endpoint.write(Buffer.from([1]));
  endpoint.write(Buffer.from([1]));
  return { heard, closed, all: () => Buffer.concat(heard) };
}

test("a Mac is ready when later.dog may see and control it and it is unlocked, and says what it needs otherwise", async () => {
  assert.equal(needOf({ control: true, screen: true, locked: false }), null);
  assert.equal(needOf({ control: true, screen: false, locked: false }), SCREEN_NEED.screen);
  assert.equal(needOf({ control: false, screen: true, locked: false }), SCREEN_NEED.control);
  assert.equal(needOf({ control: false, screen: false, locked: false }), SCREEN_NEED.both);
  assert.equal(needOf({ control: true, screen: true, locked: true }), SCREEN_NEED.locked);
  const { engine, input } = engineWith({ control: true, screen: false, locked: false });
  assert.deepEqual(await engine.ready(), { screen: false, need: "screen", app: "later.dog" });
  assert.equal(input.made[0].closed, true);
  const dev = createMacScreenEngine({ capture: fakeCapture(), input: fakeInput().make, app: "node" });
  assert.deepEqual(await dev.ready(), { screen: true, need: null, app: "node" });
  await engine.requestAccess();
  assert.equal(input.made[1].requested, 1);
  assert.equal(input.made[1].closed, true);
});

test("a viewer gets the Mac's screen and its pointer, keys and clipboard reach the Mac while the display stays awake", async () => {
  const { engine, input, capture, awake } = engineWith();
  const endpoint = engine.connect();
  const view = await viewer(endpoint);
  assert.equal(awake.started, 1);
  assert.deepEqual(capture.opened, [{ id: "1", width: 1280, height: 800 }]);
  const init = view.all().subarray(RFB_VERSION.length + 2 + 4);
  assert.equal(init.readUInt16BE(0), 1280);
  assert.equal(init.subarray(24).toString(), "later.dog layout-keys");
  const update = Buffer.alloc(10);
  update[0] = 3;
  update.writeUInt16BE(1280, 6);
  update.writeUInt16BE(800, 8);
  view.heard.length = 0;
  endpoint.write(update);
  await settle();
  assert.equal(view.all()[0], 0);
  assert.equal(view.all().readUInt16BE(2), 1);
  const [mac] = input.made;
  endpoint.write(Buffer.from([5, 1, 0, 100, 0, 50]));
  endpoint.write(Buffer.from([5, 0, 0, 100, 0, 50]));
  endpoint.write(Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61]));
  assert.deepEqual(mac.acts.map(action => action.kind), ["move", "down", "up", "key"]);
  assert.deepEqual(mac.acts[1], { kind: "down", button: 0, x: 100, y: 50, clicks: 1, flags: 0 });
  assert.deepEqual(mac.acts[3], { kind: "key", code: 0, down: true, flags: 0, text: "a" });
  endpoint.destroy();
  assert.equal(await view.closed, "done");
  assert.deepEqual(mac.acts.at(-1), { kind: "key", code: 0, down: false, flags: 0, text: "a" });
  assert.equal(mac.closed, true);
  assert.equal(awake.stopped, 1);
  await settle();
  assert.equal(capture.closed, 1);
});

test("text copied on the Mac reaches the viewer, and text the viewer pastes does not echo back", async () => {
  const { engine, input, clock } = engineWith();
  const endpoint = engine.connect();
  const view = await viewer(endpoint);
  const encodings = Buffer.alloc(8);
  encodings[0] = 2;
  encodings.writeUInt16BE(1, 2);
  encodings.writeInt32BE(7, 4);
  endpoint.write(encodings);
  const [mac] = input.made;
  await clock.tick();
  view.heard.length = 0;
  mac.count += 1;
  mac.clipboard = "copied on the Mac";
  await clock.tick();
  assert.equal(view.all()[0], 3);
  assert.equal(view.all().subarray(8).toString("latin1"), "copied on the Mac");
  const cut = Buffer.concat([Buffer.from([6, 0, 0, 0, 0, 0, 0, 5]), Buffer.from("typed")]);
  endpoint.write(cut);
  await settle();
  assert.deepEqual(mac.pasted, ["typed"]);
  view.heard.length = 0;
  mac.clipboard = "typed";
  await clock.tick();
  assert.equal(view.heard.length, 0);
  endpoint.destroy();
});

test("the screen closes when the Mac locks, letting go of every held key, and when the picture fails", async () => {
  const locked = engineWith();
  const endpoint = locked.engine.connect();
  const view = await viewer(endpoint);
  endpoint.write(Buffer.from([4, 1, 0, 0, 0, 0, 0xff, 0xe9]));
  const [mac] = locked.input.made;
  mac.access = { control: true, screen: true, locked: true };
  await locked.clock.tick();
  assert.equal(await view.closed, "This Mac locked");
  assert.deepEqual(mac.acts.at(-1), { kind: "key", code: 55, down: false, flags: 0 });
  const failing = engineWith();
  const other = failing.engine.connect();
  const second = await viewer(other);
  failing.capture.failures[0](new Error("The screen picture ended"));
  assert.equal(await second.closed, "The screen picture ended");
});

const encodings = list => {
  const message = Buffer.alloc(4 + list.length * 4);
  message[0] = 2;
  message.writeUInt16BE(list.length, 2);
  list.forEach((encoding, index) => message.writeInt32BE(encoding, 4 + index * 4));
  return message;
};
const FENCE = -312;
const stillHere = Buffer.from([248, 0, 0, 0, 0, 0, 0, 0, 1, 0]);
const asked = view => view.all().length >= 8 && view.all().subarray(0, 8).equals(Buffer.from([248, 0, 0, 0, 0x80, 0, 0, 0]));

test("a viewer that stops answering is let go though its link stays up, and one that answers is kept", async () => {
  let at = 1_000_000;
  const { engine, clock } = engineWith(undefined, { now: () => at });
  const endpoint = engine.connect();
  const view = await viewer(endpoint);
  let closed = null;
  void view.closed.then(reason => { closed = reason; });
  endpoint.write(encodings([7, FENCE]));
  for (let round = 0; round < 6; round += 1) {
    view.heard.length = 0;
    at += 9_000;
    await clock.tick();
    assert.equal(view.all().length, 0, "nothing is asked of a viewer just heard from");
    at += 1_000;
    await clock.tick();
    assert.ok(asked(view), "a quiet viewer is asked whether it is there");
    endpoint.write(stillHere);
  }
  at += 29_000;
  await clock.tick();
  assert.equal(closed, null);
  at += 1_000;
  await clock.tick();
  assert.equal(closed, "The viewer stopped answering");
});

test("a viewer that cannot be asked is kept however quiet, and one that never finishes signing in is let go", async () => {
  let at = 1_000_000;
  const quiet = engineWith(undefined, { now: () => at });
  const older = quiet.engine.connect();
  const view = await viewer(older);
  let closed = null;
  void view.closed.then(reason => { closed = reason; });
  older.write(encodings([7]));
  view.heard.length = 0;
  at += 600_000;
  await quiet.clock.tick();
  assert.deepEqual([closed, view.all().length], [null, 0]);
  older.destroy();
  const stuck = engineWith(undefined, { now: () => at });
  const endpoint = stuck.engine.connect();
  const ended = new Promise(resolve => endpoint.once("close", resolve));
  await new Promise(resolve => endpoint.once("connect", resolve));
  endpoint.write(Buffer.from(RFB_VERSION));
  at += 30_000;
  await stuck.clock.tick();
  assert.equal(await ended, "The viewer stopped answering");
});

test("only what a viewer does to the Mac counts as its input", async () => {
  const { engine } = engineWith();
  const endpoint = engine.connect();
  let inputs = 0;
  endpoint.on("input", () => { inputs += 1; });
  await viewer(endpoint);
  const request = Buffer.alloc(10);
  request[0] = 3;
  endpoint.write(encodings([7, FENCE]));
  endpoint.write(request);
  endpoint.write(stillHere);
  await settle();
  assert.equal(inputs, 0, "watching is not input");
  endpoint.write(Buffer.from([5, 0, 0, 100, 0, 50]));
  assert.equal(inputs, 1);
  endpoint.write(Buffer.from([5, 0, 0, 100, 0, 50]));
  assert.equal(inputs, 1, "a pointer that did not move did nothing");
  endpoint.write(Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61]));
  assert.equal(inputs, 2);
  endpoint.write(Buffer.concat([Buffer.from([6, 0, 0, 0, 0, 0, 0, 5]), Buffer.from("typed")]));
  assert.equal(inputs, 3);
  endpoint.destroy();
});

function fakeElectron() {
  const runs = [];
  const spawn = (command, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => { child.signalCode = "SIGTERM"; child.emit("exit", null, "SIGTERM"); };
    runs.push({ command, args, options, child });
    process.nextTick(() => child.emit("spawn"));
    return child;
  };
  return { spawn, runs };
}

test("later.dog Dev shows the screen through an Electron helper and passes on why it stopped", async () => {
  const { spawn, runs } = fakeElectron();
  const said = [];
  const before = process.env.ELECTRON_RUN_AS_NODE;
  process.env.ELECTRON_RUN_AS_NODE = "1";
  try {
    const engine = createHelperEngine({ spawn, electron: () => "/fake/Electron", helper: "/fake/helper.mjs", input: fakeInput().make, log: line => said.push(line), app: "node" });
    assert.deepEqual(await engine.ready(), { screen: true, need: null, app: "node" });
    const endpoint = engine.connect();
    const heard = [];
    endpoint.on("data", chunk => heard.push(chunk.toString()));
    await new Promise(resolve => endpoint.once("connect", resolve));
    const [run] = runs;
    assert.equal(run.command, "/fake/Electron");
    assert.deepEqual(run.args, ["/fake/helper.mjs"]);
    assert.equal("ELECTRON_RUN_AS_NODE" in run.options.env, false);
    run.child.stdout.write("RFB 003.008\n");
    await settle();
    assert.deepEqual(heard, ["RFB 003.008\n"]);
    const typed = [];
    run.child.stdin.on("data", chunk => typed.push(chunk.toString()));
    endpoint.write(Buffer.from("RFB 003.008\n"));
    await settle();
    assert.deepEqual(typed, ["RFB 003.008\n"]);
    const closed = new Promise(resolve => endpoint.once("close", resolve));
    run.child.stderr.write(`${HELPER_SAYS}This Mac locked\n`);
    await settle();
    run.child.exitCode = 0;
    run.child.emit("exit", 0, null);
    assert.equal(await closed, "This Mac locked");
    assert.deepEqual(said, ["Mac screen: This Mac locked"]);
  } finally {
    if (before === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
    else process.env.ELECTRON_RUN_AS_NODE = before;
  }
});

test("closing the screen ends the helper's input, and the screen closes once the helper has left", async () => {
  const { spawn, runs } = fakeElectron();
  const engine = createHelperEngine({ spawn, electron: () => "/fake/Electron", helper: "/fake/helper.mjs", input: fakeInput().make });
  const endpoint = engine.connect();
  await new Promise(resolve => endpoint.once("connect", resolve));
  const [run] = runs;
  const ended = new Promise(resolve => run.child.stdin.once("finish", resolve));
  run.child.stdin.resume();
  const closed = new Promise(resolve => endpoint.once("close", resolve));
  endpoint.destroy();
  await ended;
  run.child.exitCode = 0;
  run.child.emit("exit", 0, null);
  assert.equal(await closed, "This Mac's screen stopped");
});
