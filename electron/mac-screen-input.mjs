import { spawn as spawnProcess } from "node:child_process";
import readline from "node:readline";
import { placeKey } from "./mac-screen-keys.mjs";

export const MAC_INPUT_PROGRAM = String.raw`
ObjC.import("Cocoa");
ObjC.import("CoreGraphics");
ObjC.import("ApplicationServices");
ObjC.bindFunction("CGEventKeyboardSetUnicodeString", ["void", ["void *", "unsigned long", "void *"]]);
ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]);
ObjC.bindFunction("CGRequestScreenCaptureAccess", ["bool", []]);
const input = $.NSFileHandle.fileHandleWithStandardInput;
const output = $.NSFileHandle.fileHandleWithStandardOutput;
const say = line => output.writeData($(line + "\n").dataUsingEncoding($.NSUTF8StringEncoding));
const decode = text => $.NSString.alloc.initWithDataEncoding($.NSData.alloc.initWithBase64EncodedStringOptions(text, 0), $.NSUTF8StringEncoding);
const encode = text => $(text).dataUsingEncoding($.NSUTF8StringEncoding).base64EncodedStringWithOptions(0).js;
const MOUSE = { D: [1, 3, 25], U: [2, 4, 26], G: [6, 7, 27] };
const post = event => $.CGEventPost($.kCGHIDEventTap, event);
const mouse = (kind, button, x, y, clicks, flags) => {
  const event = $.CGEventCreateMouseEvent($(), MOUSE[kind][button], { x, y }, button);
  if (clicks) $.CGEventSetIntegerValueField(event, 1, clicks);
  $.CGEventSetFlags(event, flags);
  post(event);
};
const board = () => $.NSPasteboard.generalPasteboard;
const typed = (code, mods) => {
  const text = $.NSEvent.eventWithCGEvent($.CGEventCreateKeyboardEvent($(), code, true)).charactersByApplyingModifiers(mods);
  return text.isNil() ? "" : text.js;
};
${placeKey}
const placed = {};
const run = parts => {
  const op = parts[0];
  const n = index => Number(parts[index]);
  if (op === "M") {
    const event = $.CGEventCreateMouseEvent($(), 5, { x: n(1), y: n(2) }, 0);
    $.CGEventSetFlags(event, n(3));
    post(event);
  } else if (op === "D" || op === "U") {
    mouse(op, n(1), n(2), n(3), n(4), n(5));
  } else if (op === "G") {
    mouse("G", n(1), n(2), n(3), 0, n(4));
  } else if (op === "S") {
    post($.CGEventCreateScrollWheelEvent2($(), 0, 2, n(1), n(2), 0));
  } else if (op === "K") {
    const event = $.CGEventCreateKeyboardEvent($(), n(1), parts[2] === "1");
    if (parts[4]) {
      const text = decode(parts[4]);
      $.CGEventKeyboardSetUnicodeString(event, text.length, text.dataUsingEncoding($.NSUTF16LittleEndianStringEncoding).bytes);
    }
    $.CGEventSetFlags(event, n(3));
    post(event);
  } else if (op === "L") {
    const id = parts[1] + " " + parts[4];
    const down = parts[2] === "1";
    if (!(id in placed)) {
      $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.date);
      placed[id] = placeKey(typed, n(1), decode(parts[4]).js, n(3));
    }
    const key = placed[id];
    if (!down) delete placed[id];
    if (!key) return;
    const event = $.CGEventCreateKeyboardEvent($(), key.code, down);
    $.CGEventSetFlags(event, n(3) | (key.shift ? 0x20000 : 0));
    post(event);
  } else if (op === "P") {
    const pasteboard = board();
    pasteboard.clearContents;
    pasteboard.setStringForType(decode(parts[1] || ""), $.NSPasteboardTypeString);
    say("P " + pasteboard.changeCount);
  } else if (op === "C") {
    say("C " + board().changeCount);
  } else if (op === "R") {
    const text = board().stringForType($.NSPasteboardTypeString);
    say("R " + (text.isNil() ? "" : encode(text.js)));
  } else if (op === "A") {
    if (!$.CGPreflightScreenCaptureAccess()) $.CGRequestScreenCaptureAccess();
    if (!$.AXIsProcessTrusted()) $.AXIsProcessTrustedWithOptions($({ AXTrustedCheckOptionPrompt: true }));
    say("A");
  } else if (op === "Q") {
    const session = ObjC.deepUnwrap($.CGSessionCopyCurrentDictionary());
    say("Q " + ($.AXIsProcessTrusted() ? 1 : 0) + " " + ($.CGPreflightScreenCaptureAccess() ? 1 : 0) + " " + (session && session.CGSSessionScreenIsLocked ? 1 : 0));
  }
};
let pending = "";
for (;;) {
  const data = input.availableData;
  if (Number(data.length) === 0) break;
  pending += $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js;
  let index = pending.indexOf("\n");
  while (index >= 0) {
    const line = pending.slice(0, index);
    pending = pending.slice(index + 1);
    const parts = line.split(" ");
    try { run(parts); } catch (error) { say("E " + parts[0] + " " + encode(String(error))); }
    index = pending.indexOf("\n");
  }
}
`;

