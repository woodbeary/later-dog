import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { fillSecureField, SecureForms, type SecureFormDesk, type SecureFormHost, type SecureFormMessage } from "../../server/laterdog/secure-form.ts";
import type { SecureFormField } from "../../shared/secure-form.ts";
import { headlessBrowser, localExec, type HeadlessBrowser } from "./no-vision.ts";

const SITE = "shop.example.test";
const FRAME_SITE = "pay.other.test";
const TOOLBAR = 100;
const VALUES = { number: "4111111111111111", month: "01", year: "27", cvv: "737", kind: "Mastercard", name: "Ada Fixture" };
const SECRET_PARTS = /4111|1111 1111|737|Ada Fixture|January|2027/;
const FIELDS: SecureFormField[] = [
  { id: "number", label: "Card number", type: "text" },
  { id: "month", label: "Expiry month", type: "text" },
  { id: "year", label: "Expiry year", type: "text" },
  { id: "cvv", label: "Security code", type: "password" },
  { id: "kind", label: "Card type", type: "text" },
  { id: "name", label: "Name on card", type: "text" },
];
const POINTS = {
  number: { x: 170, y: 35 }, brand: { x: 170, y: 85 }, month: { x: 170, y: 135 }, year: { x: 170, y: 185 },
  cvv: { x: 170, y: 235 }, short: { x: 170, y: 285 }, drawn: { x: 170, y: 335 }, name: { x: 170, y: 385 },
  nothing: { x: 800, y: 600 }, panel: { x: 680, y: 485 }, editor: { x: 500, y: 585 }, split: { x: 455, y: 285 }, shown: { x: 520, y: 355 }, framedName: { x: 570, y: 55 }, framedMonth: { x: 570, y: 105 },
};

const at = (top: number) => `position:absolute;left:20px;top:${top}px;width:300px;height:30px;box-sizing:border-box`;
const option = (value: string, text: string) => `<option value="${value}">${text}</option>`;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthList = (id: string, top: number) => `<select id="${id}" name="${id}" style="${at(top)}">${option("", "Month")}${MONTHS.map((name, index) => option(String(index), name)).join("")}</select>`;

const checkout = (frameSrc: string) => `<!doctype html><meta charset="utf-8"><title>Checkout</title><body style="margin:0">
<form method="post" action="/done">
<input id="number" name="cardnumber" autocomplete="cc-number" style="${at(20)}">
<select id="brand" name="brand" style="${at(70)}">${option("", "Card type")}${option("001", "Visa")}${option("002", "MasterCard")}</select>
${monthList("month", 120)}
<select id="year" name="year" style="${at(170)}">${option("", "Year")}${Array.from({ length: 10 }, (_, index) => option(String(26 + index), String(2026 + index))).join("")}</select>
<input id="cvv" name="cvv" maxlength="4" style="${at(220)}">
<input id="short" name="short" maxlength="5" style="${at(270)}">
<div id="drawn" tabindex="0" role="combobox" style="${at(320)};border:1px solid #888">Choose</div>
<input id="name" name="holder" style="${at(370)}">
<button style="${at(420)}">Pay</button>
</form>
<div id="shown" tabindex="0" style="position:absolute;left:420px;top:340px;width:200px;height:30px">Ada Fixture</div>
<div id="panel" tabindex="-1" style="position:absolute;left:420px;top:420px;width:300px;height:130px">
<span id="panel-note" style="position:absolute;left:10px;top:10px">Order total</span>
<input id="panel-box" style="position:absolute;left:10px;top:50px;width:200px;height:30px">
<button type="button" id="panel-button" style="position:absolute;left:10px;top:90px">Help</button>
</div>
<div id="editor" contenteditable="true" style="position:absolute;left:420px;top:570px;width:300px;height:30px"></div>
<div id="split" style="position:absolute;left:420px;top:270px">${[1, 2, 3, 4].map((part) => `<span><input id="part${part}" maxlength="4" style="width:70px;height:30px;box-sizing:border-box"></span>`).join("")}</div>
<script>document.getElementById("part1").addEventListener("beforeinput", (event) => { event.preventDefault(); [...document.querySelectorAll("#split input")].forEach((box, place) => { box.value = event.data.slice(place * 4, place * 4 + 4); }); });</script>
<iframe src="${frameSrc}" style="position:absolute;left:400px;top:20px;width:400px;height:200px;border:0"></iframe>
<script>document.getElementById("number").addEventListener("input", (event) => { event.target.value = event.target.value.replace(/\\s/g, "").replace(/(.{4})(?=.)/g, "$1 "); });</script>`;

