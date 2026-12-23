import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runCloudComputerTool } from "../../server/cloud-computer-tools.ts";
import type { AppConfig } from "../../server/config.ts";
import { runPageAgent } from "../../server/laterdog/page-tools.ts";
import { chromiumPath, freePort, headlessBrowser, localExec, refIn, type HeadlessBrowser } from "./no-vision.ts";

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
  "/onload": () => html("Onload", `<p>Before</p><script>alert("Session ends soon")</script><p>After</p>`),
  "/armed": () => html("Armed", `<p>Still here</p><script>fetch("/ring").then(() => alert("Are you still there?"));</script>`),
  "/jumps": () => html("Jumps", `<p>Start</p><script>addEventListener("hashchange", () => alert("Jumped"));</script>`),
  "/asks": () => html("Asks", `<label>Plan <select id="plan"><option>Basic</option><option>Pro</option></select></label><label>Seat <select id="seat"><option>Aisle</option><option>Window</option></select></label>
<script>plan.addEventListener("change", () => confirm("Switch plans?"));
seat.addEventListener("change", () => setTimeout(() => { seat.selectedIndex = 0; alert("That seat is taken"); }, 700));</script>`),
  "/later": () => html("Later", `<label>Shade <select id="shade"><option>Red</option><option>Blue</option></select></label>
<label>Finish <select id="finish"><option>Red</option><option>Blue</option></select></label>
<label>Trim <select id="trim"><option>Red</option><option>Blue</option></select></label>
<script>shade.addEventListener("change", () => setTimeout(() => { shade.selectedIndex = 0; }, 100));
finish.addEventListener("change", () => setTimeout(() => { finish.selectedIndex = 0; }, 800));
trim.addEventListener("change", () => setTimeout(() => { trim.replaceWith("Saved"); }, 100));</script>`),
  "/compose": () => html("Compose", `<form onsubmit="event.preventDefault(); sent.textContent = 'sent';"><input aria-label="Note" value="draft" autofocus><button>Send</button></form><p id="sent">unsent</p>`),
  "/busy": () => html("Busy", `<p>Busy page</p><script>setTimeout(() => { for (;;) {} }, 100);</script>`),
  "/nested": () => html("Nested", `<style>.box{width:60px;height:30px;margin:0;padding:0}.flush{display:inline-block;padding:0;margin:4px;line-height:0;vertical-align:top}.stack{position:relative;width:60px;height:30px}.stack button{position:absolute;inset:0;margin:0}</style>
<a href="#mug" onclick="said('mug')">Blue mug<button style="display:none" aria-label="Delete item"></button><span hidden>Delete forever</span><svg style="display:none"><title>Empty the bin</title></svg></a>
<a href="#kettle" onclick="said('kettle')" style="display:block;position:relative;width:260px;height:60px">Red kettle<button style="position:absolute;top:0;right:0;margin:0" onclick="event.preventDefault(); event.stopPropagation(); said('saved')">Save to favorites</button></a>
<a class="flush" href="#bare" onclick="said('bare')"><button class="box" onclick="event.preventDefault(); event.stopPropagation(); said('trashed')"><svg width="10" height="10"></svg></button></a>
<div role="button" class="stack" onclick="said('row')"><button class="box" onclick="event.stopPropagation(); said('removed')"></button></div>
<a class="flush" href="#spanned" onclick="said('spanned')"><span onclick="event.preventDefault(); event.stopPropagation(); said('wiped')" style="display:block;width:60px;height:30px"></span></a>
<a href="#photo" aria-labelledby="inner" onclick="said('photo')"><button id="inner" onclick="event.preventDefault(); event.stopPropagation(); said('unphotoed')">Remove photo</button></a>
<label>I agree to the <a href="#terms" onclick="said('terms')">terms</a> <input type="checkbox"></label>
<p><button class="box"><img alt="Remove row" style="width:10px;height:10px"></button><button class="box"><svg width="10" height="10"><title>Clear list</title></svg></button><button class="box"><span title="Archive all" style="display:inline-block;width:10px;height:10px"></span></button></p>
<p id="log"></p><script>function said(word) { log.textContent += " " + word; }</script>`),
  "/wordy": () => html("Wordy", `<a href="#long" onclick="said('long')">${"word ".repeat(1500)}</a><p id="log"></p><script>function said(word) { log.textContent += " " + word; }</script>`),
  "/keys": () => html("Keys", `<input aria-label="Code" id="code"><p id="seen">none</p><script>const list = []; addEventListener("keydown", (event) => { event.preventDefault(); list.push(event.key); seen.textContent = list.join(" "); });</script>`),
  "/emoji": () => html("Emoji", `<p>a${"\u{1F600}".repeat(600)}</p>`),
  "/toggles": () => html("Toggles", `<input type="checkbox" role="button" id="menu" aria-label="Main menu" style="position:absolute;opacity:0"><label for="menu">Open</label>
<p><input type="checkbox" role="button" id="mute"><label for="mute">Mute sound</label></p>
<p><button type="button" role="checkbox" aria-checked="false" value="on" id="terms" style="width:24px;height:24px" onclick="this.setAttribute('aria-checked', 'true')"></button><label for="terms">Accept terms</label></p>
<input type="submit" value="Send it" aria-label="Send the form"><button type="button" value="on" role="switch" style="width:24px;height:24px"></button>
<label>Rating <button type="button" style="width:24px;height:24px"></button><button type="button" style="width:24px;height:24px"></button></label>`),
  "/tall": () => html("Tall", `<nav style="position:fixed;top:0;left:0;right:0;background:#eee">Corner store <a href="#cart">Cart</a></nav><h1 style="margin-top:70px">Catalogue</h1>
${Array.from({ length: 150 }, (_, index) => `<p id="p${index + 1}">Item ${index + 1}: a sturdy thing for the house <button onclick="said('${index + 1}')">Buy ${index + 1}</button></p>`).join("")}
<p><a href="#skip" style="position:absolute;left:-9999px">Skip back</a></p><p>The last line of the page</p><p id="log"></p><script>function said(word) { log.textContent += " " + word; }</script>`),
  "/closed": () => html("Closed", `<p>Open words</p><x-card></x-card><script>customElements.define("x-card", class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: "closed" }).innerHTML = "<button>Closed action</button>"; } });</script>`),
  "/sealed": () => html("Sealed", `<p>Open words</p><div id="host"></div><script>host.attachShadow({ mode: "closed" }).innerHTML = "<p>Sealed words</p>";</script>`),
  "/bare-words": () => html("Bare words", `<p>Open words</p><div id="host"></div><script>host.attachShadow({ mode: "closed" }).textContent = "Only words";</script>`),
  "/wrapped": () => html("Wrapped", `<x-wrap><p>Slotted words</p></x-wrap><div id="away" style="display:none"></div><div id="bare"></div><input type="range"><video controls></video>
<script>customElements.define("x-wrap", class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: "closed" }).innerHTML = "<style>:host{display:block}</style><slot></slot>"; } });
away.attachShadow({ mode: "closed" }).innerHTML = "<p>Put away</p>"; bare.attachShadow({ mode: "closed" }).innerHTML = "<style>p{}</style>";</script>`),
  "/covered": () => html("Covered", `<style>.field{position:relative;width:220px;height:34px;margin:6px}.field>input,.field>select,.over{position:absolute;left:0;top:0;width:220px;height:34px;margin:0;padding:0;box-sizing:border-box}.over{background:#fff;line-height:34px}.tick{width:20px;height:20px}</style>
<div class="field"><input id="email"><label class="over" for="email">Email address</label></div>
<div class="field"><input type="checkbox" id="news" class="tick" style="width:20px;height:20px" aria-label="Newsletter"><label class="over tick" for="news"></label></div>
<div class="field"><select id="country"><option>France</option><option>Spain</option></select><label class="over" for="country">Country</label></div>
<label class="field" style="display:block"><input type="checkbox" id="keep" style="width:20px;height:20px"><span class="over tick"></span><span style="margin-left:28px">Remember me</span></label>
<div class="field"><input id="order" aria-label="Order code"><label class="over" for="order" style="text-align:center">Order <a href="#help" style="display:inline-block;width:80px">help</a></label></div>
<div class="field"><input aria-label="Loose field"><span class="over">Floating words</span></div>
<div class="field"><input aria-label="Other field"><label class="over" for="news">Someone else's label</label></div>
<div class="field"><input id="cleared" aria-label="Cleared field"><label class="over" for="cleared"><button style="display:block;width:100%;height:100%;margin:0">Clear</button></label></div>`),
  "/wrappers": () => html("Wrappers", `<style>.wide{display:block;width:200px;margin:0;padding:0}.pad{display:block;padding:10px}</style>
<a class="wide" href="#report" onclick="said('report')"><div tabindex="0" class="pad">Open report</div></a>
<a class="wide" href="#draft" onclick="said('draft')"><span onclick="said('span')" class="pad">Delete draft</span></a>
<button onclick="said('saved')" style="padding:0;border:0"><div tabindex="0" class="pad">Save all</div></button>
<a class="wide" href="#mug" onclick="said('mug')"><h4 style="margin:0;height:40px">Blue mug</h4><div tabindex="0" aria-label="Favorite" style="height:20px"></div></a>
<p id="log"></p><script>function said(word) { log.textContent += " " + word; }</script>`),
  "/cards": () => html("Cards", `<style>.card{display:block;position:relative;width:240px;margin:6px;background:linear-gradient(#ddd,#bbb)}.low{height:30px;margin-top:40px}.all{position:absolute;inset:0}</style>
<a class="card" href="/welcome?from=shelf"><div tabindex="0" class="low" id="quick">Quick add</div></a>
<a class="card" href="#vector"><svg width="240" height="40"><rect width="240" height="40"/></svg><div tabindex="0" class="low" style="margin:0" id="peek">Quick view</div></a>
<a class="card" href="/welcome"><img alt="" style="display:block;width:240px;height:40px;background:#999"><div onclick="said('added'); event.preventDefault()">Add to cart</div></a>
<a class="card" href="#whole" style="height:40px"><div tabindex="0" class="all">Cover all</div></a>
<p id="log"></p><script>function said(word) { log.textContent += " " + word; }
quick.addEventListener("click", (event) => { event.preventDefault(); said("quick"); });
peek.addEventListener("click", (event) => { event.preventDefault(); said("peek"); });</script>`),
  "/addresses": (other) => html("Addresses", `<style>a{display:inline-block;width:30px;height:20px;background:#ccc}</style>
<a href="/shop/blue-mug?size=2"></a><a href="${other}/away"></a><a href="/reset?token=abc123def&step=2"></a>
<a href="/catalogue/outdoor-living/garden-furniture-and-accessories/benches/oak-one"></a><a href="/catalogue/outdoor-living/garden-furniture-and-accessories/benches/oak-two"></a>
<a href="#"></a><a href="javascript:void('script words')"></a><a href="mailto:sam@example.test"></a>
<h2><a href="/shop/banner"></a></h2>`),
  "/faced": () => html("Faced", `<style>.face{position:relative;width:200px;height:34px;margin:6px;border:1px solid #999}.face select,.face .over{position:absolute;inset:0;width:100%;height:100%;margin:0}.face select{opacity:0}.over{background:#fff}</style>
<div class="face"><span>France</span><select aria-label="Country" id="country"><option>France</option><option>Spain</option></select></div>
<div class="face"><select aria-label="Colour" id="colour"><option>Red</option><option>Blue</option></select><span class="over" style="pointer-events:none">Red</span></div>
<div class="face"><select aria-label="Size" id="size"><option>Small</option><option>Large</option></select><span class="over">Small</span></div>
<div style="opacity:0"><select aria-label="Faded panel" id="faded"><option>One</option><option>Two</option></select></div>
<select aria-label="Unseen list" id="unseen" style="visibility:hidden"><option>Ash</option><option>Oak</option></select>`),
  "/combos": () => html("Combos", `<span id="country">Country</span><div role="combobox" aria-labelledby="country" tabindex="0" onclick="this.textContent='Spain'">Portugal</div>
<span id="size">Size</span><div role="combobox" aria-labelledby="size picked" tabindex="0"><span id="picked">Medium</span></div>
<div role="combobox" aria-label="Colour" tabindex="0">Green</div>
<span id="city">City</span><input role="combobox" aria-labelledby="city" value="Lisbon">
<span id="number">Card number</span><div role="combobox" aria-labelledby="number" tabindex="0">${CARD}</div>`),
  "/folded": () => html("Folded", `<style>.shown::details-content{content-visibility:visible}.gone::details-content{display:none}.shut::details-content{content-visibility:hidden}.ghost::details-content{content-visibility:visible;visibility:hidden}</style>
<details class="shown"><summary>Always there</summary>Revealed bare words <p>Revealed paragraph</p><button onclick="document.title = 'revealed pressed'">Revealed button</button></details>
<details open class="gone"><summary>Emptied</summary>Tucked away bare <p>Tucked away paragraph</p></details>
<details open class="shut"><summary>Held shut</summary>Skipped held bare <p>Skipped held paragraph</p></details>
<details class="ghost"><summary>Ghost</summary>Unseen ghost bare <p>Unseen ghost paragraph</p><p style="visibility:visible">Ghost line that shows</p></details>
<details><summary>More</summary>Tucked bare words <p>Tucked paragraph</p><button>Tucked button</button></details>
<div style="content-visibility:hidden">Skipped bare words <p>Skipped paragraph</p><button>Skipped button</button></div>
<table><tr><td>Row one</td></tr><tr style="visibility:hidden"><td>Unseen words <button>Unseen button</button></td></tr><tr style="visibility:hidden"><td style="visibility:visible">Shown again</td></tr><tr><td style="visibility:hidden">Unseen beside <span style="visibility:visible">peeking</span><button>Unseen too</button></td></tr></table>
<details open><summary>Open one</summary>Open words</details>`),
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

