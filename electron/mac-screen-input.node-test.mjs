import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import vm from "node:vm";
import { createMacInput, inputLine, MAC_INPUT_PROGRAM, readStatus } from "./mac-screen-input.mjs";
import { MAC_FLAG, placeKey } from "./mac-screen-keys.mjs";

const b64 = text => Buffer.from(text, "utf8").toString("base64");

function fakeOsascript(answer) {
  const spawned = [];
  const spawn = (command, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.heard = [];
    child.kill = signal => { child.signalCode = signal ?? "SIGTERM"; child.emit("exit", null, child.signalCode); };
    readline.createInterface({ input: child.stdin }).on("line", line => {
      child.heard.push(line);
      const said = answer(line.split(" "));
      if (said !== undefined) child.stdout.write(`${said}\n`);
    });
    child.stdin.on("finish", () => { child.exitCode = 0; child.emit("exit", 0, null); });
    spawned.push({ command, args, options, child });
    return child;
  };
  return { spawn, spawned };
}

test("every pointer, scroll and key action is one line for the Mac", () => {
  assert.equal(inputLine({ kind: "move", x: 10, y: 20, flags: 0 }), "M 10 20 0");
  assert.equal(inputLine({ kind: "down", button: 0, x: 10, y: 20, clicks: 2, flags: 0x100000 }), "D 0 10 20 2 1048576");
  assert.equal(inputLine({ kind: "up", button: 1, x: 10, y: 20, clicks: 1 }), "U 1 10 20 1 0");
  assert.equal(inputLine({ kind: "drag", button: 0, x: 40, y: 21, flags: 0 }), "G 0 40 21 0");
  assert.equal(inputLine({ kind: "scroll", dy: -50, dx: 0 }), "S -50 0");
  assert.equal(inputLine({ kind: "key", code: 36, down: true, flags: 0 }), "K 36 1 0");
  assert.equal(inputLine({ kind: "key", code: 0, down: false, flags: 0, text: "日本 é" }), `K 0 0 0 ${b64("日本 é")}`);
  assert.equal(inputLine({ kind: "key", code: 6, down: true, flags: 0x40000, place: "z" }), `L 6 1 262144 ${b64("z")}`);
  assert.equal(inputLine({ kind: "key", code: -1, down: false, place: "\u0441" }), `L -1 0 0 ${b64("\u0441")}`);
  assert.throws(() => inputLine({ kind: "type" }), /No Mac input/);
});

function programOnFakeMac(steps, layers) {
  const posted = [];
  const said = [];
  let pumps = 0;
  let lookups = 0;
  const queue = [...steps];
  const text = value => ({ length: value.length, value });
  const $ = value => ({ dataUsingEncoding: () => ({ value, base64EncodedStringWithOptions: () => ({ js: b64(value) }) }) });
  Object.assign($, {
    NSFileHandle: {
      fileHandleWithStandardInput: {
        get availableData() {
          while (typeof queue[0] === "function") queue.shift()();
          return text(queue.length ? `${queue.shift()}\n` : "");
        },
      },
      fileHandleWithStandardOutput: { writeData: data => said.push(data.value) },
    },
    NSString: { alloc: { initWithDataEncoding: data => ({ js: data.value }) } },
    NSData: { alloc: { initWithBase64EncodedStringOptions: encoded => text(Buffer.from(encoded, "base64").toString("utf8")) } },
    CGEventCreateKeyboardEvent: (source, code, down) => ({ code, down }),
    CGEventSetFlags: (event, flags) => { event.flags = flags; },
    CGEventPost: (tap, event) => posted.push(event),
    NSEvent: {
      eventWithCGEvent: event => ({
        charactersByApplyingModifiers: mods => {
          lookups += 1;
          const typed = layers[mods]?.[event.code];
          return { isNil: () => typed === undefined, js: typed };
        },
      }),
    },
    NSRunLoop: { currentRunLoop: { runUntilDate: () => { pumps += 1; } } },
    NSDate: { date: null },
  });
  vm.runInNewContext(MAC_INPUT_PROGRAM, { $, ObjC: { import: () => {}, bindFunction: () => {} } });
  return { posted, said, pumps, lookups };
}

test("the Mac's program presses a shortcut's key by its current layout, and lets go of that same key", () => {
  assert.ok(MAC_INPUT_PROGRAM.includes(placeKey.toString()));
  const layers = { [MAC_FLAG.control]: { 16: "\x1a" }, [MAC_FLAG.command]: { 16: "z", 24: "=" }, [MAC_FLAG.command | MAC_FLAG.shift]: { 24: "+" } };
  const z = down => inputLine({ kind: "key", code: 6, down, flags: down ? MAC_FLAG.control : 0, place: "z" });
  const { posted, said, pumps } = programOnFakeMac([
    z(true),
    () => {
      layers[MAC_FLAG.control] = { 34: "\x1a" };
      layers[MAC_FLAG.command] = { 34: "z", 24: "=" };
    },
    z(false),
    z(true),
    z(false),
    inputLine({ kind: "key", code: 24, down: true, flags: MAC_FLAG.command, place: "+" }),
    inputLine({ kind: "key", code: -1, down: true, flags: MAC_FLAG.command, place: "\u20ac" }),
    inputLine({ kind: "key", code: -1, down: false, flags: 0, place: "\u20ac" }),
  ], layers);
  assert.deepEqual(said, []);
  assert.deepEqual(posted, [
    { code: 16, down: true, flags: MAC_FLAG.control },
    { code: 16, down: false, flags: 0 },
    { code: 34, down: true, flags: MAC_FLAG.control },
    { code: 34, down: false, flags: 0 },
    { code: 24, down: true, flags: MAC_FLAG.command | MAC_FLAG.shift },
  ]);
  assert.equal(pumps, 4);
});

