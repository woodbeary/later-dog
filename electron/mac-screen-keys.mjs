export const MAC_FLAG = Object.freeze({ shift: 0x20000, control: 0x40000, option: 0x80000, command: 0x100000 });
const SHORTCUT_FLAGS = MAC_FLAG.control | MAC_FLAG.command;

const MODIFIER_KEYS = new Map([
  [0xffe1, { code: 56, flag: MAC_FLAG.shift }],
  [0xffe2, { code: 60, flag: MAC_FLAG.shift }],
  [0xffe3, { code: 59, flag: MAC_FLAG.control }],
  [0xffe4, { code: 62, flag: MAC_FLAG.control }],
  [0xffe7, { code: 55, flag: MAC_FLAG.command }],
  [0xffe8, { code: 54, flag: MAC_FLAG.command }],
  [0xffe9, { code: 55, flag: MAC_FLAG.command }],
  [0xffea, { code: 61, flag: MAC_FLAG.option }],
  [0xffeb, { code: 54, flag: MAC_FLAG.command }],
  [0xffec, { code: 54, flag: MAC_FLAG.command }],
  [0xff7e, { code: 58, flag: MAC_FLAG.option }],
  [0xfe03, { code: 61, flag: MAC_FLAG.option }],
]);

const NAMED_KEYS = new Map([
  [0xff08, 51], [0xff09, 48], [0xfe20, 48], [0xff0d, 36], [0xff1b, 53], [0xffff, 117],
  [0xff50, 115], [0xff51, 123], [0xff52, 126], [0xff53, 124], [0xff54, 125],
  [0xff55, 116], [0xff56, 121], [0xff57, 119], [0xff8d, 76], [0xff63, 114],
  [0xffbe, 122], [0xffbf, 120], [0xffc0, 99], [0xffc1, 118], [0xffc2, 96], [0xffc3, 97],
  [0xffc4, 98], [0xffc5, 100], [0xffc6, 101], [0xffc7, 109], [0xffc8, 103], [0xffc9, 111],
]);

const US_KEYS = new Map(Object.entries({
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17,
  1: 18, 2: 19, 3: 20, 4: 21, 6: 22, 5: 23, "=": 24, 9: 25, 7: 26, "-": 27, 8: 28, 0: 29, "]": 30, o: 31, u: 32,
  "[": 33, i: 34, p: 35, l: 37, j: 38, "'": 39, k: 40, ";": 41, "\\": 42, ",": 43, "/": 44, n: 45, m: 46, ".": 47,
  "`": 50, " ": 49,
}));