const framed = () => `<!doctype html><meta charset="utf-8"><title>Payment</title><body style="margin:0">
<input id="framed-name" style="${at(20)}">${monthList("framed-month", 70)}`;

const openssl = spawnSync("openssl", ["version"]).status === 0;

async function devtools(port: number, matches: (target: { type: string; url: string }) => boolean, method: string, params: Record<string, unknown>): Promise<any> {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ type: string; url: string; webSocketDebuggerUrl: string }>;
  const target = targets.find(matches);
  if (!target) throw new Error("no such browser target");
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ready, fail) => { socket.addEventListener("open", ready); socket.addEventListener("error", fail); });
  const answer = await new Promise<any>((done) => {
    socket.addEventListener("message", (event) => { const data = JSON.parse(String((event as MessageEvent).data)); if (data.id === 1) done(data.result); });
    socket.send(JSON.stringify({ id: 1, method, params }));
  });
  socket.close();
  return answer;
}

const XDOTOOL = `#!/usr/bin/env node
const fs = require("node:fs");
const dir = process.env.FAKE_X;
const port = process.env.LATERDOG_PAGE_CDP_PORT;
const args = process.argv.slice(2);
const say = (text) => process.stdout.write(text + "\\n");
const note = (text) => fs.appendFileSync(dir + "/log", text + "\\n");
const read = (name) => { try { return fs.readFileSync(dir + "/" + name, "utf8"); } catch { return ""; } };
async function browser(run) {
  const targets = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
  const tab = targets.find((target) => target.type === "page");
  const socket = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((ready, fail) => { socket.addEventListener("open", ready); socket.addEventListener("error", fail); });
  let next = 0;
  const send = (method, params) => new Promise((done) => {
    const id = ++next;
    const listen = (event) => { if (JSON.parse(String(event.data)).id === id) { socket.removeEventListener("message", listen); done(); } };
    socket.addEventListener("message", listen);
    socket.send(JSON.stringify({ id, method, params }));
  });
  await run(send, tab);
  socket.close();
}
const key = (send, name, code, extra) => send("Input.dispatchKeyEvent", { type: "keyDown", key: name, code: name, windowsVirtualKeyCode: code, ...extra })
  .then(() => send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code: name, windowsVirtualKeyCode: code }));
async function main() {
  if (args[0] === "getdisplaygeometry") return say("1024 768");
  if (args[0] === "getactivewindow") return say(read("active") || "77");
  if (args[0] === "getwindowgeometry") return say("WINDOW=77\\nX=0\\nY=0\\nWIDTH=1024\\nHEIGHT=868\\nSCREEN=0");
  if (args[0] === "getmouselocation") return say(read("pointer") || "X=0\\nY=0\\nSCREEN=0\\nWINDOW=77");
  if (args[0] === "mousemove") return fs.writeFileSync(dir + "/pointer", "X=" + args[2] + "\\nY=" + args[3]);
  if (args[0] === "click") {
    const [x, y] = read("pointer").split("\\n").map((line) => Number(line.split("=")[1]));
    const mouse = { x, y: y - ${TOOLBAR}, button: "left", clickCount: 1 };
    return browser(async (send) => {
      await send("Input.dispatchMouseEvent", { type: "mousePressed", ...mouse });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...mouse });
    });
  }
  const pressed = args[2];
  note(pressed);
  if (pressed === "ctrl+c") return browser(async (send, tab) => fs.writeFileSync(dir + "/clipboard", tab.url));
  if (pressed === "ctrl+a") return browser((send) => send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65, commands: ["selectAll"] }));
  if (pressed === "ctrl+v") return browser((send) => send("Input.insertText", { text: read("clipboard") }));
  if (pressed === "Return") return browser((send) => key(send, "Enter", 13, { text: "\\r" }));
  if (pressed === "Escape") return browser((send) => key(send, "Escape", 27, {}));
}
main();
`;

