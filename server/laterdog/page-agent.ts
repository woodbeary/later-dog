import { PAGE_HANDS_SOURCE } from "./page-hands.ts";
import { PAGE_LOOK_SOURCE } from "./page-look.ts";
import { PAGE_SCREEN_TAB_SOURCE } from "./page-screen-tab.ts";
import { PAGE_SECRETS_SOURCE } from "./page-secrets.ts";

export const PAGE_CDP_PORT = 9339;
export const PAGE_READ_MAX_CHARS = 3_500;
export const PAGE_TEXT_MAX_CHARS = 4_000;

const PAGE_AGENT_BASE_SOURCE = String.raw`
const input = JSON.parse(Buffer.from(process.argv[process.argv.length - 1], "base64").toString("utf8"));
const port = Number(process.env.LATERDOG_PAGE_CDP_PORT) || input.port;
const base = "http://127.0.0.1:" + port;
const sleep = (ms) => new Promise((settle) => setTimeout(settle, ms));
const scrubbers = [];
const finish = (value) => { process.stdout.write(JSON.stringify(scrubbers.reduce((answer, scrub) => scrub(answer), value))); process.exit(0); };

async function pages() {
  try {
    const res = await fetch(base + "/json/list", { signal: AbortSignal.timeout(2000) });
    return (await res.json()).filter((target) => target.type === "page" && target.webSocketDebuggerUrl);
  } catch { return null; }
}

function connect(url) {
  return new Promise((settle, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map();
    const listeners = new Set();
    const frames = new Map();
    let next = 0;
    socket.onmessage = (message) => {
      const data = JSON.parse(String(message.data));
      if (data.method === "Target.attachedToTarget") frames.set(data.params.targetInfo.targetId, data.params.sessionId);
      if (data.id === undefined) { for (const listener of listeners) listener(data); return; }
      const waiting = pending.get(data.id);
      if (!waiting) return;
      pending.delete(data.id);
      if (data.error) waiting.reject(new Error(data.error.message)); else waiting.resolve(data.result);
    };
    socket.onerror = () => reject(new Error("could not reach the browser"));
    socket.onopen = () => settle({
      frames,
      send: (method, params, sessionId) => new Promise((resolve, fail) => { next += 1; pending.set(next, { resolve, reject: fail }); socket.send(JSON.stringify({ id: next, method, params: params || {}, sessionId })); }),
      on: (listener) => listeners.add(listener),
      close: () => socket.close(),
    });
  });
}

async function evaluate(cdp, expression) {
  const result = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error((result.exceptionDetails.exception && result.exceptionDetails.exception.description) || result.exceptionDetails.text);
  return result.result.value;
}

async function settled(cdp) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try { if (await evaluate(cdp, "document.readyState") === "complete") return; } catch {}
    await sleep(100);
  }
}

async function navigating(cdp, run) {
  let started = false;
  let loaded = false;
  cdp.on((event) => {
    if (event.method === "Page.frameStartedLoading") started = true;
    if (event.method === "Page.loadEventFired") loaded = true;
    if (event.method === "Page.javascriptDialogOpening" && event.params && event.params.type === "beforeunload") cdp.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => null);
  });
  await cdp.send("Page.enable");
  const result = await run();
  await sleep(400);
  if (!started) return { result, moved: false };
  const deadline = Date.now() + 15000;
  while (!loaded && Date.now() < deadline) await sleep(100);
  await settled(cdp);
  return { result, moved: true };
}

const BLANK = /^(about:blank|chrome:\/\/new-?tab(-page)?\/?)$/;
const DIALOG_UP = "A dialog is open on the page, or the page is stuck, so nothing was done. Take a screenshot and answer the dialog first.";
const answers = (cdp) => Promise.race([cdp.send("Runtime.evaluate", { expression: "1" }).then(() => true, () => true), sleep(3000).then(() => false)]);
const waitingDialog = (dialog, from) => (from || "The page") + " opened " + (dialog.type === "alert" ? "an " : "a ") + dialog.type + " dialog saying \"" + hide(String(dialog.message).replace(/\s+/g, " ")).slice(0, 200) + "\". It waits for an answer on the screen";
const dialogOpening = (cdp) => new Promise((open) => {
  const address = URL.canParse(input.url) ? new URL(input.url).href : input.url;
  let arrived = false;
  cdp.on((event) => {
    if (event.method === "Page.frameNavigated" && !event.params.frame.parentId) arrived = true;
    if (event.method === "Page.navigatedWithinDocument" && event.params.url === address) arrived = true;
    if (event.method === "Page.javascriptDialogOpening" && event.params.type !== "beforeunload") open({ dialog: event.params, arrived });
  });
});

async function tabFor(list) {
  if (!input.fresh) {
    const avoid = new Set(input.avoid || []);
    const mine = input.target ? list.find((target) => target.id === input.target) : undefined;
    if (mine) return { tab: mine, opened: false };
    const front = list[0];
    if (front && BLANK.test(front.url) && !avoid.has(front.id)) return { tab: front, opened: false };
  }
  let created;
  try { created = await (await fetch(base + "/json/new?about:blank", { method: "PUT", signal: AbortSignal.timeout(5000) })).json(); } catch {}
  return created && created.webSocketDebuggerUrl ? { tab: created, opened: true } : null;
}

async function arrive(list) {
  const deadline = Date.now() + 20000;
  while (list === null && Date.now() < deadline) { await sleep(250); list = await pages(); }
  if (list === null) return finish({ ok: false, error: "The browser on the cloud computer did not open." });
  const chosen = await tabFor(list);
  if (!chosen) return finish({ ok: false, error: "The browser did not open a new tab." });
  const where = { tab: chosen.tab.id, opened: chosen.opened };
  await fetch(base + "/json/activate/" + chosen.tab.id, { signal: AbortSignal.timeout(2000) }).catch(() => null);
  const tab = await connect(chosen.tab.webSocketDebuggerUrl);
  try {
    if (!await answers(tab)) return finish({ ok: false, error: DIALOG_UP, ...where });
    await tab.send("Page.bringToFront").catch(() => null);
    const asked = dialogOpening(tab).then(({ dialog, arrived }) => arrived
      ? { ok: true, text: waitingDialog(dialog) + (input.action === "go" ? "" : ".") }
      : { ok: false, error: "The address has not opened: a dialog is in the way. " + waitingDialog(dialog, "The page already on screen") + "." });
    return finish({ ...(await Promise.race([visit(tab), asked])), ...where });
  } finally {
    tab.close();
  }
}

async function visit(tab) {
  const moved = await navigating(tab, () => tab.send("Page.navigate", { url: input.url }));
  if (moved.result && moved.result.errorText) return { ok: false, error: "The page did not open: " + moved.result.errorText };
  await settled(tab);
  if (input.action === "open") return reading(tab, "");
  const shown = await evaluate(tab, "[document.title, location.href]").catch(() => ["", input.url]);
  const printed = input.masked ? maskUrl : String;
  return { ok: true, text: "Page: " + printed(shown[0]) + " (" + printed(shown[1]) + ")" };
}

async function main() {
  const list = await pages();
  if (input.action === "open" || input.action === "go") return arrive(list);
  if (list === null) return finish({ ok: false, error: "The browser on the cloud computer is not open. Open a page with page_open first." });
  if (!list.length) return finish({ ok: false, error: "The browser has no page open. Open one with page_open." });
  return act(list);
}
`;

const PAGE_AGENT_RUN = String.raw`
main().catch((error) => finish({ ok: false, error: "The page tool failed: " + (error && error.message ? error.message : String(error)) }));
`;

export const PAGE_GO_SOURCE = PAGE_AGENT_BASE_SOURCE + PAGE_SECRETS_SOURCE + PAGE_AGENT_RUN;
export const PAGE_AGENT_SOURCE = PAGE_AGENT_BASE_SOURCE + PAGE_SECRETS_SOURCE + PAGE_LOOK_SOURCE + PAGE_SCREEN_TAB_SOURCE + PAGE_HANDS_SOURCE + PAGE_AGENT_RUN;
