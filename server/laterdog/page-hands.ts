export const PAGE_HANDS_SOURCE = String.raw`
const MAX_DEPTH = 5;
const MAX_FRAMES = 20;
const LOOK = "((SECRET_WORDS, SECRET_PARAMETERS) => (" + pageLook.toString() + ")(SECRET_WORDS, " + maskUrl.toString() + "))(" + SECRET_WORDS + ", " + SECRET_PARAMETERS + ")";
const PICKED_NOT_TYPED = ["date", "time", "datetime-local", "month", "week", "color", "range"];
const NOT_TYPED = ["button", "submit", "reset", "image", "checkbox", "radio", "hidden"];
const KEYS = { Enter: [13, "\r"], Tab: [9, ""], Escape: [27, ""], Backspace: [8, ""], Delete: [46, ""], Space: [32, " "], ArrowDown: [40, ""], ArrowUp: [38, ""], ArrowLeft: [37, ""], ArrowRight: [39, ""], PageDown: [34, ""], PageUp: [33, ""], Home: [36, ""], End: [35, ""] };

const PUNCTUATION = [[";:", 186, "Semicolon"], ["=+", 187, "Equal"], [",<", 188, "Comma"], ["-_", 189, "Minus"], [".>", 190, "Period"], ["/?", 191, "Slash"], ["\x60~", 192, "Backquote"], ["[{", 219, "BracketLeft"], ["\\|", 220, "Backslash"], ["]}", 221, "BracketRight"], ["'\"", 222, "Quote"]];
const SHIFTED_DIGITS = ")!@#$%^&*(";
const OTHER_NAMES = { return: "Enter", esc: "Escape", del: "Delete", spacebar: "Space", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight" };
const keyName = (key) => {
  if (key.length === 1) return key;
  const word = key.toLowerCase();
  return OTHER_NAMES[word] || Object.keys(KEYS).find((name) => name.toLowerCase() === word) || (/^f([1-9]|1[0-2])$/.test(word) ? "F" + word.slice(1) : "");
};
let planned = "";
let sent = "";
const sending = () => { sent = planned; };
const unread = () => ({ ok: true, text: sent + " The page could not be read after that; page_read before doing it again." });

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

const hostOf = (url) => { try { return new URL(url).host || hide(url).slice(0, 40); } catch { return ""; } };

async function gather(cdp, at, selector, budget) {
  const got = await look(cdp, at, "outline", selector, budget.next);
  budget.next = got.next;
  if (got.missing) return null;
  for (const value of got.secrets) hush.add(value);
  const lines = [];
  for (const entry of got.lines) {
    if (entry.f === undefined) { lines.push({ t: entry.t, r: entry.r, marks: entry.marks, v: entry.v, s: entry.s, at }); continue; }
    const child = await childFrame(cdp, at, entry.f, budget);
    const inside = child ? await gather(cdp, child, "", budget).catch(() => null) : null;
    if (inside && inside.lines.length) lines.push({ t: "frame " + hostOf(inside.url) + ":", s: entry.s }, ...inside.lines.map((line) => ({ ...line, t: "  " + line.t, s: entry.s && line.s })));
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

const marksOf = (line) => line.marks || (line.r ? [line.r] : []);
const onlyPrinted = (line, printed) => ({ ...line, r: undefined, marks: marksOf(line).filter((mark) => printed.includes("[" + mark + "]")) });

function fit(lines, max) {
  let text = "";
  const kept = [];
  for (const line of lines) {
    const shown = hide(line.t);
    const longer = text ? text + "\n" + shown : shown;
    kept.push(onlyPrinted(line, longer.slice(text.length, max)));
    if (longer.length > max) return { text: longer.slice(0, max), kept, cut: true };
    text = longer;
  }
  return { text, kept, cut: false };
}

const PIECE = 400;

function pieces(text) {
  const parts = [];
  let rest = text;
  while (rest.length > PIECE) {
    const space = rest.lastIndexOf(" ", PIECE);
    const end = space > PIECE / 2 ? space : rest.codePointAt(PIECE - 1) > 0xffff ? PIECE - 1 : PIECE;
    parts.push(rest.slice(0, end));
    rest = rest.slice(end).trimStart();
  }
  return [...parts, rest];
}

function screenFirst(rows) {
  const all = [...rows.keys()];
  const shown = [];
  for (const index of all.filter((each) => rows[each].line.s)) {
    const last = shown.length ? shown[shown.length - 1] : index;
    if (index - last <= 3) shown.push(...all.slice(last + 1, index));
    shown.push(index);
  }
  if (!shown.length) return all;
  return [...shown, ...all.slice(shown[shown.length - 1] + 1), ...all.slice(0, shown[0]).reverse()];
}

function screenful(lines, max, from, narrowed) {
  const rows = lines.flatMap((line) => pieces(hide(line.t)).map((text) => ({ text, line })));
  const all = [...rows.keys()];
  const whole = rows.reduce((size, row) => size + row.text.length + 1, 0) <= max;
  const wanted = from ? all.slice(Math.min(from, rows.length) - 1) : whole ? all : screenFirst(rows);
  const taken = new Set();
  let room = max;
  for (const index of wanted) {
    if (taken.size && rows[index].text.length >= room) break;
    taken.add(index);
    room -= rows[index].text.length + 1;
  }
  const out = [];
  let left = 0;
  const gap = (end) => {
    if (!left) return;
    const where = end === rows.length ? "below" : end === left ? "above" : "skipped";
    out.push("[" + left + (left === 1 ? " line " : " lines ") + where + "; page_read with from: " + (end - left + 1) + (narrowed ? " and the same selector" : "") + "]");
    left = 0;
  };
  rows.forEach((row, index) => {
    if (!taken.has(index)) { left += 1; return; }
    gap(index);
    out.push(row.text);
  });
  gap(rows.length);
  const printed = new Map();
  for (const index of [...taken].sort((a, b) => a - b)) printed.set(rows[index].line, (printed.get(rows[index].line) || "") + rows[index].text);
  return { text: out.join("\n"), kept: [...printed].map(([line, shown]) => onlyPrinted(line, shown)) };
}

const drawn = (node) => node.nodeType === 3 ? node.nodeValue.trim() !== "" : node.nodeType === 1 && !["STYLE", "SCRIPT", "LINK", "SLOT", "TEMPLATE"].includes(node.nodeName);

async function sealed(cdp) {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
  const waiting = [root];
  while (waiting.length) {
    const node = waiting.pop();
    for (const shadow of node.shadowRoots || []) {
      if (shadow.shadowRootType === "open") waiting.push(shadow);
      if (shadow.shadowRootType !== "closed") continue;
      for (const child of (shadow.children || []).filter(drawn)) {
        if (await cdp.send("DOM.getBoxModel", { backendNodeId: child.backendNodeId }).then(() => true, () => false)) return true;
      }
    }
    for (const child of node.children || []) waiting.push(child);
    if (node.contentDocument) waiting.push(node.contentDocument);
  }
  return false;
}

async function record(cdp, lines) {
  const frames = new Map();
  for (const line of lines) if (marksOf(line).length) frames.set(line.at, [...(frames.get(line.at) || []), ...marksOf(line)]);
  for (const [at, marks] of frames) await look(cdp, at, "record", marks).catch(() => null);
}

async function reading(cdp, note, selector) {
  const got = await snapshot(cdp, selector || "");
  if (!got) return { ok: false, error: "Nothing on this page matches " + selector + "." };
  const read = screenful(got.lines, input.max, input.from, Boolean(selector));
  await record(cdp, read.kept);
  const unlisted = await sealed(cdp).catch(() => false) ? "\n[part of this page is in a closed shadow root and is not listed; take a screenshot to see it]" : "";
  return { ok: true, text: (note ? note + "\n" : "") + "Page: " + maskUrl(got.title) + " (" + maskUrl(got.url) + ")\n" + read.text + unlisted };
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
  if (about.changed) return mark + " is now " + briefly(about.changed.now, 80) + ", not " + briefly(about.changed.was, 80) + ". " + nothing + " Read the page again.";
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
  if (point.inner) {
    const inner = briefly(point.inner, 60) + (point.mark ? " [" + point.mark + "]" : "");
    return { error: mark + " cannot be pressed without pressing " + inner + " inside it." + nothing + (point.mark ? " Use " + point.mark + " if that is what you want." : " Take a screenshot to see it.") };
  }
  const why = point.covered ? "is covered at that point by " + briefly(point.covered, 60)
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

async function rest(cdp, at, mark) {
  let last = await aim(cdp, at, mark);
  for (let tries = 0; tries < 8; tries += 1) {
    await sleep(80);
    const now = await aim(cdp, at, mark);
    if (samePlace(last, now)) return now;
    last = now;
  }
  return last.x === undefined ? last : {};
}

async function steady(cdp, at, mark) {
  await look(cdp, at, "reveal", mark);
  return rest(cdp, at, mark);
}

async function press(cdp, at, mark) {
  let point = await steady(cdp, at, mark);
  for (let tries = 0; tries < 3 && point.x !== undefined; tries += 1) {
    const mouse = (type, x, more) => cdp.send("Input.dispatchMouseEvent", { type, x, y: point.y, ...more });
    await look(cdp, at, "arm");
    await mouse("mouseMoved", point.x - 1);
    await mouse("mouseMoved", point.x);
    await sleep(60);
    const landed = await look(cdp, at, "reached", mark);
    const now = await aim(cdp, at, mark);
    if (samePlace(point, now)) {
      if (!landed.ok) return refused(mark, landed);
      sending();
      await mouse("mousePressed", point.x, { button: "left", buttons: 1, clickCount: 1 });
      await mouse("mouseReleased", point.x, { button: "left", buttons: 0, clickCount: 1 });
      return {};
    }
    point = now.x === undefined ? now : await rest(cdp, at, mark);
  }
  return refused(mark, point.x === undefined ? point : {});
}

async function stroke(cdp, key) {
  const known = KEYS[key];
  const functionKey = /^F([1-9]|1[0-2])$/.exec(key);
  const digit = key.length === 1 ? SHIFTED_DIGITS.indexOf(key) : -1;
  const sign = key.length === 1 ? PUNCTUATION.find(([pair]) => pair.includes(key)) : undefined;
  const code = known ? known[0] : functionKey ? 111 + Number(functionKey[1]) : /^[A-Za-z0-9 ]$/.test(key) ? key.toUpperCase().charCodeAt(0) : digit >= 0 ? 48 + digit : sign ? sign[1] : 0;
  const text = known ? known[1] : key.length === 1 ? key : "";
  const physical = /^[A-Za-z]$/.test(key) ? "Key" + key.toUpperCase() : /^[0-9]$/.test(key) ? "Digit" + key : key === " " ? "Space" : key.length > 1 ? key : digit >= 0 ? "Digit" + digit : sign ? sign[2] : "";
  const shifted = digit >= 0 || (sign && sign[0][1] === key) ? { modifiers: 8 } : {};
  const event = { key: key === "Space" ? " " : key, code: physical, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, ...shifted };
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...event, ...(text ? { text, unmodifiedText: text } : {}) });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
}

async function typeText(cdp, value) {
  if (!value) return stroke(cdp, "Delete");
  if (value.length > 400) return cdp.send("Input.insertText", { text: value });
  for (const char of value) {
    if (char >= " " && char <= "~") await stroke(cdp, char);
    else await cdp.send("Input.insertText", { text: char });
  }
}

async function fill(cdp, at, mark, about) {
  const unchecked = " The field could not be checked after typing; read the page before going on.";
  if (about.tag === "INPUT" && PICKED_NOT_TYPED.includes(about.type)) {
    const point = await steady(cdp, at, mark);
    if (point.x === undefined) return refused(mark, point);
    sending();
    const put = await look(cdp, at, "put", mark, input.value);
    if (put.held) return {};
    if (put.lost) return { note: unchecked };
    if (!put.now) return { error: mark + " did not take that value. Give it in the form the field expects, such as 2026-01-31." };
    return { note: about.secret ? " The field does not hold that value; read the page before going on." : " The field holds " + hide(put.now).slice(0, 40) + " instead; read the page before going on." };
  }
  const pressed = await press(cdp, at, mark);
  if (pressed.error) return pressed;
  const cursor = await look(cdp, at, "focused", mark);
  if (cursor !== true) return { error: "Pressing " + mark + " put the cursor in " + briefly(cursor, 60) + " instead. Nothing was typed." };
  const value = about.editable || about.tag === "TEXTAREA" ? input.value.replace(/\r\n?/g, "\n") : input.value.replace(/[\r\n]/g, "");
  await look(cdp, at, "selectAll", mark);
  await typeText(cdp, value);
  const held = await look(cdp, at, "kept", mark, value).catch(() => null);
  if (held === true) return {};
  return { note: held === false ? " The field does not hold exactly that text; read the page before going on." : unchecked };
}

function choiceSaid(mark, shown) {
  if (!shown) return "Choosing in " + mark + " began, but the list could not be read again; page_read before going on.";
  if (shown.other) return "The page did not keep that choice: " + mark + " shows " + shown.chose + ". Read the page before going on.";
  return "Chose " + (shown.chose || "an option") + " in " + mark + ".";
}

async function select(cdp, at, mark) {
  const point = await steady(cdp, at, mark);
  if (point.x === undefined) return refused(mark, point);
  sending();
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
  const waiting = () => dialog;
  if (!dialog) await Promise.race([sleep(400), asked]);
  if (dialog) return { dialog, result, waiting };
  const arrive = async () => {
    if (!started) return false;
    const deadline = Date.now() + 15000;
    while (!stopped && Date.now() < deadline) {
      if (fresh && await evaluate(cdp, "document.readyState").catch(() => "") === "complete") break;
      await sleep(100);
    }
    await settled(cdp);
    return fresh;
  };
  return { moved: await arrive(), result, arrive, asked, waiting };
}

function differences(before, after, typed) {
  const key = (line) => line.v ? line.t + "\u0000" + line.v : line.t;
  const left = new Map();
  for (const line of before.lines) left.set(key(line), (left.get(key(line)) || 0) + 1);
  const unmatched = (line) => {
    const count = left.get(key(line)) || 0;
    if (count) left.set(key(line), count - 1);
    return !count;
  };
  const added = after.lines.filter(unmatched);
  const gone = before.lines.filter((line) => !unmatched(line));
  const told = (line) => !typed || line.r !== typed;
  const replaced = new Set(added.flatMap(marksOf));
  const was = new Set(gone.map((line) => line.t));
  return {
    added: added.filter(told).map((line) => line.v && was.has(line.t) ? { ...line, t: line.t + " (value changed)" } : line),
    gone: gone.filter((line) => told(line) && !(marksOf(line).length && marksOf(line).every((mark) => replaced.has(mark)))),
  };
}

async function changesSince(cdp, before, typed) {
  const seen = async () => {
    await look(cdp, await topFrame(cdp), "quiet", 300, 2000);
    const after = await snapshot(cdp, "");
    if (!after) throw new Error("the page has nothing to read");
    return { after, ...differences(before, after, typed) };
  };
  const first = await seen();
  if (input.action === "fill" || first.added.length || first.gone.length || first.after.url !== before.url) return first;
  await sleep(700);
  return seen();
}

const dialogSaid = (done, dialog) => ({ ok: true, text: done + " " + waitingDialog(dialog) + "." });

async function newPage(cdp, note) {
  const next = await reading(cdp, note, "");
  if (!next.ok) throw new Error(next.error);
  return next;
}

async function answered(cdp, done, outcome, before, list, typed, reread) {
  const unsure = reread ? planned : done;
  if (outcome.dialog) return dialogSaid(unsure, outcome.dialog);
  const known = new Set(list.map((target) => target.id));
  const opened = ((await pages()) || []).find((target) => !known.has(target.id));
  const beside = opened ? " A new tab opened: " + (opened.title ? maskUrl(opened.title) + " " : "") + "(" + maskUrl(opened.url) + "). page_read reads the tab on screen." : "";
  const aside = beside + (outcome.moved ? " The page changed." : "");
  const told = async () => (reread && !outcome.moved ? await reread() : done) + aside;
  if (!before || (beside && !outcome.moved)) return { ok: true, text: await told() };
  if (outcome.moved) return newPage(cdp, done + aside);
  let seen;
  try {
    seen = await Promise.race([changesSince(cdp, before, typed), outcome.asked.then(() => null)]);
  } catch (error) {
    if (!await outcome.arrive()) throw error;
    return newPage(cdp, done + aside + " The page changed.");
  }
  if (!seen) return dialogSaid(unsure, outcome.waiting());
  const note = await told();
  const { after, added, gone } = seen;
  const where = after.url === before.url ? "" : " Now at " + maskUrl(after.url) + ".";
  const checked = where || input.action === "fill" || input.action === "select";
  if (!added.length && !gone.length) return { ok: true, text: note + where + (checked ? "" : " No change seen yet; page_read to confirm before doing it again.") };
  const mark = (sign) => (line) => ({ ...line, t: sign + line.t.trim() });
  const plus = fit(added.map(mark("+ ")), 900);
  const minus = fit(gone.map(mark("- ")), 300);
  await record(cdp, plus.kept);
  return { ok: true, text: [note + where + " Changes:", plus.text, minus.text, plus.cut || minus.cut ? "[more changed; page_read shows the page]" : ""].filter(Boolean).join("\n") };
}

async function guarded(work) {
  try {
    return await work();
  } catch (error) {
    if (!sent) throw error;
    return unread();
  }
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
  planned = input.action === "click" ? "Clicked " + mark + "." : input.action === "fill" ? "Typing into " + mark + " began." : "Choosing in " + mark + " began.";
  return guarded(async () => {
    const outcome = await watch(cdp, () => input.action === "click" ? press(cdp, at, mark) : input.action === "fill" ? fill(cdp, at, mark, about) : select(cdp, at, mark));
    const result = outcome.result || {};
    if (result.error) return { ok: false, error: result.error };
    const choosing = input.action === "select";
    const done = input.action === "click" ? "Clicked " + mark + "." : input.action === "fill" ? "Filled " + mark + "." + (result.note || "") : choiceSaid(mark, result);
    if (sent && !choosing) sent = done;
    const reread = choosing ? async () => sent = choiceSaid(mark, await look(cdp, at, "chosen", mark).catch(() => null)) : null;
    const typed = choosing || (input.action === "fill" && !about.editable) ? mark : "";
    return answered(cdp, done, outcome, before, list, typed, reread);
  });
}

async function onKey(cdp, list) {
  const key = keyName(input.key);
  if (!key) return { ok: false, error: "There is no key called " + input.key + ". Nothing was pressed." };
  await sweep(cdp, await topFrame(cdp));
  const before = input.quiet ? null : await snapshot(cdp, "");
  planned = "Pressed " + key + ".";
  return guarded(async () => {
    const outcome = await watch(cdp, () => { sending(); return stroke(cdp, key); });
    return answered(cdp, planned, outcome, before, list, "");
  });
}

async function backward(cdp) {
  const was = await evaluate(cdp, "location.href");
  planned = "Went back.";
  return guarded(async () => {
    const outcome = await watch(cdp, () => { sending(); return evaluate(cdp, "history.back()"); });
    if (outcome.dialog) return answered(cdp, planned, outcome, null, [], "");
    if (!outcome.moved && await evaluate(cdp, "location.href") === was) return { ok: false, error: "There is no earlier page in this tab." };
    return newPage(cdp, planned);
  });
}

async function act(list) {
  setTimeout(() => finish(sent ? { ok: true, text: sent + " The page did not answer after that; a dialog may be waiting on the screen, so take a screenshot before doing it again." } : { ok: false, error: "The page did not answer in 45 seconds, and what was asked may have happened. A dialog may be waiting on the screen; take a screenshot." }), 45000);
  const tab = await onScreen(list);
  if (!tab) return finish({ ok: false, error: "A dialog or a busy page may be on the screen, so nothing was done. Take a screenshot and deal with that first." });
  const cdp = await connect(tab.webSocketDebuggerUrl);
  if (!await answers(cdp)) return finish({ ok: false, error: DIALOG_UP });
  if (input.action === "read") { await settled(cdp); return finish(await reading(cdp, "", input.selector)); }
  if (input.action === "text") return finish(await fullText(cdp));
  if (input.action === "back") return finish(await backward(cdp));
  if (input.action === "press") return finish(await onKey(cdp, list));
  return finish(await onRef(cdp, list));
}
`;
