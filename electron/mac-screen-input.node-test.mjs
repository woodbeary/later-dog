import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { createMacInput, inputLine, MAC_INPUT_PROGRAM, readStatus } from "./mac-screen-input.mjs";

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
  assert.throws(() => inputLine({ kind: "type" }), /No Mac input/);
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