const OSASCRIPT = "/usr/bin/osascript";
const ANSWER_MS = 4000;
const base64 = text => Buffer.from(text, "utf8").toString("base64");

export function inputLine(action) {
  const flags = action.flags ?? 0;
  if (action.kind === "move") return `M ${action.x} ${action.y} ${flags}`;
  if (action.kind === "down") return `D ${action.button} ${action.x} ${action.y} ${action.clicks} ${flags}`;
  if (action.kind === "up") return `U ${action.button} ${action.x} ${action.y} ${action.clicks} ${flags}`;
  if (action.kind === "drag") return `G ${action.button} ${action.x} ${action.y} ${flags}`;
  if (action.kind === "scroll") return `S ${action.dy} ${action.dx}`;
  if (action.kind === "key" && action.place) return `L ${action.code} ${action.down ? 1 : 0} ${flags} ${base64(action.place)}`;
  if (action.kind === "key") return `K ${action.code} ${action.down ? 1 : 0} ${flags}${action.text ? ` ${base64(action.text)}` : ""}`;
  throw new Error(`No Mac input for ${action.kind}`);
}

export const readStatus = answer => {
  const [trusted, recording, locked] = answer.split(" ");
  return { control: trusted === "1", screen: recording === "1", locked: locked === "1" };
};

export function createMacInput({ spawn = spawnProcess } = {}) {
  const child = spawn(OSASCRIPT, ["-l", "JavaScript", "-e", MAC_INPUT_PROGRAM], { stdio: ["pipe", "pipe", "ignore"] });
  const answers = [];
  let closed = false;
  const settle = (line) => {
    const failed = line.startsWith("E ");
    const rest = failed ? line.slice(2) : line;
    const space = rest.indexOf(" ");
    const op = space < 0 ? rest : rest.slice(0, space);
    const detail = space < 0 ? "" : rest.slice(space + 1);
    const at = answers.findIndex(entry => entry.op === op);
    if (at < 0) return;
    const [entry] = answers.splice(at, 1);
    clearTimeout(entry.timer);
    if (failed) entry.reject(new Error(Buffer.from(detail, "base64").toString("utf8")));
    else entry.resolve(detail);
  };
  const lines = readline.createInterface({ input: child.stdout });
  lines.on("line", settle);
  const finish = () => {
    closed = true;
    for (const entry of answers.splice(0)) { clearTimeout(entry.timer); entry.reject(new Error("This Mac's input stopped")); }
  };
  child.once("exit", finish);
  child.once("error", finish);
  child.stdin.on("error", () => {});
  const write = line => { if (!closed) child.stdin.write(`${line}\n`); };
  const ask = (op, line = op) => new Promise((resolve, reject) => {
    if (closed) { reject(new Error("This Mac's input stopped")); return; }
    const entry = { op, resolve, reject, timer: setTimeout(() => { answers.splice(answers.indexOf(entry), 1); reject(new Error("This Mac's input did not answer")); }, ANSWER_MS) };
    answers.push(entry);
    write(line);
  });
  return {
    act(action) { write(inputLine(action)); },
    status: () => ask("Q").then(readStatus),
    requestAccess: () => ask("A").then(() => {}),
    clipboardCount: () => ask("C").then(Number),
    readClipboard: () => ask("R").then(answer => answer ? Buffer.from(answer, "base64").toString("utf8") : ""),
    writeClipboard: text => ask("P", `P ${base64(text)}`).then(Number),
    close() {
      if (closed) return;
      child.stdin.end();
      setTimeout(() => { if (!closed) child.kill("SIGKILL"); }, 1500).unref?.();
    },
  };
}

export async function macScreenAccess({ spawn = spawnProcess } = {}) {
  const input = createMacInput({ spawn });
  try { return await input.status(); } finally { input.close(); }
}