test("a held shortcut is placed once, so letting Control go first still releases the key it pressed", () => {
  const layers = { 0: { 50: "z" }, [MAC_FLAG.control]: { 50: "\x1a" }, [MAC_FLAG.command]: { 6: "z" } };
  const z = (down, flags) => inputLine({ kind: "key", code: 6, down, flags, place: "z" });
  const { posted } = programOnFakeMac([z(true, MAC_FLAG.control), z(true, 0), z(false, 0)], layers);
  assert.deepEqual(posted, [
    { code: 50, down: true, flags: MAC_FLAG.control },
    { code: 50, down: true, flags: 0 },
    { code: 50, down: false, flags: 0 },
  ]);
});

test("a held key's repeats do not read the layout again, whether or not it has a key", () => {
  const layers = { [MAC_FLAG.command]: { 8: "c" } };
  for (const place of ["c", "\u20ac"]) {
    const key = down => inputLine({ kind: "key", code: -1, down, flags: MAC_FLAG.command, place });
    const tapped = programOnFakeMac([key(true), key(false)], layers);
    const held = programOnFakeMac([key(true), key(true), key(true), key(false)], layers);
    assert.ok(tapped.lookups > 0);
    assert.equal(held.lookups, tapped.lookups);
    assert.equal(held.pumps, 1);
  }
});

test("the Mac's program posts nothing for a shortcut that would have become a screenshot", () => {
  const layers = { [MAC_FLAG.shift]: { 20: "+" }, [MAC_FLAG.command]: { 20: "3" }, [MAC_FLAG.command | MAC_FLAG.shift]: { 20: "3" } };
  const plus = down => inputLine({ kind: "key", code: 24, down, flags: MAC_FLAG.command, place: "+" });
  const { posted, said } = programOnFakeMac([plus(true), plus(false)], layers);
  assert.deepEqual(said, []);
  assert.deepEqual(posted, []);
});

test("the Mac's answer about permissions and the lock reads as what later.dog needs to know", () => {
  assert.deepEqual(readStatus("1 1 0"), { control: true, screen: true, locked: false });
  assert.deepEqual(readStatus("0 1 1"), { control: false, screen: true, locked: true });
});

test("the Mac's input runs as one JavaScript for Automation program that never asks other apps for anything", () => {
  const { spawn, spawned } = fakeOsascript(() => undefined);
  const input = createMacInput({ spawn });
  input.close();
  assert.equal(spawned[0].command, "/usr/bin/osascript");
  assert.deepEqual(spawned[0].args.slice(0, 3), ["-l", "JavaScript", "-e"]);
  assert.equal(spawned[0].args[3], MAC_INPUT_PROGRAM);
  assert.doesNotMatch(MAC_INPUT_PROGRAM, /Application\(|tell application|System Events/);
});

test("asks go to the Mac one line each and come back to whoever asked, even out of order", async () => {
  const pasted = [];
  const { spawn, spawned } = fakeOsascript(([op, value]) => {
    if (op === "Q") return "Q 1 1 0";
    if (op === "C") return "C 41";
    if (op === "R") return `R ${b64("copied ✓")}`;
    if (op === "P") { pasted.push(Buffer.from(value, "base64").toString("utf8")); return "P 42"; }
    if (op === "A") return "A";
    return undefined;
  });
  const input = createMacInput({ spawn });
  const [status, count, text, written] = await Promise.all([input.status(), input.clipboardCount(), input.readClipboard(), input.writeClipboard("from the viewer\nline two")]);
  assert.deepEqual(status, { control: true, screen: true, locked: false });
  assert.equal(count, 41);
  assert.equal(text, "copied ✓");
  assert.equal(written, 42);
  assert.deepEqual(pasted, ["from the viewer\nline two"]);
  assert.equal(await input.requestAccess(), undefined);
  assert.equal(spawned[0].child.heard.at(-1), "A");
  input.act({ kind: "move", x: 1, y: 2, flags: 0 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(spawned[0].child.heard.at(-1), "M 1 2 0");
  input.close();
});

test("an empty clipboard reads as empty, and the Mac's error reaches the ask that caused it", async () => {
  const { spawn } = fakeOsascript(([op]) => (op === "R" ? "R " : op === "Q" ? `E Q ${b64("Error: no session")}` : undefined));
  const input = createMacInput({ spawn });
  assert.equal(await input.readClipboard(), "");
  await assert.rejects(input.status(), /no session/);
  input.close();
});

test("asks still waiting when the Mac's input stops are told so, and later asks fail at once", async () => {
  const { spawn, spawned } = fakeOsascript(() => undefined);
  const input = createMacInput({ spawn });
  const waiting = input.status();
  spawned[0].child.emit("exit", 1, null);
  await assert.rejects(waiting, /This Mac's input stopped/);
  await assert.rejects(input.clipboardCount(), /This Mac's input stopped/);
});