const XCLIP = `#!/bin/sh
if [ "$1" = "-o" ]; then cat "$FAKE_X/clipboard" 2>/dev/null; else cat > "$FAKE_X/clipboard"; fi
`;

const XPROP = `#!/bin/sh
echo 'WM_CLASS(STRING) = "chromium", "Chromium"'
`;

const PAGE_NODE = `#!/bin/sh
if [ "$1" = "--input-type=module" ]; then
  if [ "$(cat "$FAKE_X/page-fails" 2>/dev/null)" = "$4" ]; then exit 1; fi
  if [ "$(cat "$FAKE_X/taken-during" 2>/dev/null)" = "$4" ]; then printf 99 > "$FAKE_X/active"; fi
fi
exec '${process.execPath}' "$@"
`;

describe.skipIf(!headlessBrowser.available() || !openssl)("a Secure Form typed into a real browser's page", () => {
  let dir = "";
  let chrome: HeadlessBrowser;
  let server: Server;
  let origin = "";
  let posted: URLSearchParams[] = [];
  let desk: SecureFormDesk;
  let messages: SecureFormMessage[] = [];
  let said: string[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "laterdog-secure-fill-browser-"));
    for (const [name, body] of [["xdotool", XDOTOOL], ["xclip", XCLIP], ["xprop", XPROP], ["node", PAGE_NODE]]) {
      writeFileSync(join(dir, name!), body!);
      chmodSync(join(dir, name!), 0o755);
    }
    const made = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${SITE}`, "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")]);
    expect(made.status).toBe(0);
    server = createServer({ key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) }, (request, response) => {
      const port = (server.address() as AddressInfo).port;
      const reply = (body: string) => { response.writeHead(200, { "content-type": "text/html; charset=utf-8" }); response.end(body); };
      if (request.url === "/frame") return reply(framed());
      if (request.url !== "/done") return reply(checkout(`https://${FRAME_SITE}:${port}/frame`));
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => { posted.push(new URLSearchParams(body)); reply("<!doctype html><title>Paid</title>Paid"); });
    });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    origin = `https://${SITE}:${(server.address() as AddressInfo).port}`;
    chrome = await headlessBrowser.start(["--ignore-certificate-errors", "--host-resolver-rules=MAP *.test 127.0.0.1", "--site-per-process"]);
  }, 60_000);

  afterAll(async () => {
    await chrome?.stop();
    server?.closeAllConnections();
    server?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const tab = (method: string, params: Record<string, unknown>) => devtools(chrome.port, (target) => target.type === "page", method, params);
  const inPage = async (expression: string) => (await tab("Runtime.evaluate", { expression, returnByValue: true })).result.value;
  const inFrame = async (expression: string) => (await devtools(chrome.port, (target) => target.url.includes(FRAME_SITE), "Runtime.evaluate", { expression, returnByValue: true })).result.value;
  const value = (id: string) => inPage(`document.getElementById(${JSON.stringify(id)}).value`);
  const chosen = (id: string) => inPage(`document.getElementById(${JSON.stringify(id)}).selectedOptions[0].text`);
  const masked = (id: string) => inPage(`getComputedStyle(document.getElementById(${JSON.stringify(id)})).webkitTextSecurity`);
  const card = () => messages[0]!.secureForm!;
  const filled = () => card().fields.filter((field) => field.filled).map((field) => field.id);

  const open = async (path: string) => {
    await tab("Page.navigate", { url: "about:blank" });
    await tab("Page.navigate", { url: `${origin}${path}` });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const ready = await inPage("document.readyState === 'complete' && !!document.getElementById('number')").catch(() => false);
      if (ready) break;
      await new Promise((settle) => setTimeout(settle, 100));
    }
  };

  beforeEach(async () => {
    for (const name of ["active", "page-fails", "taken-during"]) rmSync(join(dir, name), { force: true });
    posted = [];
    said = [];
    messages = [];
    const host: SecureFormHost = {
      inThread: () => ({ group: false }),
      messages: () => messages,
      append: (botId, _threadId, secureForm) => { messages.push({ id: "form-1", kind: "secret", from: { botId }, secureForm }); return "form-1"; },
      patch: (_threadId, messageId, secureForm) => { const message = messages.find((entry) => entry.id === messageId); if (message) message.secureForm = secureForm; },
      resume: () => {},
    };
    const forms = new SecureForms(host);
    desk = forms.desk("dog-1", "thread-1");
    desk.open({ title: "Pay", host: SITE, fields: FIELDS });
    forms.submit("dog-1", "thread-1", "form-1", VALUES);
    await open("/checkout");
  }, 30_000);

  const fill = async (field: string, point: keyof typeof POINTS, submit = false) => {
    const exec = localExec({ PATH: `${dir}:${process.env.PATH ?? ""}`, FAKE_X: dir, LATERDOG_PAGE_CDP_PORT: String(chrome.port) });
    writeFileSync(join(dir, "log"), "");
    const result = await fillSecureField({ form_id: "form-1", field_id: field, x: POINTS[point].x, y: POINTS[point].y + TOOLBAR, submit }, desk, (command) => exec(command, new AbortController().signal));
    said.push(result.text);
    expect(result.text).not.toMatch(SECRET_PARTS);
    return result;
  };
  const keys = () => readFileSync(join(dir, "log"), "utf8").split("\n").filter(Boolean);

  it("chooses the month and the year in drop-down lists, reading the month's name over its number", async () => {
    expect(await fill("month", "month")).toMatchObject({ ok: true, text: expect.stringContaining("Chose Expiry month") });
    expect(await chosen("month")).toBe("January");
    expect(keys()).not.toContain("ctrl+v");
    expect(await fill("year", "year")).toMatchObject({ ok: true });
    expect(await chosen("year")).toBe("2027");
    expect(filled()).toEqual(["month", "year"]);
  }, 60_000);

  it("chooses the card type by name, or from the card number without the number's box counting as typed", async () => {
    expect(await fill("kind", "brand")).toMatchObject({ ok: true });
    expect(await chosen("brand")).toBe("MasterCard");
    expect(await fill("number", "brand")).toMatchObject({ ok: true, text: expect.stringContaining("card type") });
    expect(await chosen("brand")).toBe("Visa");
    expect(await value("number")).toBe("");
    expect(filled()).toEqual(["kind"]);
  }, 60_000);

  it("masks the card number and security code, and presses Enter only after it has seen them land", async () => {
    expect(await fill("number", "number")).toMatchObject({ ok: true, text: expect.stringContaining("shows dots") });
    expect(await value("number")).toBe("4111 1111 1111 1111");
    expect(await masked("number")).toBe("disc");
    expect(await fill("name", "name")).toMatchObject({ ok: true });
    expect(await masked("name")).toBe("none");
    expect(await fill("cvv", "cvv", true)).toMatchObject({ ok: true, text: expect.stringContaining("pressed Enter") });
    expect(keys().at(-1)).toBe("Return");
    const deadline = Date.now() + 10_000;
    while (!posted.length && Date.now() < deadline) await new Promise((settle) => setTimeout(settle, 100));
    expect(Object.fromEntries(posted[0]!)).toMatchObject({ cardnumber: "4111 1111 1111 1111", cvv: "737", holder: "Ada Fixture" });
  }, 60_000);

  it("reads and masks a card number the page spreads over four boxes", async () => {
    expect(await fill("number", "split")).toMatchObject({ ok: true, text: expect.stringContaining("shows dots") });
    for (const part of [1, 2, 3, 4]) expect(await masked(`part${part}`)).toBe("disc");
    expect(await value("part4")).toBe("1111");
  }, 60_000);

  it("never calls a box typed when it holds something else, and presses no Enter", async () => {
    const short = await fill("number", "short", true);
    expect(short).toMatchObject({ ok: false, text: expect.stringContaining("Enter was not pressed") });
    expect(keys()).not.toContain("Return");
    expect(await masked("short")).toBe("disc");
    expect(await fill("name", "drawn", true)).toMatchObject({ ok: false });
    expect(await fill("name", "shown", true)).toMatchObject({ ok: false });
    expect(keys()).not.toContain("Return");
    expect(await fill("month", "nothing")).toMatchObject({ ok: false, text: expect.stringContaining("nothing was typed") });
    expect(keys()).not.toContain("ctrl+v");
    expect(await fill("name", "month")).toMatchObject({ ok: false, text: expect.stringContaining("nothing was typed or chosen") });
    expect(await chosen("month")).toBe("Month");
    expect(filled()).toEqual([]);
    expect(card().status).toBe("sending");
    expect(posted).toEqual([]);
  }, 60_000);

  it("turns only a box that takes text to dots, never the panel a near miss lands on", async () => {
    for (const field of ["cvv", "number"]) {
      const missed = await fill(field, "panel", true);
      expect(await inPage("document.activeElement.id")).toBe("panel");
      expect(missed).toMatchObject({ ok: false, text: expect.not.stringContaining("shows dots") });
      for (const id of ["panel", "panel-note", "panel-button", "panel-box"]) expect(await masked(id)).toBe("none");
      expect(keys()).not.toContain("Return");
    }
    expect(await fill("number", "editor")).toMatchObject({ ok: true, text: expect.stringContaining("shows dots") });
    expect(await masked("editor")).toBe("disc");
  }, 60_000);

  it("checks the box, chooses in lists and presses Enter on a page with a very long address", async () => {
    await open(`/checkout?state=${"a".repeat(6000)}`);
    expect(await fill("month", "month")).toMatchObject({ ok: true, text: expect.stringContaining("Chose Expiry month") });
    expect(await chosen("month")).toBe("January");
    expect(await fill("number", "number")).toMatchObject({ ok: true, text: expect.stringContaining("shows dots") });
    expect(await masked("number")).toBe("disc");
    expect(await fill("cvv", "cvv", true)).toMatchObject({ ok: true, text: expect.stringContaining("pressed Enter") });
    expect(keys().at(-1)).toBe("Return");
  }, 60_000);

  it("gives a window that took focus while the page was looked at no key or paste", async () => {
    writeFileSync(join(dir, "taken-during"), "look");
    expect(await fill("number", "number", true)).toMatchObject({ ok: false, text: expect.stringContaining("Another window took focus") });
    expect(keys()).toEqual(["ctrl+l", "ctrl+c", "Escape"]);
    expect(await value("number")).toBe("");
  }, 60_000);

  it("presses no Enter in a window that took focus while the box was checked", async () => {
    writeFileSync(join(dir, "taken-during"), "check");
    expect(await fill("number", "number", true)).toMatchObject({ ok: true, text: expect.stringContaining("Enter was not pressed") });
    expect(keys().at(-1)).toBe("ctrl+v");
    expect(posted).toEqual([]);
  }, 60_000);

  it("asks the dog to submit a box the page check could not read", async () => {
    writeFileSync(join(dir, "page-fails"), "check");
    expect(await fill("number", "number", true)).toMatchObject({ ok: false, text: expect.stringContaining("press Enter or the page's button yourself") });
    expect(await value("number")).toBe("4111 1111 1111 1111");
    expect(keys().at(-1)).toBe("ctrl+v");
    expect(posted).toEqual([]);
  }, 60_000);

  it("counts every paste against the try limit, landed or not", async () => {
    for (let attempt = 0; attempt < 3; attempt++) expect(await fill("name", "short")).toMatchObject({ ok: false });
    expect(await fill("name", "name")).toMatchObject({ ok: false, text: expect.stringContaining("3 times") });
    expect(await value("name")).toBe("");
  }, 60_000);

  it("reaches a box and a list inside a payment frame from another site", async () => {
    expect(await fill("name", "framedName")).toMatchObject({ ok: true });
    expect(await inFrame("document.getElementById('framed-name').value")).toBe("Ada Fixture");
    expect(await fill("month", "framedMonth")).toMatchObject({ ok: true });
    expect(await inFrame("document.getElementById('framed-month').selectedOptions[0].text")).toBe("January");
  }, 60_000);
});
