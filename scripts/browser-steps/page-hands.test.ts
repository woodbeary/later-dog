import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runCloudComputerTool } from "../../server/cloud-computer-tools.ts";
import type { AppConfig } from "../../server/config.ts";
import { headlessBrowser, localExec, refIn, type HeadlessBrowser } from "./no-vision.ts";

const cfg = { features: { pageTools: true } } as AppConfig;
const signal = new AbortController().signal;
const PASSWORD = "Hunter2-very-secret";
const CARD = "4111111111111111";
const SECRET = "Hunter2!secret-Zebra9";
const FILLER = "Unchanged filler sentence about the shop.";

const html = (title: string, body: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><style>body{font:16px sans-serif;margin:8px}button,input,a{font:inherit;padding:6px;margin:4px}iframe{width:420px;height:150px;border:4px solid #999;padding:6px;display:block}</style>${body}`;

const INNER = (name: string) => html(`Inner ${name}`, `<p>Text inside the ${name} frame</p>
<button onclick="this.textContent='${name} frame pressed'">${name} frame button</button>
<input aria-label="${name} frame field" oninput="document.getElementById('echo').textContent='${name} got '+this.value"><p id="echo"></p>`);

const PAGES: Record<string, (other: string) => string> = {
  "/real": () => html("Real input", `<button id="real">Only a real press</button><input aria-label="Code" id="code"><p id="out">not pressed</p><p id="keys">no keys</p>
<script>let seen = [];
real.addEventListener("pointerdown", (event) => { if (event.isTrusted) out.textContent = "pressed for real"; });
code.addEventListener("keydown", (event) => { seen.push(event.key); keys.textContent = "keys " + seen.join(""); });</script>`),
  "/frames": (other) => html("Frames", `<h1>Outer heading</h1><iframe src="/inner-same"></iframe><iframe src="${other}/inner-cross"></iframe>
<div id="host"></div><fancy-button><span>Slotted label</span></fancy-button>
<script>const root = host.attachShadow({ mode: "open" });
root.innerHTML = '<p>Text in the shadow</p><button>Shadow button</button><label>Shadow field <input></label><p id="said"></p>';
root.querySelector("button").onclick = () => { root.getElementById("said").textContent = "shadow pressed"; };
root.querySelector("input").oninput = (event) => { root.getElementById("said").textContent = "shadow got " + event.target.value; };
customElements.define("fancy-button", class extends HTMLElement { connectedCallback() { const own = this.attachShadow({ mode: "open" }); own.innerHTML = "<button><slot></slot></button>"; own.querySelector("button").onclick = () => { document.title = "slot pressed"; }; } });</script>`),
  "/traps": () => html("Traps", `<button id="archive">Archive</button><button id="hide">Vanish</button><button id="run">Runaway</button><p id="count">presses 0</p>
<div id="banner" role="dialog" aria-label="Cookie notice" style="position:fixed;inset:0;background:#fff;display:none">We use cookies <button>Accept all</button></div>
<script>let presses = 0; for (const button of [archive, hide, run]) button.addEventListener("click", () => { presses += 1; count.textContent = "presses " + presses; });
run.addEventListener("mouseover", () => { run.style.position = "relative"; run.style.left = (parseInt(run.style.left || "0") + 200) + "px"; });</script>`),
  "/pay": () => html("Pay", `<label>Password <input type="password" id="pw"></label><label>Card number <input id="card" autocomplete="cc-number"></label>
<label>Expiry month <select id="month" autocomplete="cc-exp-month"><option>01</option><option>07</option></select></label><button>Pay</button><p id="preview"></p>
<script>pw.addEventListener("input", () => { preview.textContent = "You typed " + pw.value; });
card.addEventListener("input", () => { preview.textContent = "Card " + card.value.replace(/(.{4})/g, "$1 ").trim(); });</script>`),
  "/changes": () => html("Changes", `${`<p>${FILLER}</p>`.repeat(20)}<button id="more">Show choices</button><div id="list"></div><button id="drop">Remove</button><a href="/real" target="_blank">Open beside</a><button onclick="alert('Are you certain?')">Ask me</button>
<script>more.onclick = () => { list.innerHTML = "<p>Three choices appeared</p><button>Confirm choice</button>"; };
drop.onclick = () => { drop.textContent = "Really remove everything"; };</script>`),
  "/within": () => html("Within", `<a href="#two" id="step">Step two</a><div id="view">The first step</div><label><input type="checkbox"> Agree</label>
<a href="#card"><div style="width:220px;padding:40px 0;text-align:center"><button onclick="event.preventDefault(); event.stopPropagation(); document.title = 'inner pressed';">Keep for later</button></div></a>
<script>step.onclick = (event) => { event.preventDefault(); history.pushState({}, "", "/within#two"); view.textContent = "The second step is showing"; };
addEventListener("popstate", () => { view.textContent = "The first step"; });</script>`),
  "/chat": () => html("Chat", `<textarea aria-label="Message"></textarea><div contenteditable="true" aria-label="Reply" style="border:1px solid #999;min-height:40px"></div><p id="sent">sent nothing</p>
<script>for (const box of document.querySelectorAll("textarea,[contenteditable]")) box.addEventListener("keydown", (event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); sent.textContent = "sent " + (box.value ?? box.innerText); } });</script>`),
  "/typing": () => html("Typing", `<input aria-label="Amount" id="amount"><input aria-label="Price" id="price"><input type="range" aria-label="Volume" id="volume" min="0" max="100"><input aria-label="Full name" id="named"><input aria-label="Marks" id="marks">
<script>amount.addEventListener("keydown", (event) => { const code = event.keyCode; if (!((code >= 48 && code <= 57) || code === 190 || code === 189)) event.preventDefault(); });
price.addEventListener("input", () => { price.value = price.value.replace(/[.-]/g, ""); });
named.addEventListener("input", () => { const fresh = named.cloneNode(); fresh.removeAttribute("data-ld-ref"); fresh.removeAttribute("id"); fresh.value = named.value; named.replaceWith(fresh); fresh.focus(); });
window.codes = []; marks.addEventListener("keydown", (event) => { codes.push(event.keyCode); });</script>`),
  "/after": () => html("After", `<button onclick="setTimeout(() => { done.textContent = 'Added to cart'; }, 900)">Add to cart</button><p id="done"></p>
<label>Quantity <input id="qty" value="1" readonly></label><button onclick="qty.value = Number(qty.value) + 1">More</button><button>Does nothing</button>
<button onclick="setTimeout(() => { location.href = '/real'; }, 600)">Leave soon</button><button onclick="setTimeout(() => confirm('Sure about this?'), 600)">Ask later</button><button onclick="document.documentElement.remove()">Wipe</button>`),
  "/shapes": () => html("Shapes", `<style>.small:hover{transform:translateY(-2px)}.slow{transition:transform 150ms}.slow:hover{transform:translateY(-4px)}</style>
<button class="small" onclick="said('small')">Lift a little</button><button class="slow" onclick="said('slow')">Lift slowly</button>
<a href="#checkout" onclick="said('checkout')"><button>Checkout</button></a><button onclick="said('wrapped')"><a href="#on">Go on</a></button>
<div style="overflow:auto"><a href="#picture" aria-label="Picture" onclick="said('picture')"><img alt="" style="float:left;width:80px;height:40px;background:#ccc"></a></div>
<div style="position:relative;height:40px"><a href="#floating" onclick="said('floating')"><span style="position:absolute;left:0;top:0">Floating words</span></a></div>
<a href="#cart" aria-label="Cart" onclick="said('cart')"><button aria-label="Empty the cart" onclick="event.stopPropagation(); event.preventDefault(); said('emptied')" style="width:60px;height:30px;margin:0"></button></a><p id="log"></p>
<script>function said(word) { log.textContent += " " + word; }</script>`),
  "/listing": () => html("Listing", `<h2><a href="#big" onclick="said('big')">Big news</a></h2><h3>Latest from <a href="#desk">the desk</a></h3>
<table><tr><th>Name</th><th>Actions</th></tr><tr><td>Alice</td><td><a href="#view">View</a> <button onclick="said('delete')">Delete</button></td></tr><tr style="display:none"><td><button>Hidden row button</button></td></tr></table>
<input type="radio" name="size" id="small" style="display:none"><label for="small">Small</label><input type="radio" name="size" id="large" style="display:none"><label for="large">Large</label><p id="log"></p>
<script>function said(word) { log.textContent += " " + word; }</script>`),
  "/codes": () => html("Codes", `<label>Dialing code <select id="code"><option value="+1">United States (+1)</option><option value="+1">Canada (+1)</option></select></label>
<label>Step <select id="step"><option value="9">0</option><option value="2">1</option><option value="3">2</option></select></label>
<label>Colour <select id="colour"><option>Red</option><option>Blue</option></select></label><script>colour.addEventListener("change", () => { colour.selectedIndex = 0; });</script>`),
  "/cuts": () => html("Cuts", `<input type="password" id="pw" value="${SECRET}"><button onclick="alert('x'.repeat(190) + pw.value)">Shout</button>
<button onclick="more.textContent = 'y'.repeat(890) + pw.value">Grow</button><p id="more"></p><button onclick="old.textContent = 'short'">Shrink</button><p id="old">${"z".repeat(290)}${SECRET}</p>
<button id="renamed">Rename me</button><button id="below">Under the cover</button>
<div id="cover" role="dialog" aria-label="${"w".repeat(52)}${SECRET}" style="position:fixed;inset:0;background:#fff;display:none"></div>`),
  "/long": () => html("Long", `<p>${"a".repeat(7990)}${SECRET}</p><input type="password" value="${SECRET}">`),
  "/signin": () => html("Sign in", `<form action="/welcome"><label>Password <input type="password" name="pw"></label><button>Sign in</button></form>
<form action="/welcome"><label>Secret word <input type="password" name="q"></label><button>Search in</button></form>`),
  "/welcome": () => html("Welcome", `<p>Signed in</p>`),
  "/danger": () => html("Danger", `<p>Danger</p>`),
  "/compose": () => html("Compose", `<form onsubmit="event.preventDefault(); sent.textContent = 'sent';"><input aria-label="Note" value="draft" autofocus><button>Send</button></form><p id="sent">unsent</p>`),
  "/busy": () => html("Busy", `<p>Busy page</p><script>setTimeout(() => { for (;;) {} }, 100);</script>`),
  "/inner-same": () => INNER("same"),
  "/inner-cross": () => INNER("cross"),
};

async function pageEval(port: number, title: string, expression: string): Promise<unknown> {
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ type: string; title: string; webSocketDebuggerUrl: string }>;
  const socket = new WebSocket(pages.find((page) => page.type === "page" && page.title === title)!.webSocketDebuggerUrl);
  await new Promise((ready, fail) => { socket.addEventListener("open", ready); socket.addEventListener("error", fail); });
  const answer = new Promise<unknown>((done) => socket.addEventListener("message", (event) => {
    const data = JSON.parse(String(event.data));
    if (data.id === 1) done(data.result?.result?.value);
  }));
  socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
  const value = await answer;
  socket.close();
  return value;
}

async function dialogHeld(port: number, title: string): Promise<() => void> {
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ title: string; webSocketDebuggerUrl: string }>;
  const socket = new WebSocket(pages.find((page) => page.title === title)!.webSocketDebuggerUrl);
  await new Promise((ready, fail) => { socket.addEventListener("open", ready); socket.addEventListener("error", fail); });
  const opened = new Promise<void>((done) => socket.addEventListener("message", (event) => {
    if (JSON.parse(String(event.data)).method === "Page.javascriptDialogOpening") done();
  }));
  socket.send(JSON.stringify({ id: 1, method: "Page.enable" }));
  socket.send(JSON.stringify({ id: 2, method: "Runtime.evaluate", params: { expression: "setTimeout(() => confirm('Delete everything?'), 10), 1" } }));
  await opened;
  return () => socket.close();
}

