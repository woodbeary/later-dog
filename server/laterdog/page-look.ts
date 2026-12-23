export const PAGE_LOOK_SOURCE = String.raw`
function pageLook(SECRET_WORDS) {
  const REF = "data-ld-ref";
  const WAS = "data-ld-was";
  const UNSEEN = ["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "HEAD"];
  const FIELDS = ["INPUT", "SELECT", "TEXTAREA"];
  const FRAMES = ["IFRAME", "FRAME"];
  const PRESSABLE = ["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA"];
  const PUSHED = ["submit", "button", "reset"];
  const TOGGLES = ["checkbox", "radio", "switch"];
  const HOLDS_CONTROLS = 'a[href],button,input,select,textarea,label,[role="button"],[contenteditable]';
  const HOLDS_NAMES = HOLDS_CONTROLS + ",img[alt],svg>title,[aria-label],[title]";
  const clean = (text) => (text || "").replace(/\s+/g, " ").trim();
  const tagOf = (el) => el.tagName.toUpperCase();
  const kids = (node) => node.shadowRoot ? node.shadowRoot.childNodes : node.nodeName === "SLOT" && node.getRootNode().host ? node.assignedNodes({ flatten: true }) : node.childNodes;
  const up = (node) => node.assignedSlot || node.parentNode || node.host || null;
  const elementUp = (node) => { let at = up(node); while (at && at.nodeType !== 1) at = up(at); return at; };
  const within = (outer, node) => { for (let at = node; at; at = up(at)) if (at === outer) return true; return false; };
  const every = (selector) => {
    const roots = [document];
    for (let i = 0; i < roots.length; i += 1) for (const el of roots[i].querySelectorAll("*")) if (el.shadowRoot) roots.push(el.shadowRoot);
    return roots.flatMap((root) => Array.from(root.querySelectorAll(selector)));
  };
  const hidden = (el) => {
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return true;
    if (style.display === "contents" || tagOf(el) === "OPTION" || el.shadowRoot || el.firstElementChild) return false;
    const box = el.getBoundingClientRect();
    return box.width === 0 && box.height === 0;
  };
  const inline = (el) => { const display = getComputedStyle(el).display; return display.startsWith("inline") || display === "contents"; };
  const said = (el) => {
    let text = "";
    const visit = (node) => {
      for (const child of kids(node)) {
        if (child.nodeType === 3) { text += child.textContent; continue; }
        if (child.nodeType !== 1) continue;
        if (UNSEEN.includes(tagOf(child)) || FIELDS.includes(tagOf(child)) || child.isContentEditable || hidden(child)) continue;
        visit(child);
      }
    };
    visit(el);
    return clean(text);
  };
  const shownText = (el) => clean(el.innerText) || said(el);
  const labelOf = (el) => {
    const aria = el.getAttribute("aria-label");
    if (aria) return clean(aria);
    if (el.id) {
      const label = el.getRootNode().querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (label) return said(label);
    }
    const wrap = el.closest("label");
    if (wrap) return said(wrap);
    return clean(el.getAttribute("placeholder") || el.getAttribute("name") || el.getAttribute("title") || "");
  };
  const ariaName = (el) => {
    const named = (el.getAttribute("aria-labelledby") || "").split(/\s+/).map((id) => { const found = id && el.getRootNode().getElementById(id); return found ? found.textContent : ""; }).join(" ");
    return clean(named) || clean(el.getAttribute("aria-label"));
  };
  const heldName = (el) => {
    if (el.localName === "title") return hidden(el.parentNode) ? "" : clean(el.textContent);
    if (hidden(el)) return "";
    const known = kind(el);
    return (known && known[1]) || clean(el.getAttribute("alt") || el.getAttribute("aria-label") || el.getAttribute("title"));
  };
  const heldNames = (el) => [...new Set(Array.from(el.querySelectorAll(HOLDS_NAMES), heldName).filter(Boolean))].join(", ");
  const labelled = (el) => clean(Array.from(el.labels || [], said).join(" "));
  const unshown = (el) => ariaName(el) || clean(el.getAttribute("title") || el.getAttribute("alt")) || heldNames(el);
  const buttonName = (el) => {
    const pushed = tagOf(el) === "INPUT" && PUSHED.includes(el.type);
    const toggle = TOGGLES.includes(el.type) || TOGGLES.includes(el.getAttribute("role"));
    return shownText(el) || (pushed && clean(el.value)) || ariaName(el) || labelled(el) || unshown(el) || (toggle ? "" : clean(el.value));
  };
  const kind = (el) => {
    const tag = tagOf(el);
    if (tag === "A" && el.hasAttribute("href")) return ["link", shownText(el) || unshown(el)];
    if (tag === "BUTTON" || (tag === "INPUT" && [...PUSHED, "image"].includes(el.type)) || el.getAttribute("role") === "button") return ["button", buttonName(el)];
    if (tag === "INPUT" && el.type === "hidden") return null;
    if (tag === "INPUT" && ["checkbox", "radio", "password"].includes(el.type)) return [el.type, labelOf(el)];
    if (tag === "INPUT" || tag === "TEXTAREA") return ["textbox", labelOf(el)];
    if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return ["textbox", labelOf(el)];
    if (tag === "SELECT") return ["select", labelOf(el)];
    return null;
  };
  const phrase = (known) => known[0] + (known[1] ? ' "' + known[1] + '"' : "");
  const secret = (el) => {
    if (el.type === "password") return true;
    if (/(^|\s)(cc-\S+|current-password|new-password|one-time-code)(\s|$)/i.test(el.getAttribute("autocomplete") || "")) return true;
    if ((getComputedStyle(el).webkitTextSecurity || "none") !== "none") return true;
    const words = [el.getAttribute("name"), el.id, el.getAttribute("placeholder"), el.getAttribute("aria-label"), labelOf(el)].join(" ");
    return SECRET_WORDS.test(words.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase());
  };
  const secrets = () => every("input,textarea").filter(secret).map((el) => el.value.trim()).filter((value) => value.length >= 3);
  const digest = (text) => {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619) >>> 0;
    return hash.toString(36);
  };

  let next = 1;
  let taken = new Map();
  const refOf = (el) => {
    let mark = el.getAttribute(REF);
    if (!/^e\d{1,7}$/.test(mark || "") || (taken.has(mark) && taken.get(mark) !== el)) {
      mark = "e" + next;
      next += 1;
      el.setAttribute(REF, mark);
      el.removeAttribute(WAS);
    }
    taken.set(mark, el);
    return mark;
  };
  const frames = [];
  const frameIndex = (el) => { const at = frames.indexOf(el); return at >= 0 ? at : frames.push(el) - 1; };

  const lineFor = (el) => {
    const tag = tagOf(el);
    if (/^H[1-6]$/.test(tag)) return { t: "#".repeat(Number(tag[1])) + " " + shownText(el) };
    const known = kind(el);
    if (!known) {
      if (tag === "INPUT") return { t: "" };
      if (tag === "IMG") return { t: el.alt ? 'image "' + clean(el.alt) + '"' : "" };
      return null;
    }
    const role = known[0];
    const r = refOf(el);
    const head = role + ' "' + known[1] + '"';
    const tail = " [" + r + "]";
    const name = known[1];
    if (role === "link") return { r, name, t: head + tail };
    if (role === "button") return { r, name, t: head + (el.checked || el.getAttribute("aria-checked") === "true" ? " checked" : "") + (el.disabled ? " disabled" : "") + tail };
    if (role === "checkbox" || role === "radio") return { r, t: head + (el.checked ? " checked" : "") + tail };
    if (role === "select") {
      const chosen = el.selectedIndex >= 0 ? clean(el.options[el.selectedIndex].text) : "";
      const options = Array.from(el.options).map((option) => clean(option.text)).join(" | ");
      return { r, t: head + tail + ": " + options + (chosen ? (secret(el) ? " (chosen)" : " (chosen: " + chosen + ")") : "") };
    }
    const filled = el.isContentEditable ? clean(el.textContent) : el.value;
    return { r, t: head + (filled ? " (filled)" : "") + tail, ...(filled ? { v: digest(filled) } : {}) };
  };

  const holds = (table) => Boolean(table.querySelector("iframe,frame")) || Array.from(table.querySelectorAll("*")).some((el) => el.shadowRoot);
  const marksOf = (line) => line.marks || (line.r ? [line.r] : []);
  const heading = (el, out) => {
    const inner = [];
    walkInto(el, inner);
    const controls = inner.filter((line) => marksOf(line).length || line.f !== undefined);
    const hashes = "#".repeat(Number(tagOf(el)[1])) + " ";
    const text = shownText(el);
    if (controls.length === 1 && controls[0].name === text) out.push({ ...controls[0], t: hashes + controls[0].t });
    else out.push({ t: hashes + text, ...placed(el) }, ...controls);
  };
  const cellLines = (cell) => {
    if (getComputedStyle(cell).display === "none") return [{ t: "" }];
    const known = kind(cell);
    if (!known && !cell.querySelector(HOLDS_CONTROLS)) return [{ t: clean(cell.innerText), ...placed(cell) }];
    const inner = known ? [{ ...lineFor(cell), ...placed(cell) }] : [];
    if (!known) walkInto(cell, inner);
    return inner;
  };
  const tableLines = (table, out) => {
    for (const row of table.rows) {
      if (!row.getClientRects().length && getComputedStyle(row).display !== "contents") continue;
      const cells = Array.from(row.cells).map(cellLines);
      const all = cells.flat();
      if (cells.some((lines) => lines.length > 4) || all.reduce((sum, line) => sum + line.t.length, 0) > 600) {
        out.push(...all);
        continue;
      }
      const values = all.map((line) => line.v || "").join("");
      out.push({ t: "| " + cells.map((lines) => lines.map((line) => line.t).join(" ")).join(" | ") + " |", marks: all.flatMap(marksOf), ...(values ? { v: values } : {}), ...placed(row) });
    }
  };
  const walkInto = (root, out) => {
    let line = "";
    let here = false;
    const flush = () => { const text = clean(line); if (text) out.push(here ? { t: text, s: 1 } : { t: text }); line = ""; here = false; };
    const control = (el) => {
      const found = lineFor(el);
      if (found && found.t) { flush(); out.push({ ...found, ...placed(surface(el) || el) }); }
      return Boolean(found);
    };
    const walk = (node) => {
      for (const child of kids(node)) {
        if (child.nodeType === 3) {
          line += child.textContent;
          if (!here && child.textContent.trim()) here = textShows(child);
          continue;
        }
        if (child.nodeType !== 1) continue;
        const tag = tagOf(child);
        if (UNSEEN.includes(tag) || hidden(child)) continue;
        if (tag === "LABEL") {
          const target = child.htmlFor ? child.getRootNode().getElementById(child.htmlFor) : null;
          if (target && !child.contains(target) && ["checkbox", "radio"].includes(target.type) && hidden(target)) { control(target); continue; }
          const nested = child.querySelectorAll("input,select,textarea");
          if (target || nested.length) {
            for (const each of nested) control(each);
            continue;
          }
        }
        if (FRAMES.includes(tag)) { flush(); out.push({ f: frameIndex(child), ...placed(child) }); continue; }
        if (/^H[1-6]$/.test(tag) && !kind(child)) { flush(); heading(child, out); continue; }
        if (control(child)) continue;
        if (tag === "TABLE" && !holds(child)) {
          flush();
          tableLines(child, out);
          continue;
        }
        if (inline(child)) { walk(child); continue; }
        flush();
        if (tag === "LI") line = "- ";
        walk(child);
        flush();
      }
    };
    walk(root);
    flush();
  };

  const outline = (selector, start) => {
    next = start;
    taken = new Map();
    for (const el of every("[" + REF + "]")) if (/^e\d{1,7}$/.test(el.getAttribute(REF))) next = Math.max(next, Number(el.getAttribute(REF).slice(1)) + 1);
    const root = selector ? every(selector)[0] : document.body || document.documentElement;
    if (!root) return { missing: true, next };
    const lines = [];
    const titled = Boolean(selector) && /^H[1-6]$/.test(tagOf(root)) && !kind(root);
    const only = selector && !titled ? lineFor(root) : null;
    if (selector && FRAMES.includes(tagOf(root))) lines.push({ f: frameIndex(root), ...placed(root) });
    else if (titled) heading(root, lines);
    else if (only) { if (only.t) lines.push({ ...only, ...placed(root) }); }
    else walkInto(root, lines);
    return { title: document.title, url: location.href, lines, next, secrets: secrets() };
  };

  const marked = (mark) => every("[" + REF + '="' + mark + '"]');

  const text = (where) => {
    const el = where.ref ? marked(where.ref)[0] : every(where.selector)[0];
    if (!el) return { missing: true };
    const tag = tagOf(el);
    if (tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable) return { parts: [{ t: (el.isContentEditable ? clean(el.textContent) : el.value) ? "(filled; field values are not shown)" : "(empty)" }] };
    if (FRAMES.includes(tag)) return { parts: [{ f: frameIndex(el) }] };
    const shown = (input) => ["submit", "button", "reset"].includes(input.type) ? " " + input.value + " " : ["checkbox", "radio", "hidden", "image", "file"].includes(input.type) ? "" : input.value ? " (filled) " : "";
    const parts = [];
    let raw = "";
    const visit = (node) => {
      for (const child of kids(node)) {
        if (child.nodeType === 3) { raw += child.textContent; continue; }
        if (child.nodeType !== 1) continue;
        const name = tagOf(child);
        if (["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT"].includes(name) || hidden(child)) continue;
        if (name === "INPUT") { raw += shown(child); continue; }
        if (name === "TEXTAREA") { raw += child.value ? " (filled) " : ""; continue; }
        if (child.isContentEditable) { raw += (child.textContent || "").trim() ? " (filled) " : ""; continue; }
        if (name === "SELECT") { raw += child.selectedIndex >= 0 ? " " + (secret(child) ? "(filled)" : child.options[child.selectedIndex].text) + " " : ""; continue; }
        if (FRAMES.includes(name)) { parts.push({ t: raw }, { f: frameIndex(child) }); raw = ""; continue; }
        const block = !inline(child);
        if (block) raw += "\n";
        visit(child);
        if (block) raw += "\n";
      }
    };
    visit(el);
    parts.push({ t: raw });
    return { parts };
  };

  const check = (mark) => {
    const el = marked(mark)[0];
    const was = el.getAttribute(WAS);
    const now = kind(el);
    if (!was) return { unread: true };
    if (!now || JSON.stringify(now) !== was) return { changed: { was: phrase(JSON.parse(was)), now: now ? phrase(now) : "no longer a control" } };
    return { tag: tagOf(el), type: el.type || "", secret: FIELDS.includes(tagOf(el)) && secret(el), editable: Boolean(el.isContentEditable), readOnly: Boolean(el.readOnly), disabled: el.matches(":disabled") || el.getAttribute("aria-disabled") === "true" };
  };

  const record = (marks) => {
    for (const mark of marks) {
      const el = marked(mark)[0];
      const known = el && kind(el);
      if (known) el.setAttribute(WAS, JSON.stringify(known));
    }
  };

  const faint = (el) => { let seen = 1; for (let at = el; at; at = elementUp(at)) seen *= Number(getComputedStyle(at).opacity); return seen < 0.05; };
  const sized = (list) => Array.from(list).filter((rect) => rect.width >= 1 && rect.height >= 1);
  const drawnInside = (el) => Array.from(el.querySelectorAll("*")).filter((each) => sized(each.getClientRects()).length && getComputedStyle(each).visibility === "visible" && !faint(each));
  const rects = (el) => {
    let found = el.getClientRects();
    if (!found.length && getComputedStyle(el).display === "contents") {
      const range = document.createRange();
      range.selectNodeContents(el);
      found = range.getClientRects();
    }
    if (!sized(found).length) found = drawnInside(el).flatMap((each) => sized(each.getClientRects()));
    const area = (rect) => (rect.right - rect.left) * (rect.bottom - rect.top);
    return Array.from(found)
      .map((rect) => ({ left: Math.max(rect.left, 0), top: Math.max(rect.top, 0), right: Math.min(rect.right, innerWidth), bottom: Math.min(rect.bottom, innerHeight) }))
      .filter((rect) => rect.right - rect.left >= 1 && rect.bottom - rect.top >= 1)
      .sort((a, b) => area(b) - area(a));
  };
  const placed = (el) => rects(el).length ? { s: 1 } : {};
  const textShows = (node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return Array.from(range.getClientRects()).some((rect) => rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight && rect.width >= 1 && rect.height >= 1);
  };
  const visible = (el) => getComputedStyle(el).visibility === "visible" && !faint(el) && rects(el).length > 0;
  const surface = (el) => visible(el) ? el : el.type === "checkbox" || el.type === "radio" ? Array.from(el.labels || []).find(visible) || null : null;

  const hitAt = (x, y) => {
    let hit = document.elementFromPoint(x, y);
    while (hit && hit.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };
  const sameControl = (outer, inner) => {
    if (inner.hasAttribute(REF)) return false;
    const mine = kind(outer);
    const theirs = kind(inner);
    return Boolean(mine && theirs && mine[1] === theirs[1]);
  };
  const reaches = (el, hit, nested) => {
    for (let at = hit; at; at = up(at)) {
      if (at === el) return true;
      if (at.nodeType !== 1) continue;
      if (tagOf(at) === "LABEL") return at.control === el;
      if ((PRESSABLE.includes(tagOf(at)) || at.getAttribute("role") === "button") && !(nested && sameControl(el, at))) return false;
    }
    return false;
  };
  const what = (hit) => {
    if (!hit) return "nothing";
    let found = hit;
    for (let at = hit; at; at = elementUp(at)) {
      if (kind(at) || tagOf(at) === "DIALOG" || ["dialog", "alertdialog"].includes(at.getAttribute("role"))) { found = at; break; }
    }
    const known = kind(found);
    const role = known ? known[0] : found.getAttribute("role") || found.tagName.toLowerCase();
    const name = known ? known[1] : clean(found.getAttribute("aria-label")) || said(found);
    const mark = found.getAttribute(REF);
    return phrase([role, name]) + (mark ? " [" + mark + "]" : "");
  };

  const reveal = (mark) => {
    const el = marked(mark)[0];
    if (!el) return;
    const face = surface(el) || el;
    const drawn = sized(face.getClientRects()).length ? face : drawnInside(face)[0] || face;
    drawn.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  };
  const spot = (mark) => {
    const el = marked(mark)[0];
    if (!el) return { gone: true };
    const face = surface(el);
    if (!face) return { unseen: true };
    const rect = rects(face)[0];
    const at = (across, down) => {
      const x = rect.left + (rect.right - rect.left) * across;
      const y = rect.top + (rect.bottom - rect.top) * down;
      return { x, y, hit: hitAt(x, y) };
    };
    const middle = at(0.5, 0.5);
    const own = middle.hit && within(el, middle.hit);
    const points = [middle, ...(own ? [at(0.5, 0.15), at(0.5, 0.85), at(0.15, 0.5), at(0.85, 0.5)] : [])];
    const found = points.find((point) => reaches(el, point.hit)) || points.find((point) => reaches(el, point.hit, true));
    return found ? { x: found.x, y: found.y } : { covered: what(middle.hit) };
  };
  const through = (index, x, y) => {
    const el = frames[index];
    if (!el || !el.isConnected) return { gone: true };
    if (!visible(el)) return { unseen: true };
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const wide = el.offsetWidth ? box.width / el.offsetWidth : 1;
    const high = el.offsetHeight ? box.height / el.offsetHeight : 1;
    const left = box.left + (el.clientLeft + parseFloat(style.paddingLeft) + x) * wide;
    const top = box.top + (el.clientTop + parseFloat(style.paddingTop) + y) * high;
    if (left < 0 || top < 0 || left >= innerWidth || top >= innerHeight) return { unseen: true };
    const hit = hitAt(left, top);
    return hit === el ? { x: left, y: top } : { covered: what(hit) };
  };

  let landed = null;
  const hear = (event) => { landed = event.composedPath()[0]; };
  const arm = () => {
    landed = null;
    for (const type of ["pointermove", "mousemove"]) addEventListener(type, hear, true);
  };
  const reached = (mark) => {
    for (const type of ["pointermove", "mousemove"]) removeEventListener(type, hear, true);
    const el = marked(mark)[0];
    if (!landed) return { missed: true };
    return el && reaches(el, landed, true) ? { ok: true } : { covered: what(landed) };
  };

  const focused = (mark) => {
    const el = marked(mark)[0];
    let active = document.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
    return Boolean(el && active && within(el, active)) || (active ? what(active) : "nothing");
  };
  const selectAll = (mark) => {
    const el = marked(mark)[0];
    if (!el.isContentEditable) return el.select();
    const range = document.createRange();
    range.selectNodeContents(el);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  };
  const kept = (mark, value) => {
    const el = marked(mark)[0];
    if (!el) return null;
    const flat = (each) => String(each).replace(/\s+/g, " ").trim().toLowerCase();
    const want = Array.from(flat(value));
    const has = flat(el.isContentEditable ? el.innerText : el.value);
    if (!want.length) return !has;
    let at = 0;
    for (const char of has) if (char === want[at]) at += 1;
    const bare = (each) => each.replace(/[^\p{L}\p{N}.]/gu, "");
    return at === want.length && bare(has) === bare(want.join(""));
  };
  const changed = (el) => {
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const put = (mark, value) => {
    const el = marked(mark)[0];
    el.focus();
    el.value = value;
    changed(el);
    const plain = (each) => String(each).trim().toLowerCase().replace(" ", "t").replace(/(\d\d:\d\d):00(\.0+)?$/, "$1");
    const held = plain(el.value) === plain(value) || (el.type === "range" && String(value).trim() !== "" && Number(el.value) === Number(value));
    return el.isConnected ? { held, now: el.value } : { lost: true };
  };
  const choose = (mark, wanted) => {
    const el = marked(mark)[0];
    const want = clean(String(wanted)).toLowerCase();
    const options = Array.from(el.options);
    const option = options.find((each) => clean(each.text).toLowerCase() === want) || options.find((each) => each.value.toLowerCase() === want);
    const private_ = secret(el);
    if (!option) return { error: "No option " + (private_ ? "like that" : wanted) + " in " + mark + "; its options are " + options.map((each) => each.text.trim()).join(", ") + "." };
    el.focus();
    el.selectedIndex = option.index;
    changed(el);
    const now = el.options[el.selectedIndex];
    return { chose: private_ ? (now === option ? "an option" : "something else") : now ? clean(now.text) : "nothing", other: now !== option };
  };
  const quiet = (still, most) => new Promise((done) => {
    let timer = 0;
    const observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(end, still); });
    const cap = setTimeout(() => end(), most);
    const end = () => { observer.disconnect(); clearTimeout(timer); clearTimeout(cap); done(true); };
    observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
    timer = setTimeout(end, still);
  });

  return {
    outline, text, secrets, check, record, reveal, spot, through, arm, reached, focused, selectAll, kept, put, choose, quiet,
    count: (mark) => marked(mark).length,
    inner: () => every("iframe,frame").map(frameIndex),
    frame: (index) => frames[index] || null,
  };
}
`;
