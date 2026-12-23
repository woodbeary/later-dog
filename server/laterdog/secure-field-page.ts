import { PAGE_CDP_PORT } from "./page-agent.ts";

export const SECURE_FIELD_MATCH_SOURCE = String.raw`
const MONTH_NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const US_STATES = "al:alabama,ak:alaska,az:arizona,ar:arkansas,ca:california,co:colorado,ct:connecticut,de:delaware,dc:district of columbia,fl:florida,ga:georgia,hi:hawaii,id:idaho,il:illinois,in:indiana,ia:iowa,ks:kansas,ky:kentucky,la:louisiana,me:maine,md:maryland,ma:massachusetts,mi:michigan,mn:minnesota,ms:mississippi,mo:missouri,mt:montana,ne:nebraska,nv:nevada,nh:new hampshire,nj:new jersey,nm:new mexico,ny:new york,nc:north carolina,nd:north dakota,oh:ohio,ok:oklahoma,or:oregon,pa:pennsylvania,ri:rhode island,sc:south carolina,sd:south dakota,tn:tennessee,tx:texas,ut:utah,vt:vermont,va:virginia,wa:washington,wv:west virginia,wi:wisconsin,wy:wyoming,pr:puerto rico,gu:guam,vi:virgin islands,as:american samoa,mp:northern mariana islands".split(",").map((pair) => pair.split(":"));
const CARD_NAMES = { visa: ["visa"], mastercard: ["mastercard", "mc", "master"], amex: ["americanexpress", "amex", "ax"], discover: ["discover", "disc", "ds"], diners: ["dinersclub", "diners", "dinersclubinternational"], jcb: ["jcb"], unionpay: ["unionpay", "chinaunionpay"] };
const CARD_PREFIXES = [["visa", /^4/], ["mastercard", /^(5[1-5]|222[1-9]|22[3-9]|2[3-6]|27[01]|2720)/], ["amex", /^3[47]/], ["discover", /^(6011|65|64[4-9])/], ["diners", /^3(0[0-5]|[68])/], ["jcb", /^35/], ["unionpay", /^62/]];
const LONG_YEAR = /^(19|20)\d\d$/;
const SHORT_YEAR = /^\d\d$/;

const tidy = (text) => String(text).replace(/\s+/g, " ").trim().toLowerCase();

function cardNumber(text) {
  const digits = String(text).replace(/[\s-]/g, "");
  if (!/^\d{13,19}$/.test(digits)) return "";
  let sum = 0;
  for (let place = 0; place < digits.length; place += 1) {
    const digit = Number(digits[digits.length - 1 - place]) * (place % 2 ? 2 : 1);
    sum += digit > 9 ? digit - 9 : digit;
  }
  return sum % 10 ? "" : digits;
}

function cardHint(words) {
  const said = words.filter(Boolean).join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase();
  return /\b(cc ?(num|number|csc|cvv|cvc)|card ?(num|number|no|code|cvv|cvc|verification)|cardnumber|cardnum|ccnum|cvv2?|cvc2?|cvn|csc|security code)\b/.test(said);
}

function same(held, wanted, secret) {
  if (held === wanted) return true;
  if (secret) return /^\d+$/.test(wanted) && held.replace(/\s/g, "") === wanted;
  if (/^[\d\s()+.\/-]+$/.test(wanted) && /\d/.test(wanted)) {
    const marks = wanted.split(".").length === 2 ? /[\s()\/-]/g : /[\s().\/-]/g;
    return held.replace(marks, "") === wanted.replace(marks, "");
  }
  return tidy(held) === tidy(wanted);
}

function monthWord(word) {
  const found = MONTH_NAMES.findIndex((name) => word === name || word === name.slice(0, 3) || (word === "sept" && name === "september"));
  return found < 0 ? null : found + 1;
}

function monthShown(text) {
  const clean = tidy(text);
  const word = (clean.match(/[a-z]+/) || [""])[0];
  if (word) return monthWord(word);
  const digits = /^(0?[1-9]|1[0-2])(?!\d)/.exec(clean);
  return digits ? Number(digits[1]) : null;
}

function byMonth(open, wanted) {
  const said = tidy(wanted);
  const month = /^(0?[1-9]|1[0-2])$/.test(said) ? Number(said) : monthWord(said);
  if (month === null) return [];
  const months = open.map((option) => monthShown(option.text) ?? monthShown(option.value));
  const others = months.filter((each) => each === null).length;
  if (others > 2 || new Set(months.filter((each) => each !== null)).size !== 12) return [];
  return open.filter((_, place) => months[place] === month);
}

function byYear(open, wanted) {
  const said = tidy(wanted);
  if (!LONG_YEAR.test(said) && !SHORT_YEAR.test(said)) return [];
  const shown = (option, shape) => [option.text, option.value].map(tidy).find((each) => shape.test(each));
  const long = open.map((option) => shown(option, LONG_YEAR));
  const short = open.map((option) => shown(option, SHORT_YEAR));
  const longs = long.filter(Boolean);
  const shorts = short.filter(Boolean).map(Number);
  const longList = longs.length > 1 && open.length - longs.length <= 2;
  const shortList = shorts.length > 4 && open.length - shorts.length <= 2 && shorts[0] >= 20 && shorts.every((year, place) => year === shorts[0] + place);
  if (!longList && !shortList) return [];
  return open.filter((_, place) => long[place] ? (said.length === 4 ? long[place] === said : long[place].slice(2) === said) : short[place] === said.slice(-2));
}

function stateOf(text) {
  const clean = tidy(text);
  const parts = [clean, ...clean.split(/\s*[-(),:|\/]\s*/)].filter(Boolean);
  const found = US_STATES.find(([code, name]) => parts.includes(code) || parts.includes(name));
  return found ? found[0] : null;
}

function byState(open, wanted) {
  const state = stateOf(wanted);
  if (!state) return [];
  const states = open.map((option) => stateOf(option.text));
  const known = states.filter(Boolean).length;
  if (known < 5 || known < open.filter((option) => tidy(option.value)).length * 0.8) return [];
  return open.filter((_, place) => states[place] === state);
}

function cardNamed(text) {
  const key = tidy(text).replace(/[^a-z0-9]/g, "");
  const found = Object.entries(CARD_NAMES).find(([, names]) => names.includes(key));
  return found ? found[0] : null;
}

function byCard(open, wanted, digits) {
  const kinds = open.map((option) => cardNamed(option.text) ?? cardNamed(option.value));
  if (new Set(kinds.filter(Boolean)).size < 2) return [];
  const kind = digits ? (CARD_PREFIXES.find(([, prefix]) => prefix.test(digits)) || [null])[0] : cardNamed(wanted);
  return kind ? open.filter((_, place) => kinds[place] === kind) : [];
}

function pick(options, wanted) {
  const open = options.map((option, index) => ({ ...option, index })).filter((option) => !option.off);
  const said = tidy(wanted);
  const digits = cardNumber(wanted);
  const ways = [
    () => open.filter((option) => tidy(option.text) === said),
    () => byMonth(open, wanted),
    () => byYear(open, wanted),
    () => byState(open, wanted),
    () => byCard(open, wanted, digits),
    () => open.filter((option) => tidy(option.value) === said),
    () => /^\d+$/.test(said) ? open.filter((option) => /^\d+$/.test(tidy(option.text)) && Number(option.text) === Number(said)) : [],
  ];
  for (const way of ways) {
    const hits = way();
    if (!hits.length) continue;
    if (new Set(hits.map((option) => option.value)).size > 1) return { word: "ambiguous" };
    return { index: hits[0].index, derived: Boolean(digits) };
  }
  return { word: "no-match" };
}
`;