async function browserSend(port: number, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as { webSocketDebuggerUrl: string };
  const socket = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((ready, fail) => { socket.addEventListener("open", ready); socket.addEventListener("error", fail); });
  const answer = new Promise<Record<string, unknown>>((done) => socket.addEventListener("message", (event) => {
    const data = JSON.parse(String(event.data));
    if (data.id === 1) done(data.result);
  }));
  socket.send(JSON.stringify({ id: 1, method, params }));
  const value = await answer;
  socket.close();
  return value;
}

describe.skipIf(!headlessBrowser.available())("page tools pressing real pages", () => {
  let chrome: HeadlessBrowser;
  let server: Server;
  let origin = "";

  beforeAll(async () => {
    server = createServer((request, response) => {
      const port = (server.address() as AddressInfo).port;
      const page = PAGES[new URL(request.url ?? "/", "http://fixture.test").pathname];
      response.writeHead(page ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
      response.end(page ? page(`http://localhost:${port}`) : "missing");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    chrome = await headlessBrowser.start();
  }, 60_000);
  afterAll(async () => {
    await chrome?.stop();
    server?.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const call = async (name: string, args: Record<string, unknown> = {}, exec = chrome.exec) => {
    const result = await runCloudComputerTool(cfg, "fixture", name, args, signal, undefined, undefined, exec);
    return { failed: result.isError === true, text: result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n") };
  };
  const open = async (path: string) => {
    const opened = await call("page_open", { url: origin + path });
    expect([path, opened.failed, opened.text]).toEqual([path, false, expect.any(String)]);
    return opened.text;
  };
  const shown = async () => (await call("page_read")).text;

  it("reads and presses the tab on screen, not the newest one in the browser's list", async () => {
    await open("/traps");
    const { targetId } = await browserSend(chrome.port, "Target.createTarget", { url: `${origin}/changes`, background: true }) as { targetId: string };
    await new Promise((settle) => setTimeout(settle, 500));
    expect(await shown()).toMatch(/^Page: Traps /);
    await fetch(`http://127.0.0.1:${chrome.port}/json/close/${targetId}`);
  }, 60_000);

  it("takes the topmost window's tab when two windows each show one", async () => {
    await open("/traps");
    const { targetId } = await browserSend(chrome.port, "Target.createTarget", { url: `${origin}/changes`, newWindow: true }) as { targetId: string };
    await new Promise((settle) => setTimeout(settle, 700));
    const bin = mkdtempSync(join(tmpdir(), "page-hands-xprop-"));
    writeFileSync(join(bin, "xprop"), `#!/bin/sh
case "$*" in
  *_NET_CLIENT_LIST_STACKING*) echo '_NET_CLIENT_LIST_STACKING(WINDOW): window id # 0x1, 0x2' ;;
  *0x2*) echo '_NET_WM_NAME(UTF8_STRING) = "Traps - Chromium"' ;;
  *) echo '_NET_WM_NAME(UTF8_STRING) = "Changes - Chromium"' ;;
esac
`);
    chmodSync(join(bin, "xprop"), 0o755);
    const exec = localExec({ LATERDOG_PAGE_CDP_PORT: String(chrome.port), PATH: `${bin}:${process.env.PATH}` });
    const read = await call("page_read", {}, exec);
    await fetch(`http://127.0.0.1:${chrome.port}/json/close/${targetId}`);
    rmSync(bin, { recursive: true, force: true });
    expect(read.text).toMatch(/^Page: Traps /);
  }, 60_000);

  it("presses and types with real input events", async () => {
    const read = await open("/real");
    expect((await call("page_click", { ref: refIn(read, "button", "Only a real press") })).failed).toBe(false);
    expect((await call("page_fill", { ref: refIn(read, "textbox", "Code"), text: "a7." })).failed).toBe(false);
    const after = await shown();
    expect(after).toContain("pressed for real");
    expect(after).toContain("keys a7.");
    expect(await pageEval(chrome.port, "Real input", "code.value")).toBe("a7.");
    await call("page_fill", { ref: refIn(read, "textbox", "Code"), text: "" });
    expect(await pageEval(chrome.port, "Real input", "code.value")).toBe("");
  }, 60_000);

  it("reads and works inside frames from this and another site, open shadow roots and slots", async () => {
    const read = await open("/frames");
    expect(read).toContain("Text inside the same frame");
    expect(read).toContain("Text inside the cross frame");
    expect(read).toContain("Text in the shadow");
    for (const [kind, label] of [["button", "same frame button"], ["button", "cross frame button"], ["button", "Shadow button"], ["button", "Slotted label"]] as const) {
      const pressed = await call("page_click", { ref: refIn(read, kind, label) });
      expect([label, pressed.failed, pressed.text]).toEqual([label, false, expect.any(String)]);
    }
    for (const label of ["same frame field", "cross frame field", "Shadow field"]) {
      const filled = await call("page_fill", { ref: refIn(read, "textbox", label), text: "Ada" });
      expect([label, filled.failed, filled.text]).toEqual([label, false, expect.any(String)]);
    }
    const after = await shown();
    for (const text of ["same frame pressed", "cross frame pressed", "shadow got Ada", "same got Ada", "cross got Ada"]) expect(after).toContain(text);
    expect(after).toMatch(/^Page: slot pressed /);
    const cross = refIn(read, "textbox", "cross frame field");
    expect((await call("page_text", { ref: cross })).text).toContain("filled");
    expect((await call("page_text", { selector: "#echo" })).text).toContain("same got Ada");
    expect((await call("page_read", { selector: "#said" })).text).toContain("shadow got Ada");
  }, 90_000);

  it("presses nothing when the ref was renamed, hidden, covered or moves away, and says what is there", async () => {
    const read = await open("/traps");
    const archive = refIn(read, "button", "Archive");
    await pageEval(chrome.port, "Traps", "archive.textContent = 'Delete forever'");
    const renamed = await call("page_click", { ref: archive });
    expect(renamed.failed).toBe(true);
    expect(renamed.text).toContain('"Delete forever"');
    expect(renamed.text).toContain("Nothing was pressed");
    await pageEval(chrome.port, "Traps", "archive.textContent = 'Archive'; hide.style.opacity = '0'");
    const hidden = await call("page_click", { ref: refIn(read, "button", "Vanish") });
    expect([hidden.failed, hidden.text]).toEqual([true, expect.stringMatching(/not visible.*Nothing was pressed/)]);
    await pageEval(chrome.port, "Traps", "banner.style.display = 'block'");
    const covered = await call("page_click", { ref: archive });
    expect(covered.failed).toBe(true);
    expect(covered.text).toContain('dialog "Cookie notice"');
    expect(covered.text).toContain("Nothing was pressed");
    await pageEval(chrome.port, "Traps", "banner.style.display = 'none'");
    const moved = await call("page_click", { ref: refIn(read, "button", "Runaway") });
    expect([moved.failed, moved.text]).toEqual([true, expect.stringContaining("Nothing was pressed")]);
    expect(await pageEval(chrome.port, "Traps", "count.textContent")).toBe("presses 0");
    expect((await call("page_click", { ref: archive })).failed).toBe(false);
    expect(await pageEval(chrome.port, "Traps", "count.textContent")).toBe("presses 1");
  }, 90_000);

  it("never lets a ref from an earlier page name something on the next", async () => {
    const first = await open("/traps");
    const archive = refIn(first, "button", "Archive");
    const second = await open("/changes");
    expect(second).not.toContain(`[${archive}]`);
    const stale = await call("page_click", { ref: archive });
    expect([stale.failed, stale.text]).toEqual([true, expect.stringContaining(`No element ${archive}`)]);
  }, 60_000);

  it("answers an action with only what changed, a new tab or a dialog", async () => {
    const read = await open("/changes");
    const pressed = await call("page_click", { ref: refIn(read, "button", "Show choices") });
    expect(pressed.failed).toBe(false);
    expect(pressed.text).toContain("+ Three choices appeared");
    expect(pressed.text).toMatch(/\+ button "Confirm choice" \[e\d+\]/);
    expect(pressed.text).not.toContain(FILLER);
    expect(pressed.text.length).toBeLessThan(400);
    expect((await call("page_click", { ref: refIn(pressed.text, "button", "Confirm choice") })).text).toMatch(/No change seen yet/);
    const beside = await call("page_click", { ref: refIn(read, "link", "Open beside") });
    expect(beside.text).toContain("A new tab opened");
    expect(await shown()).toMatch(/^Page: Real input /);
    const pages = await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json() as Array<{ id: string; title: string }>;
    await fetch(`http://127.0.0.1:${chrome.port}/json/close/${pages.find((page) => page.title === "Real input")!.id}`);
    await new Promise((settle) => setTimeout(settle, 500));
    const again = await shown();
    const asked = await call("page_click", { ref: refIn(again, "button", "Ask me") });
    expect(asked.failed).toBe(false);
    expect(asked.text).toContain("Are you certain?");
    expect(asked.text).toContain("dialog");
    const { id } = (await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json() as Array<{ id: string; title: string }>).find((page) => page.title === "Changes")!;
    await fetch(`http://127.0.0.1:${chrome.port}/json/close/${id}`);
  }, 90_000);

  it("answers a move within one page at once, listing a changed control only once", async () => {
    const read = await open("/within");
    const started = Date.now();
    const moved = await call("page_click", { ref: refIn(read, "link", "Step two") });
    expect(moved.text).toContain("Now at ");
    expect(moved.text).toContain("+ The second step is showing");
    expect(moved.text).not.toContain("The page changed");
    const back = await call("page_back");
    expect(back.text).toContain("Went back.");
    expect(Date.now() - started).toBeLessThan(12_000);
    const agreed = await call("page_click", { ref: refIn(back.text, "checkbox", "Agree") });
    expect(agreed.text).toContain('+ checkbox "Agree" checked');
    expect(agreed.text).not.toContain('- checkbox "Agree"');
    const card = await call("page_click", { ref: refIn(back.text, "link", "Keep for later") });
    expect(card.failed, card.text).toBeFalsy();
    expect(card.text).toContain("#card");
  }, 90_000);

  it("stops a run at a step whose button an earlier step renamed", async () => {
    const read = await open("/changes");
    const drop = refIn(read, "button", "Remove");
    const ran = await call("run_actions", { steps: [{ action: "page_click", ref: drop }, { action: "page_click", ref: drop }] });
    expect(ran.failed).toBe(true);
    expect(ran.text).toContain("Step 2 of 2");
    expect(ran.text).toContain('"Really remove everything"');
  }, 60_000);

  it("keeps password and card values out of every reply, even when the page repeats them", async () => {
    const read = await open("/pay");
    const password = await call("page_fill", { ref: refIn(read, "password", "Password"), text: PASSWORD });
    const card = await call("page_fill", { ref: refIn(read, "textbox", "Card number"), text: CARD });
    const month = await call("page_select", { ref: refIn(read, "select", "Expiry month"), option: "07" });
    const replies = [password, card, month, await call("page_read"), await call("page_text", { selector: "body" }), await call("page_read", { selector: "#preview" })];
    for (const [index, reply] of replies.entries()) {
      expect([index, reply.failed]).toEqual([index, false]);
      for (const secret of [PASSWORD, CARD, "4111 1111 1111 1111"]) expect([index, reply.text.includes(secret)]).toEqual([index, false]);
    }
    expect(replies[3]!.text).not.toContain("chosen: 07");
    expect(await pageEval(chrome.port, "Pay", "[pw.value, card.value, month.value].join(' ')")).toBe(`${PASSWORD} ${CARD} 07`);
  }, 90_000);

  const ran = async (expression: string, title: string) => pageEval(chrome.port, title, expression);
  const click = async (read: string, kind: string, label: string) => call("page_click", { ref: refIn(read, kind, label) });
  const fill = async (read: string, label: string, text: string) => call("page_fill", { ref: refIn(read, "textbox", label), text });

  it("types a new line without pressing Enter, so a message is not sent part way", async () => {
    const read = await open("/chat");
    for (const [label, expression] of [["Message", "document.querySelector('textarea').value"], ["Reply", "document.querySelector('[contenteditable]').innerText"]] as const) {
      const filled = await fill(read, label, "Hi Sam,\nplease do not send this yet");
      expect([label, filled.failed, filled.text]).toEqual([label, false, expect.not.stringContaining("does not hold")]);
      expect(await ran(expression, "Chat")).toMatch(/^Hi Sam,\n+please do not send this yet\n?$/);
    }
    expect(await ran("sent.textContent", "Chat")).toBe("sent nothing");
  }, 90_000);

  it("types punctuation with the keys a keyboard sends, and says when a field drops or changes what was typed", async () => {
    const read = await open("/typing");
    for (const value of ["12.50", "-5.25"]) {
      const filled = await fill(read, "Amount", value);
      expect([value, await ran("amount.value", "Typing")]).toEqual([value, value]);
      expect(filled.text).not.toContain("does not hold");
    }
    await fill(read, "Marks", ";=,-./`[\\]'+_(");
    expect(await ran("codes.join(' ')", "Typing")).toBe("186 187 188 189 190 191 192 219 220 221 222 187 189 57");
    expect((await fill(read, "Price", "10.50")).text).toContain("does not hold exactly that text");
    expect((await fill(read, "Volume", "150")).text).toMatch(/holds 100\b/);
    expect((await fill(read, "Volume", "40")).text).not.toMatch(/holds|does not/);
    const lost = await fill(read, "Full name", "Jonathan");
    expect([lost.failed, lost.text]).toEqual([false, expect.stringContaining("could not be checked")]);
  }, 120_000);

  it("reports only what it saw after a press, and waits for a late change", async () => {
    const read = await open("/after");
    expect((await click(read, "button", "Add to cart")).text).toContain("+ Added to cart");
    const more = await click(read, "button", "More");
    expect(more.text).toMatch(/\+ textbox "Quantity" \(filled\) \[e\d+\] \(value changed\)/);
    const idle = await click(read, "button", "Does nothing");
    expect(idle.text).toContain("No change seen yet");
    expect(idle.text).not.toContain("Nothing readable changed");
    const started = Date.now();
    const late = await click(read, "button", "Ask later");
    expect([late.failed, late.text]).toEqual([false, expect.stringContaining('dialog saying "Sure about this?"')]);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 90_000);

  it("never answers a press that happened as a failure", async () => {
    const left = await click(await open("/after"), "button", "Leave soon");
    expect([left.failed, left.text]).toEqual([false, expect.stringContaining("Clicked")]);
    const wiped = await click(await open("/after"), "button", "Wipe");
    expect([wiped.failed, wiped.text]).toEqual([false, expect.stringMatching(/Clicked e\d+\. .*page_read before/)]);
  }, 90_000);

  it("presses ordinary controls: lifted on hover, nested in one another, or drawn only by what is inside", async () => {
    const read = await open("/shapes");
    for (const [kind, label] of [["button", "Lift a little"], ["button", "Lift slowly"], ["link", "Checkout"], ["button", "Go on"], ["link", "Picture"], ["link", "Floating words"]] as const) {
      const pressed = await click(read, kind, label);
      expect([label, pressed.failed, pressed.text]).toEqual([label, false, expect.any(String)]);
    }
    expect(await ran("log.textContent", "Shapes")).toBe(" small slow checkout wrapped picture floating");
    const other = await click(read, "link", "Cart");
    expect([other.failed, other.text]).toEqual([true, expect.stringContaining('covered at that point by button "Empty the cart"')]);
    expect(await ran("log.textContent", "Shapes")).not.toContain("emptied");
  }, 120_000);

  it("gives refs to links in headings, controls in tables and hidden choices behind their labels", async () => {
    const read = await open("/listing");
    expect(read).toMatch(/## link "Big news" \[e\d+\]/);
    expect(read).toContain("### Latest from the desk");
    expect(read).toMatch(/\| Alice \| link "View" \[e\d+\] button "Delete" \[e\d+\] \|/);
    expect(read).toContain("| Name | Actions |");
    expect(read).not.toContain("Hidden row button");
    refIn(read, "link", "the desk");
    for (const [kind, label] of [["link", "Big news"], ["button", "Delete"], ["radio", "Large"]] as const) {
      const pressed = await click(read, kind, label);
      expect([label, pressed.failed, pressed.text]).toEqual([label, false, expect.any(String)]);
    }
    expect(await ran("[log.textContent, large.checked].join()", "Listing")).toBe(" big delete,true");
    expect(read).toMatch(/radio "Small" \[e\d+\]/);
    expect((await call("page_read", { selector: "h2" })).text).toMatch(/## link "Big news" \[e\d+\]/);
  }, 90_000);

  it("chooses the option asked for, by its words first, and reports the one now shown", async () => {
    const read = await open("/codes");
    const canada = await call("page_select", { ref: refIn(read, "select", "Dialing code"), option: "Canada (+1)" });
    expect(canada.text).toContain("Chose Canada (+1)");
    expect(await ran("code.selectedIndex", "Codes")).toBe(1);
    await call("page_select", { ref: refIn(read, "select", "Step"), option: "2" });
    expect(await ran("step.value", "Codes")).toBe("3");
    await call("page_select", { ref: refIn(read, "select", "Step"), option: "9" });
    expect(await ran("step.value", "Codes")).toBe("9");
    const stubborn = await call("page_select", { ref: refIn(read, "select", "Colour"), option: "Blue" });
    expect(stubborn.text).not.toContain("Chose Blue");
    expect(stubborn.text).toContain("shows Red");
  }, 90_000);

  it("hides a secret before it cuts anything short", async () => {
    const leaked = (reply: { text: string }) => [reply.text.includes(SECRET.slice(0, 7)), reply.text];
    const clean = [false, expect.any(String)];
    const read = await open("/cuts");
    expect(leaked(await click(read, "button", "Grow"))).toEqual(clean);
    expect(leaked(await click(read, "button", "Shrink"))).toEqual(clean);
    await ran(`renamed.textContent = 'w'.repeat(72) + pw.value`, "Cuts");
    expect(leaked(await click(read, "button", "Rename me"))).toEqual(clean);
    await ran("cover.style.display = 'block'", "Cuts");
    const covered = await click(read, "button", "Under the cover");
    expect(covered.text).toContain("covered at that point by dialog");
    expect(leaked(covered)).toEqual(clean);
    await ran("cover.style.display = 'none'", "Cuts");
    const shouted = await click(read, "button", "Shout");
    expect(shouted.text).toContain("dialog saying");
    expect(leaked(shouted)).toEqual(clean);
    const pages = await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json() as Array<{ id: string; title: string }>;
    for (const page of pages.filter((each) => each.title === "Cuts")) await fetch(`http://127.0.0.1:${chrome.port}/json/close/${page.id}`);
    const long = await open("/long");
    expect(long).toContain("[cut at 8000 characters");
    expect(leaked({ text: long })).toEqual(clean);
  }, 120_000);

  it("leaves a password sent in an address out of every printed address", async () => {
    for (const [label, button, parameter] of [["Password", "Sign in", "pw"], ["Secret word", "Search in", "q"]] as const) {
      const read = await open("/signin");
      await call("page_fill", { ref: refIn(read, "password", label), text: SECRET });
      const sent = await click(read, "button", button);
      expect([parameter, sent.text.includes("Hunter2"), sent.text]).toEqual([parameter, false, expect.stringContaining(`${parameter}=•••`)]);
      if (parameter === "pw") expect((await shown())).toContain("pw=•••");
      expect((await shown())).not.toContain("Zebra9&");
    }
    const opened = await call("page_open", { url: `${origin}/welcome?access_token=abc123def&page=2` });
    expect(opened.text).toContain("access_token=•••&page=2");
    const screen = await call("open_url", { url: `${origin}/welcome?pwd=abc123def` });
    expect(screen.text).not.toContain("abc123def&");
    expect(screen.text).toContain("pwd=•••");
  }, 120_000);
});

describe.skipIf(!headlessBrowser.available())("page tools with a window that does not answer", () => {
  let chrome: HeadlessBrowser;
  let server: Server;
  let origin = "";

  beforeAll(async () => {
    server = createServer((request, response) => {
      const page = PAGES[new URL(request.url ?? "/", "http://fixture.test").pathname];
      response.writeHead(page ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
      response.end(page ? page("") : "missing");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    chrome = await headlessBrowser.start();
  }, 60_000);
  afterAll(async () => {
    await chrome?.stop();
    server?.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const call = async (name: string, args: Record<string, unknown> = {}, exec = chrome.exec) => {
    const result = await runCloudComputerTool(cfg, "fixture", name, args, signal, undefined, undefined, exec);
    return { failed: result.isError === true, text: result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n") };
  };

  it("keeps working on the tab on screen when a tab behind it is busy", async () => {
    await call("page_open", { url: `${origin}/compose` });
    const { targetId } = await browserSend(chrome.port, "Target.createTarget", { url: `${origin.replace("127.0.0.1", "localhost")}/busy`, background: true }) as { targetId: string };
    await new Promise((settle) => setTimeout(settle, 1500));
    const read = await call("page_read");
    await browserSend(chrome.port, "Target.closeTarget", { targetId });
    expect([read.failed, read.text]).toEqual([false, expect.stringMatching(/^Page: Compose /)]);
  }, 90_000);

  it("does nothing in another window while a dialog waits, unless that window is the one on top", async () => {
    await call("page_open", { url: `${origin}/danger` });
    const release = await dialogHeld(chrome.port, "Danger");
    await browserSend(chrome.port, "Target.createTarget", { url: `${origin}/compose`, newWindow: true });
    await new Promise((settle) => setTimeout(settle, 700));
    for (const [name, args] of [["page_press", { key: "Enter" }], ["page_read", {}], ["page_back", {}]] as const) {
      const refused = await call(name, args);
      expect([name, refused.failed, refused.text]).toEqual([name, true, expect.stringContaining("dialog or a busy page")]);
    }
    expect(await pageEval(chrome.port, "Compose", "sent.textContent")).toBe("unsent");
    const bin = mkdtempSync(join(tmpdir(), "page-hands-xprop-"));
    writeFileSync(join(bin, "xprop"), `#!/bin/sh
case "$*" in
  *_NET_CLIENT_LIST_STACKING*) echo '_NET_CLIENT_LIST_STACKING(WINDOW): window id # 0x1, 0x2' ;;
  *0x2*) echo '_NET_WM_NAME(UTF8_STRING) = "Compose - Chromium"' ;;
  *) echo '_NET_WM_NAME(UTF8_STRING) = "Danger - Chromium"' ;;
esac
`);
    chmodSync(join(bin, "xprop"), 0o755);
    const above = await call("page_read", {}, localExec({ LATERDOG_PAGE_CDP_PORT: String(chrome.port), PATH: `${bin}:${process.env.PATH}` }));
    rmSync(bin, { recursive: true, force: true });
    release();
    expect([above.failed, above.text]).toEqual([false, expect.stringMatching(/^Page: Compose /)]);
  }, 120_000);
});