async function dialogHeld(port: number, title: string): Promise<(answer?: boolean) => void> {
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ title: string; webSocketDebuggerUrl: string }>;
  const socket = new WebSocket(pages.find((page) => page.title === title)!.webSocketDebuggerUrl);
  await new Promise((ready, fail) => { socket.addEventListener("open", ready); socket.addEventListener("error", fail); });
  const opened = new Promise<void>((done) => socket.addEventListener("message", (event) => {
    if (JSON.parse(String(event.data)).method === "Page.javascriptDialogOpening") done();
  }));
  socket.send(JSON.stringify({ id: 1, method: "Page.enable" }));
  socket.send(JSON.stringify({ id: 2, method: "Runtime.evaluate", params: { expression: "setTimeout(() => confirm('Delete everything?'), 10), 1" } }));
  await opened;
  return (answer) => {
    if (answer) socket.send(JSON.stringify({ id: 3, method: "Page.handleJavaScriptDialog", params: { accept: true } }));
    socket.close();
  };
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
    expect(asked.text).toContain("an alert dialog");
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
    expect(back.text).toMatch(/button "Keep for later" \[e\d+\]/);
    const card = await call("page_click", { ref: refIn(back.text, "link", "#card") });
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
    for (const [kind, label] of [["button", "Lift a little"], ["button", "Lift slowly"], ["button", "Checkout"], ["link", "Go on"], ["link", "Picture"], ["link", "Floating words"], ["link", "Cart"]] as const) {
      const pressed = await click(read, kind, label);
      expect([label, pressed.failed, pressed.text]).toEqual([label, false, expect.any(String)]);
    }
    expect(await ran("log.textContent", "Shapes")).toBe(" small slow checkout wrapped picture floating cart");
    expect(read).toMatch(/button "Empty the cart" \[e\d+\]/);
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
    expect(canada.text).toMatch(/^Chose Canada \(\+1\) in e\d+\.$/);
    expect(await ran("code.selectedIndex", "Codes")).toBe(1);
    await call("page_select", { ref: refIn(read, "select", "Step"), option: "2" });
    expect(await ran("step.value", "Codes")).toBe("3");
    await call("page_select", { ref: refIn(read, "select", "Step"), option: "9" });
    expect(await ran("step.value", "Codes")).toBe("9");
    const stubborn = await call("page_select", { ref: refIn(read, "select", "Colour"), option: "Blue" });
    expect(stubborn.text).not.toContain("Chose Blue");
    expect(stubborn.text).toContain("shows Red");
    expect(stubborn.text).not.toContain("No change seen");
  }, 90_000);

  it("reads a list again after the wait before saying an option was chosen", async () => {
    const read = await open("/later");
    for (const label of ["Shade", "Finish"]) {
      const undone = await call("page_select", { ref: refIn(read, "select", label), option: "Blue" });
      expect([label, undone.failed, undone.text]).toEqual([label, false, expect.stringMatching(/^The page did not keep that choice: e\d+ shows Red\./)]);
    }
    const quiet = await runPageAgent(chrome.exec, "page_select", { ref: refIn(read, "select", "Shade"), option: "Blue" }, signal, undefined, true);
    expect(quiet.result.content).toEqual([{ type: "text", text: expect.stringContaining("shows Red") }]);
    const gone = await call("page_select", { ref: refIn(read, "select", "Trim"), option: "Blue" });
    expect(gone.text).not.toContain("Chose Blue");
    expect(gone.text).toMatch(/^Choosing in e\d+ began, but the list could not be read again; page_read before going on\./);
  }, 90_000);

  const moreBelow = /\[\d+ lines? below; page_read with from: (\d+)/;
  const readFrom = (reply: string) => Number(moreBelow.exec(reply)?.[1] ?? 0);

  const refOn = async (selector: string, title: string) => String(await ran(`document.querySelector('${selector}').getAttribute('data-ld-ref')`, title));

  it("gives every control its own ref and its own name, never a nested one's or a hidden one's", async () => {
    const read = await open("/nested");
    for (const line of [/link "Blue mug" \[e\d+\]/, /link "Red kettle" \[e\d+\]/, /button "Save to favorites" \[e\d+\]/, /button "Remove photo" \[e\d+\]/, /link "terms" \[e\d+\]/, /checkbox "I agree to the" \[e\d+\]/, /button "Remove row" \[e\d+\]/, /button "Clear list" \[e\d+\]/, /button "Archive all" \[e\d+\]/]) expect(read).toMatch(line);
    for (const word of ["Delete item", "Delete forever", "Empty the bin"]) expect([word, read.includes(word)]).toEqual([word, false]);
    for (const goes of ["#bare", "#spanned", "#photo"]) expect(read).toMatch(new RegExp(`link "${goes}" \\[e\\d+\\]`));
    expect(read).not.toContain('link ""');
    for (const selector of ['[href="#bare"] button', ".stack button", '[href="#spanned"] span']) expect(read).toContain(`button "" [${await refOn(selector, "Nested")}]`);
  }, 90_000);

  it("presses only the element a ref names, and names the inner ref when nested controls cover it", async () => {
    await open("/nested");
    const nested = [['[href="#bare"]', '[href="#bare"] button'], [".stack", ".stack button"], ['[href="#spanned"]', '[href="#spanned"] span']] as const;
    for (const [outer, inner] of nested) {
      const refused = await call("page_click", { ref: await refOn(outer, "Nested") });
      const named = await refOn(inner, "Nested");
      expect([outer, refused.failed, refused.text]).toEqual([outer, true, expect.stringMatching(new RegExp(`\\[${named}\\].*Nothing was pressed\\. Use ${named} `))]);
    }
    expect(await ran("log.textContent", "Nested")).toBe("");
    for (const [, inner] of nested) expect((await call("page_click", { ref: await refOn(inner, "Nested") })).failed).toBe(false);
    for (const selector of ['[href="#mug"]', '[href="#kettle"]', '[href="#kettle"] button', '[href="#photo"]', '[href="#terms"]']) {
      const pressed = await call("page_click", { ref: await refOn(selector, "Nested") });
      expect([selector, pressed.failed, pressed.text]).toEqual([selector, false, expect.any(String)]);
    }
    expect(await ran("log.textContent", "Nested")).toBe(" trashed removed wiped mug kettle saved photo terms");
  }, 120_000);

  it("presses nothing by a ref it never printed", async () => {
    const first = await open("/wordy");
    const ref = await refOn('[href="#long"]', "Wordy");
    expect(first).not.toContain(`[${ref}]`);
    const refused = await call("page_click", { ref });
    expect([refused.failed, refused.text]).toEqual([true, expect.stringContaining("was not in a reading")]);
    let piece = first;
    for (let rounds = 0; rounds < 4 && !piece.includes(`[${ref}]`); rounds += 1) piece = (await call("page_read", { from: readFrom(piece) })).text;
    expect(piece).toContain(`[${ref}]`);
    expect((await call("page_click", { ref })).failed).toBe(false);
    expect(await ran("log.textContent", "Wordy")).toBe(" long");
  }, 90_000);

  it("presses the key a dog names by another of its names, and no key it does not know", async () => {
    const read = await open("/keys");
    await click(read, "textbox", "Code");
    for (const key of ["Return", "Esc", "del", "Up", "pagedown", "f5", "a"]) expect([key, (await call("page_press", { key })).failed]).toEqual([key, false]);
    expect(await ran("seen.textContent", "Keys")).toBe("Enter Escape Delete ArrowUp PageDown F5 a");
    const unknown = await call("page_press", { key: "Nonsense" });
    expect([unknown.failed, unknown.text]).toEqual([true, expect.stringMatching(/no key called Nonsense.*Nothing was pressed/)]);
    expect(await ran("seen.textContent", "Keys")).toBe("Enter Escape Delete ArrowUp PageDown F5 a");
  }, 90_000);

  it("names a checkbox-style button by its label, not its value, and shows that it was switched", async () => {
    const read = await open("/toggles");
    for (const name of ["Main menu", "Mute sound", "Accept terms", "Send it"]) expect(read).toMatch(new RegExp(`button "${name}" \\[e\\d+\\]`));
    expect(read).not.toContain('button "on"');
    expect(read.match(/button "Rating"/g)).toHaveLength(1);
    expect((await click(read, "button", "Accept terms")).text).toContain('+ button "Accept terms" checked');
    expect((await click(read, "button", "Mute sound")).text).toContain('+ button "Mute sound" checked');
    expect((await click(read, "button", "Main menu")).text).toContain('+ button "Main menu" checked');
  }, 90_000);

  it("reads a long page from what is on screen, says what is left out, and pages through the rest", async () => {
    const first = await open("/tall");
    expect(first.length).toBeLessThan(3_900);
    expect(first).toContain("Corner store");
    expect(first).toContain("Item 1:");
    expect(first).not.toContain("The last line of the page");
    expect(first).toMatch(moreBelow);
    expect(first).not.toContain("above");
    const firstBuy = refIn(first, "button", "Buy 1");

    await ran("p80.scrollIntoView({ block: 'start' }), scrollBy(0, -60), 1", "Tall");
    const middle = await shown();
    expect(middle.length).toBeLessThan(3_900);
    expect(middle).toContain("Corner store");
    expect(middle).toContain("Item 80:");
    expect(middle).not.toContain("Item 40:");
    expect(middle).toMatch(/\[\d+ lines skipped; page_read with from: \d+\]/);
    expect(middle.indexOf("Corner store")).toBeLessThan(middle.indexOf("skipped"));
    expect(middle.indexOf("skipped")).toBeLessThan(middle.indexOf("Item 80:"));
    expect((await call("page_click", { ref: refIn(middle, "button", "Buy 80") })).failed).toBe(false);
    expect((await call("page_click", { ref: firstBuy })).failed).toBe(false);
    expect(await ran("log.textContent", "Tall")).toBe(" 80 1");

    await ran("scrollTo(0, document.body.scrollHeight), 1", "Tall");
    const end = await shown();
    expect(end).toContain("The last line of the page");
    expect(end).not.toMatch(moreBelow);
    expect(end.indexOf("skipped")).toBeGreaterThan(-1);
    expect(end).toContain('link "Skip back"');
    expect(end.match(/lines? skipped/g)).toHaveLength(1);

    let piece = (await call("page_read", { from: 1 })).text;
    const seen: string[] = [];
    for (let rounds = 0; rounds < 12; rounds += 1) {
      expect(piece.length).toBeLessThan(3_900);
      seen.push(...[...piece.matchAll(/Item (\d+):/g)].map((found) => found[1]!));
      const from = readFrom(piece);
      if (!from) break;
      piece = (await call("page_read", { from })).text;
      expect(piece).toMatch(/\[\d+ lines above; page_read with from: 1\]/);
    }
    expect(seen).toEqual(Array.from({ length: 150 }, (_, index) => String(index + 1)));
    expect(piece).toContain("The last line of the page");
    const narrowed = (await call("page_read", { selector: "#p120" })).text;
    expect(narrowed).toContain("Item 120:");
    expect(narrowed).not.toMatch(/lines? (above|below|skipped)/);
    expect((await call("page_read", { from: 100_000 })).text).toMatch(/\[\d+ lines above/);
  }, 120_000);

  it("reads a short page whole", async () => {
    const read = await open("/shapes");
    for (const line of ['button "Lift a little"', 'link "Floating words"', 'link "Cart"']) expect(read).toContain(line);
    expect(read).not.toMatch(/lines? (above|below|skipped)/);
  }, 60_000);

  it("never cuts a character in half when it splits a long line", async () => {
    const read = await open("/emoji");
    expect(read.isWellFormed()).toBe(true);
    expect(read).toContain("\u{1F600}\u{1F600}");
  }, 60_000);

  it("says when part of a page is sealed in a closed shadow root, and only then", async () => {
    for (const path of ["/closed", "/sealed", "/bare-words"]) expect([path, await open(path)]).toEqual([path, expect.stringContaining("closed shadow root")]);
    for (const path of ["/wrapped", "/frames", "/real"]) expect([path, (await open(path)).includes("closed shadow root")]).toEqual([path, false]);
  }, 90_000);

  it("presses a control through its own label or mark, and nothing through anyone else's", async () => {
    const read = await open("/covered");
    for (const [name, args] of [
      ["page_fill", { ref: refIn(read, "textbox", "Email address"), text: "sam@example.test" }],
      ["page_click", { ref: refIn(read, "checkbox", "Newsletter") }],
      ["page_select", { ref: refIn(read, "select", "Country"), option: "Spain" }],
      ["page_click", { ref: refIn(read, "checkbox", "Remember me") }],
      ["page_fill", { ref: refIn(read, "textbox", "Order code"), text: "A-17" }],
    ] as const) {
      const done = await call(name, args);
      expect([name, args, done.failed, done.text]).toEqual([name, args, false, expect.any(String)]);
    }
    expect(await ran("[email.value, news.checked, country.value, keep.checked, order.value, location.hash].join()", "Covered")).toBe("sam@example.test,true,Spain,true,A-17,");
    for (const label of ["Loose field", "Other field", "Cleared field"]) {
      const refused = await fill(read, label, "nothing");
      expect([label, refused.failed, refused.text]).toEqual([label, true, expect.stringMatching(/is covered at that point by .*Nothing was typed/)]);
    }
    expect(await ran("news.checked", "Covered")).toBe(true);
  }, 120_000);

  it("keeps every wrapper a control of its own, and names a link with no words by where it goes", async () => {
    const read = await open("/wrappers");
    for (const line of [/link "#report" \[e\d+\]/, /button "Open report" \[e\d+\]/, /link "#draft" \[e\d+\]/, /button "Delete draft" \[e\d+\]/, /button "" \[e\d+\]/, /button "Save all" \[e\d+\]/, /link "Blue mug" \[e\d+\]/, /button "Favorite" \[e\d+\]/]) expect(read).toMatch(line);
    for (const word of ['link "Open report"', 'link "Delete draft"', 'link ""']) expect([word, read.includes(word)]).toEqual([word, false]);
    expect(read.match(/"Save all"/g)).toHaveLength(1);
    for (const [kind, label, held] of [["link", "#report", "Open report"], ["link", "#draft", "Delete draft"], ["button", "", "Save all"]] as const) {
      const refused = await click(read, kind, label);
      const inner = refIn(read, "button", held);
      expect([label, refused.failed, refused.text]).toEqual([label, true, expect.stringContaining(`button "${held}" [${inner}] inside it. Nothing was pressed. Use ${inner} `)]);
    }
    expect(await ran("log.textContent", "Wrappers")).toBe("");
    for (const held of ["Open report", "Delete draft", "Save all"]) expect((await click(read, "button", held)).failed).toBe(false);
    expect(await ran("log.textContent", "Wrappers")).toBe(" report span draft saved");
  }, 120_000);

  it("never gives a card link the words of a control laid on it", async () => {
    const read = await open("/cards");
    for (const goes of ["/welcome?from=shelf", "#vector", "/welcome", "#whole"]) expect(read).toContain(`link "${goes}" [`);
    for (const held of ["Quick add", "Quick view", "Add to cart", "Cover all"]) {
      expect(read).toMatch(new RegExp(`button "${held}" \\[e\\d+\\]`));
      expect(read).not.toContain(`link "${held}"`);
    }
    for (const held of ["Quick add", "Quick view", "Add to cart"]) expect((await click(read, "button", held)).failed).toBe(false);
    expect(await ran("log.textContent", "Cards")).toBe(" quick peek added");
    const refused = await click(read, "link", "#whole");
    const inner = refIn(read, "button", "Cover all");
    expect([refused.failed, refused.text]).toEqual([true, expect.stringContaining(`button "Cover all" [${inner}] inside it. Nothing was pressed. Use ${inner} `)]);
    expect(await ran("location.hash", "Cards")).toBe("");
    expect((await click(read, "link", "#vector")).failed).toBe(false);
    expect(await ran("[location.hash, log.textContent].join()", "Cards")).toBe("#vector, quick peek added");
  }, 120_000);

  it("says where a link with no words goes, briefly, apart from its neighbours and with secrets masked", async () => {
    const read = await open("/addresses");
    const named = [...read.matchAll(/link "([^"]*)" \[e\d+\]/g)].map((found) => found[1]!);
    expect(named).toEqual([
      "/shop/blue-mug?size=2",
      expect.stringMatching(/^localhost:\d+\/away$/),
      "/reset?token=•••&step=2",
      expect.stringMatching(/^\/catalogue\/outdoor-living\/garden-furniture-and-accessories…[a-z0-9]+$/),
      expect.stringMatching(/^\/catalogue\/outdoor-living\/garden-furniture-and-accessories…[a-z0-9]+$/),
      "#",
      "javascript:",
      "mailto:sam@example.test",
      "/shop/banner",
    ]);
    expect(named[3]).not.toBe(named[4]);
    expect(read).not.toContain("abc123def");
    expect(read).not.toContain("script words");
    expect(read).toMatch(/## link "\/shop\/banner" \[e\d+\]/);
    const refused = await click(read, "link", "/shop/blue-mug?size=2");
    expect([refused.failed, refused.text]).toEqual([false, expect.stringContaining("Clicked")]);
    const again = await open("/addresses");
    await ran("document.querySelector('[href=\"/shop/blue-mug?size=2\"]').href = '/danger', 1", "Addresses");
    const moved = await click(again, "link", "/shop/blue-mug?size=2");
    expect([moved.failed, moved.text]).toEqual([true, expect.stringContaining('is now link "/danger", not link "/shop/blue-mug?size=2"')]);
  }, 90_000);

  it("chooses in a list made invisible over its face, only when the press reaches it", async () => {
    const read = await open("/faced");
    for (const [label, option] of [["Country", "Spain"], ["Colour", "Blue"]] as const) {
      const chosen = await call("page_select", { ref: refIn(read, "select", label), option });
      expect([label, chosen.failed, chosen.text]).toEqual([label, false, expect.stringContaining(`Chose ${option}`)]);
    }
    for (const [label, option, why] of [["Size", "Large", "is covered at that point by"], ["Faded panel", "Two", "is not visible"]] as const) {
      const refused = await call("page_select", { ref: refIn(read, "select", label), option });
      expect([label, refused.failed, refused.text]).toEqual([label, true, expect.stringMatching(new RegExp(`${why}.*Nothing was chosen`))]);
    }
    expect(read).not.toContain("Unseen list");
    expect(await ran("[country.value, colour.value, size.value, faded.value].join()", "Faced")).toBe("Spain,Blue,Small,One");
  }, 120_000);

  it("names a combobox by its label and shows what it holds, unless that is a secret", async () => {
    const read = await open("/combos");
    for (const line of [/combobox "Country" \(shows: Portugal\) \[e\d+\]/, /combobox "Size" \(shows: Medium\) \[e\d+\]/, /combobox "Colour" \(shows: Green\) \[e\d+\]/, /textbox "City" \(filled\) \[e\d+\]/, /combobox "Card number" \(filled\) \[e\d+\]/]) expect(read).toMatch(line);
    expect(read).not.toContain(CARD);
    const country = refIn(read, "combobox", "Country");
    expect((await call("page_click", { ref: country })).text).toMatch(/\+ combobox "Country" \(shows: Spain\)/);
    expect((await call("page_click", { ref: country })).failed).toBe(false);
  }, 90_000);

  it("leaves out what a page folds away or hides, and keeps what it draws anyway", async () => {
    const read = await open("/folded");
    for (const reply of [read, (await call("page_text", { selector: "body" })).text]) {
      for (const word of ["More", "Row one", "Open one", "Open words", "Always there", "Revealed bare words", "Revealed paragraph", "Revealed button", "Emptied", "Held shut", "Ghost line that shows"]) expect([word, reply.includes(word)]).toEqual([word, true]);
      for (const word of ["Tucked", "Skipped", "Unseen"]) expect([word, reply.includes(word)]).toEqual([word, false]);
    }
    for (const word of ["Shown again", "peeking"]) expect([word, read.includes(word)]).toEqual([word, true]);
    expect((await click(read, "button", "Revealed button")).failed).toBe(false);
    expect(await shown()).toMatch(/^Page: revealed pressed /);
  }, 90_000);

  it("leaves the open_url reply as it was while the page tools are off", async () => {
    await open("/welcome");
    const reply = await runCloudComputerTool({ features: { pageTools: false } } as AppConfig, "fixture", "open_url", { url: `${origin}/welcome?access_token=abc123def&page=2` }, signal, undefined, undefined, chrome.exec);
    expect(reply.content.map((part) => (part.type === "text" ? part.text : "")).join("")).toContain(`Page: Welcome (${origin}/welcome?access_token=abc123def&page=2)`);
  }, 60_000);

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
    let long = await open("/long");
    expect(long).toMatch(moreBelow);
    for (let rounds = 0; rounds < 4; rounds += 1) {
      expect(leaked({ text: long })).toEqual(clean);
      const from = readFrom(long);
      if (!from) break;
      long = (await call("page_read", { from })).text;
    }
    expect(long).toContain("•••");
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

describe.skipIf(!headlessBrowser.available())("page tools with a dialog up", () => {
  let chrome: HeadlessBrowser;
  let server: Server;
  let origin = "";

  beforeAll(async () => {
    const ringing: ServerResponse[] = [];
    server = createServer((request, response) => {
      const { pathname } = new URL(request.url ?? "/", "http://fixture.test");
      if (pathname === "/ring") return void ringing.push(response);
      if (pathname === "/slow") {
        for (const waiting of ringing.splice(0)) waiting.end("now");
        return void setTimeout(() => response.end(PAGES["/welcome"]!("")), 6_000);
      }
      const page = PAGES[pathname];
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

  it("says at once that a dialog is open instead of waiting on the page", async () => {
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await runCloudComputerTool(cfg, "fixture", name, args, signal, undefined, undefined, chrome.exec);
      return { failed: result.isError === true, text: result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n") };
    };
    await call("page_open", { url: `${origin}/danger` });
    const pages = await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json() as Array<{ id: string; title: string }>;
    const target = pages.find((page) => page.title === "Danger")!.id;
    const release = await dialogHeld(chrome.port, "Danger");
    try {
      for (const [name, args] of [["page_read", {}], ["page_press", { key: "Enter" }]] as const) {
        const started = Date.now();
        const refused = await call(name, args);
        expect([name, refused.failed, refused.text]).toEqual([name, true, expect.stringContaining("A dialog is open on the page")]);
        expect(Date.now() - started).toBeLessThan(10_000);
      }
      const reopened = await runPageAgent(chrome.exec, "page_open", { url: `${origin}/welcome` }, signal, { target, avoid: [] });
      expect(reopened.result).toEqual({ isError: true, content: [{ type: "text", text: expect.stringContaining("A dialog is open on the page") }] });
    } finally {
      release(true);
    }
    await new Promise((settle) => setTimeout(settle, 500));
    expect((await call("page_read")).text).toMatch(/^Page: Danger /);
  }, 90_000);

  const listed = async () => (await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()) as Array<{ id: string; title: string; url: string }>;
  const bounded = async (name: string, args: Record<string, unknown>, target?: string) => {
    const tabs = target ? { choose: () => ({ target, avoid: [] }), seen: () => [], closed: () => {} } : undefined;
    const started = Date.now();
    const result = await runCloudComputerTool(cfg, "fixture", name, args, AbortSignal.timeout(20_000), tabs, undefined, chrome.exec);
    const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    return { failed: result.isError === true, text, quick: Date.now() - started < 10_000 };
  };

  it("answers open_url within seconds while a dialog is open, and opens nothing over it", async () => {
    await bounded("page_open", { url: `${origin}/danger`, new_tab: true });
    const target = (await listed()).find((page) => page.title === "Danger")!.id;
    const release = await dialogHeld(chrome.port, "Danger");
    try {
      const refused = await bounded("open_url", { url: `${origin}/welcome` }, target);
      expect([refused.failed, refused.quick, refused.text]).toEqual([true, true, expect.stringContaining("A dialog is open on the page")]);
      expect((await listed()).find((page) => page.id === target)!.url).toBe(`${origin}/danger`);
    } finally {
      release(true);
    }
  }, 90_000);

  const tabAt = async (path: string) => {
    const opened = await bounded("page_open", { url: origin + path, new_tab: true });
    return { read: opened.text, id: (await listed()).find((page) => page.url === origin + path)!.id };
  };
  const close = async (id: string) => {
    await fetch(`http://127.0.0.1:${chrome.port}/json/close/${id}`);
    await new Promise((settle) => setTimeout(settle, 500));
  };

  it("does not call an address opened when the page already there raises a dialog first", async () => {
    for (const name of ["open_url", "page_open"]) {
      const { id } = await tabAt("/armed");
      const reply = await bounded(name, { url: `${origin}/slow` }, id);
      await close(id);
      expect([name, reply.failed, reply.quick, reply.text]).toEqual([name, true, true, expect.stringMatching(/^The address has not opened.*an alert dialog saying "Are you still there\?"/)]);
      expect(reply.text).not.toContain("Opened in");
    }
  }, 90_000);

  it("takes a dialog after a jump within the page as the new address's", async () => {
    const { id } = await tabAt("/jumps");
    const reply = await bounded("open_url", { url: `${origin}/jumps#two` }, id);
    await close(id);
    expect([reply.failed, reply.text]).toEqual([false, expect.stringMatching(/^The page opened an alert dialog saying "Jumped".*Opened in your tab/)]);
  }, 90_000);

  it("does not say an option was chosen while a dialog keeps the list from being read", async () => {
    for (const [label, option, dialog] of [["Plan", "Pro", 'a confirm dialog saying "Switch plans?"'], ["Seat", "Window", 'an alert dialog saying "That seat is taken"']] as const) {
      const { read, id } = await tabAt("/asks");
      const reply = await bounded("page_select", { ref: refIn(read, "select", label), option });
      await close(id);
      expect([label, reply.failed, reply.quick, reply.text]).toEqual([label, false, true, expect.stringMatching(/^Choosing in e\d+ began\. The page opened /)]);
      expect(reply.text).toContain(dialog);
    }
  }, 90_000);

  it("answers within seconds when the page it opens raises a dialog as it loads", async () => {
    for (const name of ["open_url", "page_open"]) {
      const reply = await bounded(name, { url: `${origin}/onload`, new_tab: true });
      expect([name, reply.failed, reply.quick, reply.text]).toEqual([name, false, true, expect.stringContaining('an alert dialog saying "Session ends soon". It waits for an answer on the screen')]);
      expect(reply.text).not.toContain("..");
      for (const page of (await listed()).filter((each) => each.url.endsWith("/onload"))) await fetch(`http://127.0.0.1:${chrome.port}/json/close/${page.id}`);
      await new Promise((settle) => setTimeout(settle, 500));
    }
  }, 90_000);
});

describe.skipIf(!headlessBrowser.available())("page tools on a computer whose browser is closed", () => {
  it("start a dog's browser on a shared computer with its own profile and port", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(PAGES["/welcome"]!(""));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const bin = mkdtempSync(join(tmpdir(), "page-hands-closed-"));
    const home = join(bin, "scout", "home");
    mkdirSync(home, { recursive: true });
    const port = await freePort();
    const flags = `--headless=new --no-sandbox --disable-gpu --no-first-run --no-default-browser-check --use-mock-keychain --user-data-dir=${JSON.stringify(join(bin, "elsewhere"))} --remote-debugging-port=${await freePort()}`;
    writeFileSync(join(bin, "chromium"), `#!/bin/sh\nexec ${JSON.stringify(chromiumPath())} ${flags} "$@"\n`);
    writeFileSync(join(bin, "xdg-open"), "#!/bin/sh\nexit 0\n");
    for (const name of ["chromium", "xdg-open"]) chmodSync(join(bin, name), 0o755);
    const exec = localExec({ HOME: home, LATERDOG_PAGE_CDP_PORT: String(port), PATH: `${bin}:${process.env.PATH}` });
    try {
      const opened = await runPageAgent(exec, "page_open", { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/welcome` }, signal);
      expect(opened.result).toEqual({ content: [{ type: "text", text: expect.stringContaining("Signed in") }] });
      expect(existsSync(join(bin, "scout", "chromium", "Default"))).toBe(true);
    } finally {
      spawnSync("pkill", ["-f", bin]);
      await new Promise((settle) => setTimeout(settle, 500));
      server.closeAllConnections();
      server.close();
      rmSync(bin, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }, 90_000);
});