const SECURE_FIELD_AGENT_SOURCE = String.raw`
const MARK = "data-ld-fill";
const sleep = (ms) => new Promise((settle) => setTimeout(settle, ms));
const finish = (word) => process.stdout.write(word, () => process.exit(0));
setTimeout(() => finish("unchecked"), 8000);

function connect(url) {
  return new Promise((settle, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map();
    const frames = new Map();
    let next = 0;
    const send = (method, params, sessionId) => new Promise((resolve, fail) => {
      next += 1;
      pending.set(next, { resolve, reject: fail });
      socket.send(JSON.stringify({ id: next, method, params: params || {}, sessionId }));
    });
    socket.onmessage = (message) => {
      const data = JSON.parse(String(message.data));
      if (data.method === "Target.attachedToTarget") frames.set(data.params.targetInfo.targetId, data.params.sessionId);
      const waiting = pending.get(data.id);
      if (!waiting) return;
      pending.delete(data.id);
      if (data.error) waiting.reject(new Error(data.error.message)); else waiting.resolve(data.result);
    };
    socket.onerror = () => reject(new Error("no browser"));
    socket.onopen = () => settle({ frames, send, close: () => socket.close() });
  });
}

async function tabAt(port, address) {
  const list = await (await fetch("http://127.0.0.1:" + port + "/json/list", { signal: AbortSignal.timeout(2000) })).json();
  const same = list.filter((target) => target.type === "page" && target.webSocketDebuggerUrl && new URL(target.url).href === address);
  if (same.length === 1) return connect(same[0].webSocketDebuggerUrl);
  const front = [];
  for (const target of same) {
    const cdp = await connect(target.webSocketDebuggerUrl);
    const seen = await cdp.send("Runtime.evaluate", { expression: "document.visibilityState === 'visible' && document.hasFocus()", returnByValue: true });
    if (seen.result.value) front.push(cdp); else cdp.close();
  }
  return front.length === 1 ? front[0] : null;
}

async function attachFrames(cdp) {
  const asked = new Set();
  let waiting = [undefined];
  while (waiting.length) {
    for (const session of waiting) {
      asked.add(session);
      await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, session).catch(() => null);
    }
    waiting = [...cdp.frames.values()].filter((session) => !asked.has(session));
  }
}

async function world(cdp, frameId, session) {
  return (await cdp.send("Page.createIsolatedWorld", { frameId, worldName: "laterdog-fill" }, session)).executionContextId;
}

async function element(cdp, at, find, argument) {
  const answer = await cdp.send("Runtime.evaluate", { expression: "(" + find.toString() + ")(" + JSON.stringify(argument) + ")", contextId: at.contextId }, at.session);
  return answer.result.objectId;
}

async function on(cdp, at, run, argument, helpers = []) {
  const declared = "function (argument) {" + helpers.join(";") + ";return (" + run.toString() + ").call(this, argument);}";
  const answer = await cdp.send("Runtime.callFunctionOn", { objectId: at.objectId, functionDeclaration: declared, arguments: [{ value: argument }], returnByValue: true }, at.session);
  if (answer.exceptionDetails) throw new Error("the page script stopped");
  return answer.result.value;
}

function deepActive() {
  let active = document.activeElement || document.body;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

function markedIn(mark) {
  const seek = (root) => root.querySelector("[" + mark + "]") || Array.from(root.querySelectorAll("*")).reduce((found, each) => found || (each.shadowRoot ? seek(each.shadowRoot) : null), null);
  return seek(document);
}

function classify() {
  const tag = this.tagName.toUpperCase();
  if (tag === "IFRAME" || tag === "FRAME") return "frame";
  if (tag === "SELECT") return "list";
  if (tag === "TEXTAREA" || this.isContentEditable) return "box";
  if (tag === "INPUT") return ["button", "submit", "reset", "image", "checkbox", "radio", "file", "range", "color"].includes(this.type) ? "none" : "box";
  if (tag === "BODY" || tag === "HTML" || tag === "BUTTON" || (tag === "A" && this.hasAttribute("href"))) return "none";
  if (tag.includes("-") || tag === "CANVAS" || tag === "OBJECT" || tag === "EMBED") return "blind";
  return "box";
}

function mark(name) { this.setAttribute(name, ""); }
function unmark(name) { this.removeAttribute(name); }

function listed() {
  return Array.from(this.options || []).map((option) => ({ text: option.text, value: option.value, off: option.disabled || Boolean(option.parentElement && option.parentElement.disabled) }));
}

function choose(index) {
  if (this.disabled) return false;
  this.selectedIndex = index;
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return this.selectedIndex === index;
}

function chosen(index) { return this.isConnected ? this.selectedIndex === index : null; }

function inspect(about) {
  const input = this.tagName === "INPUT" || this.tagName === "TEXTAREA";
  let boxes = [this];
  const single = input && this.maxLength === 1;
  const piece = input && this.maxLength > 1 && this.maxLength < about.digits;
  if (single || piece) {
    let scope = this.parentElement;
    for (let up = 0; scope && up < 3 && boxes.length < 2; up += 1, scope = scope.parentElement) {
      const split = Array.from(scope.querySelectorAll("input")).filter((box) => single ? box.maxLength === 1 : box.maxLength > 1 && box.maxLength < about.digits);
      if (split.length > 1) boxes = single ? split : split.slice(split.indexOf(this));
    }
  }
  if (piece) {
    let room = 0;
    boxes = boxes.filter((box) => { const needed = room < about.digits; room += box.maxLength; return needed; });
  }
  const card = cardHint([about.label, this.getAttribute("autocomplete"), this.getAttribute("name"), this.id, this.getAttribute("placeholder"), this.getAttribute("aria-label"), ...Array.from(this.labels || [], (label) => label.textContent)]);
  const takesText = input || this.isContentEditable;
  const masked = takesText && this.type !== "password" && (about.digits > 0 || card || about.secret);
  if (masked) for (const box of boxes) box.style.setProperty("-webkit-text-security", "disc", "important");
  return { held: input ? boxes.map((box) => box.value).join("") : this.isContentEditable ? this.textContent : "", masked };
}

async function marked(cdp) {
  for (const session of [undefined, ...cdp.frames.values()]) {
    const tree = await cdp.send("Page.getFrameTree", {}, session).catch(() => null);
    const waiting = tree ? [tree.frameTree] : [];
    while (waiting.length) {
      const node = waiting.shift();
      waiting.push(...(node.childFrames || []));
      const contextId = await world(cdp, node.frame.id, session).catch(() => null);
      if (contextId === null) continue;
      const objectId = await element(cdp, { session, contextId }, markedIn, MARK);
      if (objectId) return { session, contextId, objectId };
    }
  }
  return null;
}

async function focused(cdp, frameId) {
  let session;
  for (let depth = 0; depth < 8 && frameId; depth += 1) {
    const at = { session, contextId: await world(cdp, frameId, session) };
    const found = { ...at, objectId: await element(cdp, at, deepActive) };
    if (!found.objectId) return { kind: "none" };
    const kind = await on(cdp, found, classify);
    if (kind !== "frame") return { ...found, kind };
    frameId = (await cdp.send("DOM.describeNode", { objectId: found.objectId }, session)).node.frameId;
    session = cdp.frames.get(frameId) || session;
  }
  return { kind: "blind" };
}

async function sealed() {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return Buffer.from(text.trim(), "base64").toString("utf8");
}

async function main() {
  const [mode, setup] = process.argv.slice(-2);
  const about = JSON.parse(Buffer.from(setup, "base64").toString("utf8"));
  const value = mode === "look" ? "" : await sealed();
  const cdp = await tabAt(Number(process.env.LATERDOG_PAGE_CDP_PORT) || about.port, new URL(process.env.LATERDOG_FILL_URL).href);
  if (!cdp) return "unchecked";
  const top = (await cdp.send("Page.getFrameTree")).frameTree.frame;
  const address = new URL(top.url);
  const name = address.hostname.replace(/\.$/, "");
  if (address.protocol !== "https:" || (name !== about.host && !name.endsWith("." + about.host))) return "unchecked";
  await attachFrames(cdp);
  if (mode === "look") {
    for (let stale = await marked(cdp); stale; stale = await marked(cdp)) await on(cdp, stale, unmark, MARK);
    const at = await focused(cdp, top.id);
    if (at.kind === "box" || at.kind === "list") await on(cdp, at, mark, MARK);
    return at.kind;
  }
  const at = await marked(cdp);
  if (!at) return "unchecked";
  await on(cdp, at, unmark, MARK);
  if (mode === "check") {
    const seen = await on(cdp, at, inspect, { label: about.label, secret: about.secret, digits: cardNumber(value).length }, [cardHint]);
    return (same(seen.held, value, about.secret) ? "held" : "mismatch") + (seen.masked ? "-masked" : "");
  }
  const picked = pick(await on(cdp, at, listed), value);
  if (picked.word) return picked.word;
  if (!(await on(cdp, at, choose, picked.index))) return "mismatch";
  await sleep(400);
  const still = await on(cdp, at, chosen, picked.index).catch(() => null);
  if (still === null) return "unchecked";
  if (!still) return "mismatch";
  return picked.derived ? "chosen-type" : "chosen";
}

main().then(finish, () => finish("unchecked"));
`;

export const SECURE_FIELD_PAGE_SOURCE = SECURE_FIELD_MATCH_SOURCE + SECURE_FIELD_AGENT_SOURCE;

const SOURCE_B64 = Buffer.from(SECURE_FIELD_PAGE_SOURCE).toString("base64");

export function secureFieldPageShell(about: { host: string; label: string; secret: boolean }): string[] {
  const setup = Buffer.from(JSON.stringify({ ...about, port: PAGE_CDP_PORT })).toString("base64");
  return [
    `js=$(printf %s '${SOURCE_B64}' | base64 -d)`,
    `page() { LATERDOG_FILL_URL="$u" node --input-type=module -e "$js" "$1" '${setup}' 2>/dev/null || printf unchecked; }`,
  ];
}
