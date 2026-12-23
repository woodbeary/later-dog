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
      const page = PAGES[request.url ?? ""];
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
    expect((await call("page_click", { ref: refIn(pressed.text, "button", "Confirm choice") })).text).toMatch(/Nothing readable changed/);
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
});
