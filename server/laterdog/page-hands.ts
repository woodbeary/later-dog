export const PAGE_HANDS_SOURCE = String.raw`
const MAX_DEPTH = 5;
const MAX_FRAMES = 20;
const LOOK = "(" + pageLook.toString() + ")()";
const PICKED_NOT_TYPED = ["date", "time", "datetime-local", "month", "week", "color", "range"];
const NOT_TYPED = ["button", "submit", "reset", "image", "checkbox", "radio", "hidden"];
const KEYS = { Enter: [13, "\r"], Tab: [9, ""], Escape: [27, ""], Backspace: [8, ""], Delete: [46, ""], Space: [32, " "], ArrowDown: [40, ""], ArrowUp: [38, ""], ArrowLeft: [37, ""], ArrowRight: [39, ""], PageDown: [34, ""], PageUp: [33, ""], Home: [36, ""], End: [35, ""] };

const hush = new Set();
function hide(text) {
  let shown = String(text);
  for (const value of [...hush].sort((a, b) => b.length - a.length)) {
    const literal = (each) => each.replace(/[.*+?^$()|{}\[\]\\]/g, "\\$&");
    const digits = value.replace(/[\s-]/g, "");
    const shapes = [literal(value), literal(encodeURIComponent(value)), literal(encodeURIComponent(value).replace(/%20/g, "+"))];
    if (/^\d{8,}$/.test(digits)) shapes.push(digits.split("").join("[\\s-]?"));
    const any = "(?:" + shapes.join("|") + ")";
    shown = shown.replace(new RegExp(value.length < 6 ? "(?<![A-Za-z0-9])" + any + "(?![A-Za-z0-9])" : any, "g"), "•••");
  }
  return shown;
}
scrubbers.push((answer) => ({ ...answer, ...(answer.text ? { text: hide(answer.text) } : {}), ...(answer.error ? { error: hide(answer.error) } : {}) }));

async function ask(cdp, at, expression, byValue) {
  const answer = await cdp.send("Runtime.evaluate", { expression, contextId: at.context, returnByValue: byValue !== false, awaitPromise: true }, at.session);
  if (answer.exceptionDetails) throw new Error((answer.exceptionDetails.exception && answer.exceptionDetails.exception.description) || answer.exceptionDetails.text);
  return byValue === false ? answer.result.objectId : answer.result.value;
}
const look = (cdp, at, name, ...args) => ask(cdp, at, "__ld." + name + "(" + args.map((each) => JSON.stringify(each)).join(",") + ")");

async function world(cdp, frameId, session) {
  const made = await cdp.send("Page.createIsolatedWorld", { frameId, worldName: "laterdog-page" }, session);
  await ask(cdp, { session, context: made.executionContextId }, "globalThis.__ld || (globalThis.__ld = " + LOOK + "); new Promise((ready) => { if (document.readyState !== 'loading') return ready(true); addEventListener('DOMContentLoaded', () => ready(true), { once: true }); setTimeout(() => ready(false), 3000); })");
  return made.executionContextId;
}

async function topFrame(cdp) {
  const asked = new Set();
  let waiting = [undefined];
  while (waiting.length) {
    for (const session of waiting) {
      asked.add(session);
      await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, session).catch(() => null);
    }
    waiting = [...cdp.frames.values()].filter((session) => !asked.has(session));
  }
  const top = (await cdp.send("Page.getFrameTree")).frameTree.frame;
  return { session: undefined, context: await world(cdp, top.id), depth: 0, path: [] };
}

async function childFrame(cdp, parent, index, budget) {
  if (parent.depth >= MAX_DEPTH || budget.frames <= 0) return null;
  budget.frames -= 1;
  try {
    const objectId = await ask(cdp, parent, "__ld.frame(" + Number(index) + ")", false);
    if (!objectId) return null;
    const { node } = await cdp.send("DOM.describeNode", { objectId }, parent.session);
    if (!node.frameId) return null;
    const session = cdp.frames.get(node.frameId) || parent.session;
    return { session, context: await world(cdp, node.frameId, session), depth: parent.depth + 1, path: [...parent.path, { frame: parent, index }] };
  } catch {
    return null;
  }
}

async function eachFrame(cdp, at, visit, budget = { frames: MAX_FRAMES }) {
  const found = await visit(at);
  if (found !== null && found !== undefined) return found;
  for (const index of await look(cdp, at, "inner").catch(() => [])) {
    const child = await childFrame(cdp, at, index, budget);
    const inside = child ? await eachFrame(cdp, child, visit, budget).catch(() => null) : null;
    if (inside !== null && inside !== undefined) return inside;
  }
  return null;
}

const sweep = (cdp, root) => eachFrame(cdp, root, async (at) => { for (const value of await look(cdp, at, "secrets")) hush.add(value); });

async function refCounter() {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const file = tmpdir() + "/laterdog-page-refs-" + port;
  let next = 1;
  try { next = Number(readFileSync(file, "utf8")) || 1; } catch {}
  return { next: next > 900000 ? 1 : next, frames: MAX_FRAMES, save() { try { writeFileSync(file, String(this.next), { mode: 0o600 }); } catch {} } };
}

const hostOf = (url) => { try { return new URL(url).host || url.slice(0, 40); } catch { return ""; } };

async function gather(cdp, at, selector, budget) {
  const got = await look(cdp, at, "outline", selector, budget.next);
  budget.next = got.next;
  if (got.missing) return null;
  for (const value of got.secrets) hush.add(value);
  const lines = [];
  for (const entry of got.lines) {
    if (entry.f === undefined) { lines.push(entry.r ? { t: entry.t, r: entry.r, at } : { t: entry.t }); continue; }
    const child = await childFrame(cdp, at, entry.f, budget);
    const inside = child ? await gather(cdp, child, "", budget).catch(() => null) : null;
    if (inside && inside.lines.length) lines.push({ t: "frame " + hostOf(inside.url) + ":" }, ...inside.lines.map((line) => ({ ...line, t: "  " + line.t })));
  }
  return { title: got.title, url: got.url, lines };
}

async function snapshot(cdp, selector) {
  const root = await topFrame(cdp);
  const budget = await refCounter();
  const got = selector ? await eachFrame(cdp, root, (at) => gather(cdp, at, selector, budget)) : await gather(cdp, root, "", budget);
  budget.save();
  return got;
}

function fit(lines, max) {
  let text = "";
  const kept = [];
  for (const line of lines) {
    const longer = text ? text + "\n" + line.t : line.t;
    if (longer.length > max) return { text: longer.slice(0, max), kept, cut: true };
    text = longer;
    kept.push(line);
  }
  return { text, kept, cut: false };
}

async function record(cdp, lines) {
  const frames = new Map();
  for (const line of lines) if (line.r) frames.set(line.at, [...(frames.get(line.at) || []), line.r]);
  for (const [at, marks] of frames) await look(cdp, at, "record", marks).catch(() => null);
}

async function reading(cdp, note, selector, max) {
  const got = await snapshot(cdp, selector || "");
  if (!got) return { ok: false, error: "Nothing on this page matches " + selector + "." };
  const page = fit(got.lines, max || input.max);
  await record(cdp, page.kept);
  return { ok: true, text: (note ? note + "\n" : "") + "Page: " + got.title + " (" + got.url + ")\n" + page.text + (page.cut ? "\n[cut at " + (max || input.max) + " characters; read one part with selector]" : "") };
}

async function textAt(cdp, at, where, budget) {
  const got = await look(cdp, at, "text", where);
  if (got.missing) return null;
  let text = "";
  for (const part of got.parts) {
    if (part.f === undefined) { text += part.t; continue; }
    const child = await childFrame(cdp, at, part.f, budget);
    const inside = child ? await textAt(cdp, child, { selector: "body" }, budget).catch(() => null) : null;
    if (inside) text += "\n" + inside + "\n";
  }
  return text;
}

async function fullText(cdp) {
  const root = await topFrame(cdp);
  await sweep(cdp, root);
  const where = input.ref ? { ref: input.ref } : { selector: input.selector || "body" };
  const found = await eachFrame(cdp, root, (at) => textAt(cdp, at, where, { frames: MAX_FRAMES }));
  if (found === null) return { ok: false, error: input.ref ? "No element " + input.ref + " on this page; read the page again." : "Nothing on this page matches " + where.selector + "." };
  let text = hide(found.replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim());
  if (text.length > input.textMax) text = text.slice(0, input.textMax) + "\n[cut at " + input.textMax + " characters]";
  return { ok: true, text };
}

function cannot(mark, about) {
  const typing = input.action === "fill";
  const nothing = typing ? "Nothing was typed." : input.action === "select" ? "Nothing was chosen." : "Nothing was pressed.";
  if (about.unread) return mark + " was not in a reading of this page. " + nothing + " Read the page again.";
  if (about.changed) return mark + " is now " + about.changed.now + ", not " + about.changed.was + ". " + nothing + " Read the page again.";
  if (about.disabled) return mark + " is disabled. " + nothing;
  if (input.action === "select") return about.tag === "SELECT" ? "" : mark + " is not a list to choose from. " + nothing;
  if (about.tag === "SELECT") return mark + " is a list; use page_select. " + nothing;
  if (!typing) return "";
  if (about.type === "file") return mark + " takes a file, so use the screen tools. " + nothing;
  if (!about.editable && about.tag !== "TEXTAREA" && (about.tag !== "INPUT" || NOT_TYPED.includes(about.type))) return mark + " is not a field you can type in. " + nothing;
  return about.readOnly ? mark + " is read-only. " + nothing : "";
}

function refused(mark, point) {
  const nothing = input.action === "fill" ? " Nothing was typed." : input.action === "select" ? " Nothing was chosen." : " Nothing was pressed.";
  const why = point.covered ? "is covered at that point by " + point.covered
    : point.unseen ? "is not visible"
    : point.gone ? "has left the page"
    : point.missed ? "could not be reached by the pointer"
    : "moved as it was about to be pressed";
  return { error: mark + " " + why + "." + nothing };
}

async function aim(cdp, at, mark) {
  let point = await look(cdp, at, "spot", mark);
  for (let step = at.path.length - 1; step >= 0 && point.x !== undefined; step -= 1) point = await look(cdp, at.path[step].frame, "through", at.path[step].index, point.x, point.y);
  return point;
}

const samePlace = (a, b) => a.x === undefined ? b.x === undefined : b.x !== undefined && Math.abs(a.x - b.x) < 1.5 && Math.abs(a.y - b.y) < 1.5;

async function steady(cdp, at, mark) {
  await look(cdp, at, "reveal", mark);
  let last = await aim(cdp, at, mark);
  for (let tries = 0; tries < 8; tries += 1) {
    await sleep(80);
    const now = await aim(cdp, at, mark);
    if (samePlace(last, now)) return now;
    last = now;
  }
  return last.x === undefined ? last : {};
}

async function press(cdp, at, mark) {
  const point = await steady(cdp, at, mark);
  if (point.x === undefined) return refused(mark, point);
  const mouse = (type, x, more) => cdp.send("Input.dispatchMouseEvent", { type, x, y: point.y, ...more });
  await look(cdp, at, "arm");
  await mouse("mouseMoved", point.x - 1);
  await mouse("mouseMoved", point.x);
  await sleep(60);
  const landed = await look(cdp, at, "reached", mark);
  const now = await aim(cdp, at, mark);
  if (!samePlace(point, now)) return refused(mark, now.x === undefined ? now : {});
  if (!landed.ok) return refused(mark, landed);
  await mouse("mousePressed", point.x, { button: "left", buttons: 1, clickCount: 1 });
  await mouse("mouseReleased", point.x, { button: "left", buttons: 0, clickCount: 1 });
  return {};
}

async function stroke(cdp, key) {
  const known = KEYS[key];
  const functionKey = /^F([1-9]|1[0-2])$/.exec(key);
  const code = known ? known[0] : functionKey ? 111 + Number(functionKey[1]) : /^[A-Za-z0-9 ]$/.test(key) ? key.toUpperCase().charCodeAt(0) : 0;
  const text = known ? known[1] : key.length === 1 ? key : "";
  const physical = /^[A-Za-z]$/.test(key) ? "Key" + key.toUpperCase() : /^[0-9]$/.test(key) ? "Digit" + key : key === " " ? "Space" : key.length > 1 ? key : "";
  const event = { key: key === "Space" ? " " : key, code: physical, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code };
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...event, ...(text ? { text, unmodifiedText: text } : {}) });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
}

async function typeText(cdp, value) {
  if (!value) return stroke(cdp, "Delete");
  if (value.length > 400) return cdp.send("Input.insertText", { text: value });
  for (const char of value) {
    if (char === "\n") await stroke(cdp, "Enter");
    else if (char === "\t" || char.codePointAt(0) > 0xffff) await cdp.send("Input.insertText", { text: char });
    else await stroke(cdp, char);
  }
}

async function fill(cdp, at, mark, about) {
  if (about.tag === "INPUT" && PICKED_NOT_TYPED.includes(about.type)) {
    const point = await steady(cdp, at, mark);
    if (point.x === undefined) return refused(mark, point);
    return (await look(cdp, at, "put", mark, input.value)) ? {} : { error: mark + " did not take that value. Give it in the form the field expects, such as 2026-01-31." };
  }
  const pressed = await press(cdp, at, mark);
  if (pressed.error) return pressed;
  const cursor = await look(cdp, at, "focused", mark);
  if (cursor !== true) return { error: "Pressing " + mark + " put the cursor in " + cursor + " instead. Nothing was typed." };
  const value = about.editable || about.tag === "TEXTAREA" ? input.value.replace(/\r\n?/g, "\n") : input.value.replace(/[\r\n]/g, "");
  await look(cdp, at, "selectAll", mark);
  await typeText(cdp, value);
  return (await look(cdp, at, "kept", mark, value).catch(() => true)) ? {} : { note: " The field does not hold exactly that text; read the page before going on." };
}

async function select(cdp, at, mark) {
  const point = await steady(cdp, at, mark);
  if (point.x === undefined) return refused(mark, point);
  return look(cdp, at, "choose", mark, input.value);
}

async function watch(cdp, run) {
  let started = false;
  let stopped = false;
  let fresh = false;
  let dialog = null;
  let heard;
  const asked = new Promise((settle) => { heard = settle; });
  await cdp.send("Page.enable");
  const top = (await cdp.send("Page.getFrameTree")).frameTree.frame.id;
  cdp.on((event) => {
    if (event.sessionId) return;
    if (event.method === "Page.frameStartedLoading" && event.params.frameId === top) { started = true; stopped = false; }
    if (event.method === "Page.frameStoppedLoading" && event.params.frameId === top) stopped = true;
    if (event.method === "Page.frameNavigated" && event.params.frame.id === top) fresh = true;
    if (event.method !== "Page.javascriptDialogOpening") return;
    if (event.params.type === "beforeunload") cdp.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => null);
    else { dialog = event.params; heard(); }
  });
  const result = await Promise.race([run(), asked]);
  if (result && result.error) return { result };
  if (!dialog) await Promise.race([sleep(400), asked]);
  if (dialog) return { dialog, result };
  if (started) {
    const deadline = Date.now() + 15000;
    while (!stopped && Date.now() < deadline) {
      if (fresh && await evaluate(cdp, "document.readyState").catch(() => "") === "complete") break;
      await sleep(100);
    }
    await settled(cdp);
  }
  return { moved: fresh, result };
}

function differences(before, after, typed) {
  const left = new Map();
  for (const line of before.lines) left.set(line.t, (left.get(line.t) || 0) + 1);
  const unmatched = (line) => {
    const count = left.get(line.t) || 0;
    if (count) left.set(line.t, count - 1);
    return !count;
  };
  const added = after.lines.filter(unmatched);
  const gone = before.lines.filter((line) => !unmatched(line));
  const told = (line) => !typed || line.r !== typed;
  const replaced = new Set(added.map((line) => line.r).filter(Boolean));
  return { added: added.filter(told), gone: gone.filter((line) => told(line) && !replaced.has(line.r)) };
}

async function answered(cdp, done, outcome, before, list, typed) {
  if (outcome.dialog) return { ok: true, text: done + " The page opened a " + outcome.dialog.type + " dialog saying \"" + String(outcome.dialog.message).replace(/\s+/g, " ").slice(0, 200) + "\". It waits for an answer on the screen." };
  const known = new Set(list.map((target) => target.id));
  const opened = ((await pages()) || []).find((target) => !known.has(target.id));
  const beside = opened ? " A new tab opened: " + (opened.title ? opened.title + " " : "") + "(" + opened.url + "). page_read reads the tab on screen." : "";
  const note = done + beside + (outcome.moved ? " The page changed." : "");
  if (!before || (beside && !outcome.moved)) return { ok: true, text: note };
  if (outcome.moved) return reading(cdp, note, "", input.afterMax);
  const after = await snapshot(cdp, "");
  const { added, gone } = differences(before, after, typed);
  const where = after.url === before.url ? "" : " Now at " + after.url + ".";
  if (!added.length && !gone.length) return { ok: true, text: note + where + (where ? "" : " Nothing readable changed.") };
  const mark = (sign) => (line) => ({ ...line, t: sign + line.t.trim() });
  const plus = fit(added.map(mark("+ ")), 900);
  const minus = fit(gone.map(mark("- ")), 300);
  await record(cdp, plus.kept);
  return { ok: true, text: [note + where + " Changes:", plus.text, minus.text, plus.cut || minus.cut ? "[more changed; page_read shows the page]" : ""].filter(Boolean).join("\n") };
}

async function onRef(cdp, list) {
  const mark = input.ref;
  const root = await topFrame(cdp);
  await sweep(cdp, root);
  const hits = [];
  await eachFrame(cdp, root, async (at) => { for (let count = await look(cdp, at, "count", mark); count > 0; count -= 1) hits.push(at); });
  if (!hits.length) return { ok: false, error: "No element " + mark + " on this page; read the page again." };
  if (hits.length > 1) return { ok: false, error: "More than one element now carries " + mark + ". Nothing was pressed. Read the page again." };
  const at = hits[0];
  const about = await look(cdp, at, "check", mark);
  if (about.secret && input.value !== undefined && String(input.value).trim().length >= 3) hush.add(String(input.value).trim());
  const problem = cannot(mark, about);
  if (problem) return { ok: false, error: problem };
  const before = input.quiet ? null : await snapshot(cdp, "");
  const outcome = await watch(cdp, () => input.action === "click" ? press(cdp, at, mark) : input.action === "fill" ? fill(cdp, at, mark, about) : select(cdp, at, mark));
  const result = outcome.result || {};
  if (result.error) return { ok: false, error: result.error };
  const done = input.action === "click" ? "Clicked " + mark + "." : input.action === "fill" ? "Filled " + mark + "." + (result.note || "") : "Chose " + (result.chose || "an option") + " in " + mark + ".";
  const typed = input.action === "select" || (input.action === "fill" && !about.editable) ? mark : "";
  return answered(cdp, done, outcome, before, list, typed);
}

async function onKey(cdp, list) {
  await sweep(cdp, await topFrame(cdp));
  const before = input.quiet ? null : await snapshot(cdp, "");
  const outcome = await watch(cdp, () => stroke(cdp, input.key));
  return answered(cdp, "Pressed " + input.key + ".", outcome, before, list, "");
}

async function backward(cdp) {
  const was = await evaluate(cdp, "location.href");
  const outcome = await watch(cdp, () => evaluate(cdp, "history.back()"));
  if (outcome.dialog) return answered(cdp, "Went back.", outcome, null, [], "");
  if (!outcome.moved && await evaluate(cdp, "location.href") === was) return { ok: false, error: "There is no earlier page in this tab." };
  return reading(cdp, "Went back.", "", input.afterMax);
}

async function act(list) {
  setTimeout(() => finish({ ok: false, error: "The page did not answer in 45 seconds, and what was asked may have happened. A dialog may be waiting on the screen; take a screenshot." }), 45000);
  const cdp = await connect((await onScreen(list)).webSocketDebuggerUrl);
  if (input.action === "read") { await settled(cdp); return finish(await reading(cdp, "", input.selector)); }
  if (input.action === "text") return finish(await fullText(cdp));
  if (input.action === "back") return finish(await backward(cdp));
  if (input.action === "press") return finish(await onKey(cdp, list));
  return finish(await onRef(cdp, list));
}
`;