const US_SHIFTED = new Map(Object.entries({
  "!": "1", "@": "2", "#": "3", $: "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0", _: "-", "+": "=",
  "{": "[", "}": "]", "|": "\\", ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/", "~": "`",
}));

export function keysymText(keysym) {
  if ((keysym >= 0x20 && keysym <= 0x7e) || (keysym >= 0xa0 && keysym <= 0xff)) return String.fromCodePoint(keysym);
  if ((keysym & 0xff000000) === 0x01000000) {
    const point = keysym & 0x00ffffff;
    return point >= 0x20 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : null;
  }
  return null;
}

export function usKeyFor(text) {
  if (US_KEYS.has(text)) return { code: US_KEYS.get(text), shift: false };
  if (/^[A-Z]$/.test(text)) return { code: US_KEYS.get(text.toLowerCase()), shift: true };
  if (US_SHIFTED.has(text)) return { code: US_KEYS.get(US_SHIFTED.get(text)), shift: true };
  return null;
}

export function placeKey(typed, usCode, char, flags) {
  const codes = usCode >= 0 ? [usCode] : [];
  for (let code = 0; code <= 50; code += 1) if (code !== usCode && code !== 36 && code !== 48 && code !== 49) codes.push(code);
  codes.push(93, 94);
  const firesLetter = code => /^[a-z]$/i.test(typed(code, 0x100000));
  if (/^[0-9]$/.test(char)) {
    for (const code of codes) if (typed(code, 0x100000) === char) return { code, shift: false };
    return usCode >= 0 && !firesLetter(usCode) ? { code: usCode, shift: false } : null;
  }
  const lower = char.toLowerCase();
  const shifted = char !== lower;
  const controlOnly = (flags & 0x40000) !== 0 && (flags & 0x100000) === 0;
  const fits = /[\p{L}\p{M}]/u.test(char) ? undefined : code => !firesLetter(code);
  const tries = lower !== char.toUpperCase()
    ? [[0x100000, lower, shifted], [0, lower, shifted]]
    : [[0x100000, char, false], [0x120000, char, true], [0, char, false, fits], [0x20000, char, true, fits]];
  if (controlOnly && /^[a-z]$/.test(lower)) {
    const control = String.fromCharCode(lower.charCodeAt(0) & 31);
    const printed = code => typed(code, 0) === lower || typed(code, 0x100000) === lower;
    tries.unshift([0x40000, control, shifted, printed]);
    tries.push([0x40000, control, shifted]);
  }
  const caseless = lower === char.toUpperCase();
  const commandShift = shift => (flags & 0x100000) !== 0 && (shift || (flags & 0x20000) !== 0);
  const takesScreenshot = (code, shift) => caseless && commandShift(shift) && code !== usCode && [20, 21, 23].includes(code);
  for (const [layer, wanted, shift, accepts] of tries) {
    for (const code of codes) if (typed(code, layer) === wanted && (!accepts || accepts(code)) && !takesScreenshot(code, shift)) return { code, shift };
  }
  return null;
}

export function createMacKeys() {
  const heldModifiers = new Map();
  const pressed = new Map();
  const flags = () => {
    let value = 0;
    for (const flag of heldModifiers.values()) value |= flag;
    return value;
  };
  const strokeFor = keysym => {
    const modifier = MODIFIER_KEYS.get(keysym);
    if (modifier) return { code: modifier.code, flag: modifier.flag };
    if (NAMED_KEYS.has(keysym)) return { code: NAMED_KEYS.get(keysym) };
    const text = keysymText(keysym);
    if (text === null) return null;
    const us = usKeyFor(text);
    if (flags() & SHORTCUT_FLAGS) return text === " " ? { code: us.code } : { code: us?.code ?? -1, place: text };
    if (us) return { code: us.code, text, shift: us.shift };
    return { code: 0, text };
  };
  const event = (stroke, down) => ({
    code: stroke.code,
    down,
    flags: flags() | (stroke.shift ? MAC_FLAG.shift : 0),
    ...(stroke.text ? { text: stroke.text } : {}),
    ...(stroke.place ? { place: stroke.place } : {}),
  });
  return {
    flags,
    press(keysym, down) {
      if (!down) {
        const stroke = pressed.get(keysym);
        if (!stroke) return [];
        pressed.delete(keysym);
        if (stroke.flag) heldModifiers.delete(keysym);
        return [event(stroke, false)];
      }
      if (pressed.has(keysym)) return [event(pressed.get(keysym), true)];
      const stroke = strokeFor(keysym);
      if (!stroke) return [];
      pressed.set(keysym, stroke);
      if (stroke.flag) heldModifiers.set(keysym, stroke.flag);
      return [event(stroke, true)];
    },
    releaseAll() {
      const ups = [];
      for (const keysym of [...pressed.keys()].reverse()) ups.push(...this.press(keysym, false));
      return ups;
    },
  };
}

export const RFB_BUTTON = Object.freeze({ left: 1, middle: 2, right: 4, wheelUp: 8, wheelDown: 16, wheelLeft: 32, wheelRight: 64 });
const MAC_BUTTONS = [[RFB_BUTTON.left, 0], [RFB_BUTTON.right, 1], [RFB_BUTTON.middle, 2]];
export const SCROLL_STEP = 50;
const CLICK_SLOP = 6;

export function createMacPointer({ scale = { x: 1, y: 1 }, now = () => Date.now(), doubleClickMs = 500 } = {}) {
  let mask = 0;
  let at = null;
  const lastDown = new Map();
  const clicks = new Map();
  return {
    move(rawX, rawY, nextMask, flags = 0) {
      const x = Math.round(rawX * scale.x);
      const y = Math.round(rawY * scale.y);
      const actions = [];
      const moved = !at || at.x !== x || at.y !== y;
      if (moved) {
        const held = MAC_BUTTONS.find(([bit]) => mask & bit);
        actions.push(held ? { kind: "drag", button: held[1], x, y, flags } : { kind: "move", x, y, flags });
      }
      for (const [bit, button] of MAC_BUTTONS) {
        if ((mask & bit) === (nextMask & bit)) continue;
        if (nextMask & bit) {
          const previous = lastDown.get(button);
          const time = now();
          const near = previous && Math.abs(previous.x - x) <= CLICK_SLOP && Math.abs(previous.y - y) <= CLICK_SLOP;
          const count = near && time - previous.time <= doubleClickMs ? previous.count + 1 : 1;
          lastDown.set(button, { time, x, y, count });
          clicks.set(button, count);
          actions.push({ kind: "down", button, x, y, clicks: count, flags });
        } else {
          actions.push({ kind: "up", button, x, y, clicks: clicks.get(button) ?? 1, flags });
        }
      }
      const pressedNow = bit => (nextMask & bit) && !(mask & bit);
      if (pressedNow(RFB_BUTTON.wheelUp)) actions.push({ kind: "scroll", dy: SCROLL_STEP, dx: 0 });
      if (pressedNow(RFB_BUTTON.wheelDown)) actions.push({ kind: "scroll", dy: -SCROLL_STEP, dx: 0 });
      if (pressedNow(RFB_BUTTON.wheelLeft)) actions.push({ kind: "scroll", dy: 0, dx: SCROLL_STEP });
      if (pressedNow(RFB_BUTTON.wheelRight)) actions.push({ kind: "scroll", dy: 0, dx: -SCROLL_STEP });
      mask = nextMask;
      at = { x, y };
      return actions;
    },
    releaseAll() {
      if (!at) return [];
      const ups = MAC_BUTTONS.filter(([bit]) => mask & bit).map(([, button]) => ({ kind: "up", button, x: at.x, y: at.y, clicks: clicks.get(button) ?? 1, flags: 0 }));
      mask = 0;
      return ups;
    },
  };
}
