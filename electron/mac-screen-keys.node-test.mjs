import assert from "node:assert/strict";
import { test } from "node:test";
import { createMacKeys, createMacPointer, keysymText, MAC_FLAG, placeKey, RFB_BUTTON, SCROLL_STEP, usKeyFor } from "./mac-screen-keys.mjs";

const KEYSYM = Object.freeze({ shift: 0xffe1, control: 0xffe3, commandFromMac: 0xffe9, optionFromMac: 0xff7e, returnKey: 0xff0d, left: 0xff51, f5: 0xffc2 });

test("typed characters arrive as themselves, whatever the Mac's keyboard layout", () => {
  const keys = createMacKeys();
  assert.deepEqual(keys.press(0x61, true), [{ code: 0, down: true, flags: 0, text: "a" }]);
  assert.deepEqual(keys.press(0x61, false), [{ code: 0, down: false, flags: 0, text: "a" }]);
  assert.deepEqual(keys.press(0x40, true), [{ code: 19, down: true, flags: MAC_FLAG.shift, text: "@" }]);
  assert.deepEqual(keys.press(0xe9, true), [{ code: 0, down: true, flags: 0, text: "é" }]);
  assert.deepEqual(keys.press(0x01000000 + 0x65e5, true), [{ code: 0, down: true, flags: 0, text: "日" }]);
  assert.deepEqual(keys.press(0x01000000 + 0x1f600, true), [{ code: 0, down: true, flags: 0, text: "😀" }]);
  assert.equal(keysymText(0x01000000 + 0xd800), null);
  assert.equal(keysymText(0xff0d), null);
});

test("Command or Control makes a shortcut, which carries the character for the Mac's layout to place", () => {
  const keys = createMacKeys();
  assert.deepEqual(keys.press(KEYSYM.commandFromMac, true), [{ code: 55, down: true, flags: MAC_FLAG.command }]);
  assert.deepEqual(keys.press(0x63, true), [{ code: 8, down: true, flags: MAC_FLAG.command, place: "c" }]);
  assert.deepEqual(keys.press(0x63, true), [{ code: 8, down: true, flags: MAC_FLAG.command, place: "c" }]);
  assert.deepEqual(keys.press(0x63, false), [{ code: 8, down: false, flags: MAC_FLAG.command, place: "c" }]);
  assert.deepEqual(keys.press(KEYSYM.commandFromMac, false), [{ code: 55, down: false, flags: 0 }]);
  keys.press(KEYSYM.control, true);
  assert.deepEqual(keys.press(0x63, true), [{ code: 8, down: true, flags: MAC_FLAG.control, place: "c" }]);
  assert.deepEqual(keys.press(0x43, true), [{ code: 8, down: true, flags: MAC_FLAG.control, place: "C" }]);
  assert.deepEqual(keys.press(0x2b, true), [{ code: 24, down: true, flags: MAC_FLAG.control, place: "+" }]);
  assert.deepEqual(keys.press(0x01000000 + 0x441, true), [{ code: -1, down: true, flags: MAC_FLAG.control, place: "\u0441" }]);
  assert.deepEqual(keys.releaseAll().map(key => key.place), ["\u0441", "+", "C", "c", undefined]);
});

test("Space and the named keys under Command or Control go as their own keys", () => {
  const keys = createMacKeys();
  keys.press(KEYSYM.control, true);
  assert.deepEqual(keys.press(0x20, true), [{ code: 49, down: true, flags: MAC_FLAG.control }]);
  assert.deepEqual(keys.press(KEYSYM.left, true), [{ code: 123, down: true, flags: MAC_FLAG.control }]);
  assert.deepEqual(keys.press(KEYSYM.returnKey, true), [{ code: 36, down: true, flags: MAC_FLAG.control }]);
});

test("Option still types what the viewer's keyboard made of it", () => {
  const keys = createMacKeys();
  assert.deepEqual(keys.press(KEYSYM.optionFromMac, true), [{ code: 58, down: true, flags: MAC_FLAG.option }]);
  assert.deepEqual(keys.press(0xe7, true), [{ code: 0, down: true, flags: MAC_FLAG.option, text: "ç" }]);
});

test("named keys go as their Mac keys, and keys a Mac has no use for are left out", () => {
  const keys = createMacKeys();
  assert.deepEqual(keys.press(KEYSYM.returnKey, true), [{ code: 36, down: true, flags: 0 }]);
  assert.deepEqual(keys.press(KEYSYM.left, true), [{ code: 123, down: true, flags: 0 }]);
  assert.deepEqual(keys.press(KEYSYM.f5, true), [{ code: 96, down: true, flags: 0 }]);
  assert.deepEqual(keys.press(0xffe5, true), []);
  assert.deepEqual(keys.press(0x1234, false), []);
});

test("closing the screen lets go of every key still held, last pressed first", () => {
  const keys = createMacKeys();
  keys.press(KEYSYM.shift, true);
  keys.press(KEYSYM.commandFromMac, true);
  keys.press(0x61, true);
  assert.deepEqual(keys.releaseAll().map(key => [key.code, key.down]), [[0, false], [55, false], [56, false]]);
  assert.equal(keys.flags(), 0);
  assert.deepEqual(keys.releaseAll(), []);
});

test("the pointer moves, clicks, double-clicks, drags and right-clicks where the viewer points", () => {
  let now = 1000;
  const pointer = createMacPointer({ now: () => now });
  assert.deepEqual(pointer.move(10, 20, 0), [{ kind: "move", x: 10, y: 20, flags: 0 }]);
  assert.deepEqual(pointer.move(10, 20, RFB_BUTTON.left), [{ kind: "down", button: 0, x: 10, y: 20, clicks: 1, flags: 0 }]);
  assert.deepEqual(pointer.move(10, 20, 0), [{ kind: "up", button: 0, x: 10, y: 20, clicks: 1, flags: 0 }]);
  now += 200;
  assert.deepEqual(pointer.move(12, 21, RFB_BUTTON.left).at(-1), { kind: "down", button: 0, x: 12, y: 21, clicks: 2, flags: 0 });
  assert.deepEqual(pointer.move(40, 21, RFB_BUTTON.left), [{ kind: "drag", button: 0, x: 40, y: 21, flags: 0 }]);
  assert.deepEqual(pointer.move(40, 21, 0), [{ kind: "up", button: 0, x: 40, y: 21, clicks: 2, flags: 0 }]);
  now += 2000;
  assert.deepEqual(pointer.move(40, 21, RFB_BUTTON.left).at(-1).clicks, 1);
  pointer.move(40, 21, 0);
  assert.deepEqual(pointer.move(40, 21, RFB_BUTTON.right), [{ kind: "down", button: 1, x: 40, y: 21, clicks: 1, flags: 0 }]);
  assert.deepEqual(pointer.move(40, 21, 0, MAC_FLAG.command), [{ kind: "up", button: 1, x: 40, y: 21, clicks: 1, flags: MAC_FLAG.command }]);
});

test("each wheel step scrolls once, either way, and a closing screen lets go of a held button", () => {
  const pointer = createMacPointer();
  pointer.move(5, 5, 0);
  assert.deepEqual(pointer.move(5, 5, RFB_BUTTON.wheelUp), [{ kind: "scroll", dy: SCROLL_STEP, dx: 0 }]);
  assert.deepEqual(pointer.move(5, 5, 0), []);
  assert.deepEqual(pointer.move(5, 5, RFB_BUTTON.wheelDown), [{ kind: "scroll", dy: -SCROLL_STEP, dx: 0 }]);
  pointer.move(5, 5, 0);
  assert.deepEqual(pointer.move(5, 5, RFB_BUTTON.wheelRight), [{ kind: "scroll", dy: 0, dx: -SCROLL_STEP }]);
  pointer.move(5, 5, RFB_BUTTON.left);
  assert.deepEqual(pointer.releaseAll(), [{ kind: "up", button: 0, x: 5, y: 5, clicks: 1, flags: 0 }]);
  assert.deepEqual(pointer.releaseAll(), []);
});

const PLAIN = 0;
const SHIFT = MAC_FLAG.shift;
const CONTROL = MAC_FLAG.control;
const COMMAND = MAC_FLAG.command;
const layout = layers => (code, mods) => layers[mods]?.[code] ?? "";
const US = layout({
  [PLAIN]: { 0: "a", 6: "z", 8: "c", 24: "=" },
  [SHIFT]: { 0: "A", 6: "Z", 8: "C", 24: "+" },
  [CONTROL]: { 0: "\x01", 6: "\x1a", 8: "\x03" },
  [COMMAND]: { 0: "a", 6: "z", 8: "c", 24: "=" },
  [COMMAND | SHIFT]: { 24: "+" },
});

test("a shortcut's letter is pressed where the Mac's own layout has it", () => {
  const german = layout({ [PLAIN]: { 6: "y", 16: "z" }, [CONTROL]: { 6: "\x19", 16: "\x1a" }, [COMMAND]: { 6: "y", 16: "z" } });
  assert.deepEqual(placeKey(german, 6, "z", CONTROL), { code: 16, shift: false });
  assert.deepEqual(placeKey(german, 6, "z", COMMAND), { code: 16, shift: false });
  const french = layout({ [PLAIN]: { 0: "q", 12: "a" }, [CONTROL]: { 0: "\x11", 12: "\x01" }, [COMMAND]: { 0: "q", 12: "a" } });
  assert.deepEqual(placeKey(french, 0, "a", CONTROL), { code: 12, shift: false });
  const dvorak = layout({ [PLAIN]: { 8: "j", 34: "c" }, [CONTROL]: { 8: "\x0a", 34: "\x03" }, [COMMAND]: { 8: "j", 34: "c" } });
  assert.deepEqual(placeKey(dvorak, 8, "c", CONTROL), { code: 34, shift: false });
  assert.deepEqual(placeKey(dvorak, 8, "c", COMMAND), { code: 34, shift: false });
  const dvorakQwertyCommand = layout({ [PLAIN]: { 8: "j", 34: "c" }, [CONTROL]: { 8: "\x03" }, [COMMAND]: { 8: "c", 34: "g" } });
  assert.deepEqual(placeKey(dvorakQwertyCommand, 8, "c", COMMAND), { code: 8, shift: false });
  assert.deepEqual(placeKey(dvorakQwertyCommand, 8, "c", CONTROL), { code: 8, shift: false });
  const russian = layout({ [PLAIN]: { 8: "\u0441" }, [COMMAND]: { 8: "c" } });
  assert.deepEqual(placeKey(russian, 8, "c", COMMAND), { code: 8, shift: false });
  assert.deepEqual(placeKey(russian, 8, "c", CONTROL), { code: 8, shift: false });
  assert.deepEqual(placeKey(russian, -1, "\u0441", COMMAND), { code: 8, shift: false });
});

test("Control alone goes to the key that types the letter, and by the Control layer only when no key does", () => {
  const split = layout({ [CONTROL]: { 34: "\x03" }, [COMMAND]: { 8: "c" } });
  assert.deepEqual(placeKey(split, 8, "c", CONTROL), { code: 8, shift: false });
  assert.deepEqual(placeKey(split, 8, "c", COMMAND), { code: 8, shift: false });
  assert.deepEqual(placeKey(split, 8, "c", COMMAND | CONTROL), { code: 8, shift: false });
  const unprinted = layout({ [PLAIN]: { 34: "\u00e7" }, [CONTROL]: { 34: "\x03" }, [COMMAND]: { 34: "\u00e7" } });
  assert.deepEqual(placeKey(unprinted, 8, "c", CONTROL), { code: 34, shift: false });
  assert.equal(placeKey(unprinted, 8, "c", COMMAND), null);
});

const CROSSED_CONTROL_TABLES = {
  "Italian Pro": {
    letters: { 6: "z", 13: "w", 41: "\u00f2", 46: "m" },
    control: { 6: "\x17", 13: "\x1a", 41: "\r", 46: "?" },
    wanted: { z: 6, w: 13, m: 46 },
  },
  "Czech QWERTY": {
    letters: { 6: "z", 16: "y", 50: "\\" },
    control: { 6: "\x19", 16: "\x1c", 50: "\x1a" },
    wanted: { z: 6, y: 16 },
  },
  "Slovak QWERTY": {
    letters: { 6: "z", 16: "y" },
    control: { 6: "\x19", 16: "\x1a" },
    wanted: { z: 6, y: 16 },
  },
  "Hebrew PC": {
    plain: { 0: "\u05e9", 1: "\u05d3" },
    letters: { 0: "a", 1: "s" },
    control: { 0: "\x13", 1: "\x01" },
    wanted: { a: 0, s: 1 },
  },
};

for (const [name, { letters, plain = letters, control, wanted }] of Object.entries(CROSSED_CONTROL_TABLES)) {
  test(`Control and a letter press that letter's own key on ${name}, whose Control table gives another key its code`, () => {
    const mac = layout({ [PLAIN]: plain, [CONTROL]: control, [COMMAND]: letters });
    for (const [letter, code] of Object.entries(wanted)) {
      assert.deepEqual(placeKey(mac, usKeyFor(letter).code, letter, CONTROL), { code, shift: false }, letter);
    }
  });
}

test("an uppercase letter or a shifted mark adds Shift, and a digit no key gives with Command keeps its position", () => {
  assert.deepEqual(placeKey(US, 8, "C", COMMAND), { code: 8, shift: true });
  assert.deepEqual(placeKey(US, 8, "C", CONTROL), { code: 8, shift: true });
  assert.deepEqual(placeKey(US, 24, "=", COMMAND), { code: 24, shift: false });
  assert.deepEqual(placeKey(US, 24, "+", COMMAND), { code: 24, shift: true });
  const french = layout({ [PLAIN]: { 18: "&" }, [SHIFT]: { 18: "1" }, [COMMAND]: { 18: "&" } });
  assert.deepEqual(placeKey(french, 18, "1", COMMAND), { code: 18, shift: false });
});

test("a digit is pressed where the layout gives it with Command, even off the US number row", () => {
  const dvorakRight = layout({ [COMMAND]: { 6: "9", 25: "p" } });
  assert.deepEqual(placeKey(dvorakRight, 25, "9", COMMAND), { code: 6, shift: false });
  assert.deepEqual(placeKey(dvorakRight, 25, "9", CONTROL), { code: 6, shift: false });
  const dvorakLeft = layout({ [COMMAND]: { 18: "[", 24: "1" } });
  assert.deepEqual(placeKey(dvorakLeft, 18, "1", COMMAND), { code: 24, shift: false });
  const hungarian = layout({ [COMMAND]: { 10: "0", 29: "\u00f6" } });
  assert.deepEqual(placeKey(hungarian, 29, "0", COMMAND), { code: 10, shift: false });
  assert.equal(placeKey(layout({ [COMMAND]: { 25: "p" } }), 25, "9", COMMAND), null);
});

test("a mark goes to the key that gives it with Command and Shift before a key that only prints it", () => {
  const estonian = layout({
    [PLAIN]: { 24: "\u00b4", 27: "+", 43: ",", 50: "<" },
    [COMMAND]: { 24: "=", 27: "-", 43: ",", 50: "`" },
    [COMMAND | SHIFT]: { 24: "+", 27: "_", 43: "<", 50: "~" },
  });
  assert.deepEqual(placeKey(estonian, 24, "+", COMMAND), { code: 24, shift: true });
  assert.deepEqual(placeKey(estonian, 24, "+", CONTROL), { code: 24, shift: true });
  assert.deepEqual(placeKey(estonian, 43, "<", COMMAND), { code: 43, shift: true });
});

test("a mark never presses a key that Command reads as a letter, while a letter without case still does", () => {
  const dvorakQwerty = layout({ [PLAIN]: { 12: "'" }, [SHIFT]: { 12: "\"" }, [COMMAND]: { 12: "q" }, [COMMAND | SHIFT]: { 12: "q" } });
  assert.equal(placeKey(dvorakQwerty, 39, "'", COMMAND), null);
  assert.equal(placeKey(dvorakQwerty, 39, "\"", COMMAND), null);
  assert.equal(placeKey(dvorakQwerty, 39, "'", CONTROL), null);
  const hebrew = layout({ [PLAIN]: { 0: "\u05e9" }, [COMMAND]: { 0: "a" } });
  assert.deepEqual(placeKey(hebrew, -1, "\u05e9", COMMAND), { code: 0, shift: false });
  const hindi = layout({ [PLAIN]: { 14: "\u093e" }, [COMMAND]: { 14: "e" } });
  assert.deepEqual(placeKey(hindi, -1, "\u093e", COMMAND), { code: 14, shift: false });
});

test("where two keys give the same control code, Control goes to the one that types the letter", () => {
  const turkish = layout({ [PLAIN]: { 7: "\u00f6", 17: "o" }, [CONTROL]: { 7: "\x0f", 17: "\x0f" }, [COMMAND]: { 7: "\u00f6", 17: "o" } });
  assert.deepEqual(placeKey(turkish, 31, "o", CONTROL), { code: 17, shift: false });
  assert.deepEqual(placeKey(turkish, 31, "O", CONTROL), { code: 17, shift: true });
});

test("a character the layout cannot type presses nothing, and Return, Tab and Space are never tried", () => {
  assert.equal(placeKey(US, -1, "\u20ac", COMMAND), null);
  assert.equal(placeKey(US, -1, "\u0441", CONTROL), null);
  assert.equal(placeKey(US, -1, "7", COMMAND), null);
  const asked = [];
  placeKey((code) => { asked.push(code); return ""; }, 8, "c", COMMAND);
  assert.equal(asked[0], 8);
  const codes = [...new Set(asked)].sort((a, b) => a - b);
  assert.deepEqual(codes, [...Array.from({ length: 51 }, (_, code) => code).filter(code => ![36, 48, 49].includes(code)), 93, 94]);
});

const NUMBER_ROW_UNDER_COMMAND = { 20: "3", 21: "4", 22: "6", 23: "5" };

test("a mark is never turned into a Command+Shift screenshot, whether Shift is added for it or held by the person", () => {
  const hungarian = layout({ [SHIFT]: { 20: "+", 22: "/" }, [COMMAND]: NUMBER_ROW_UNDER_COMMAND, [COMMAND | SHIFT]: NUMBER_ROW_UNDER_COMMAND });
  assert.equal(placeKey(hungarian, 24, "+", COMMAND), null);
  assert.equal(placeKey(hungarian, 24, "+", COMMAND | CONTROL), null);
  assert.equal(placeKey(hungarian, 24, "+", COMMAND | SHIFT), null);
  assert.deepEqual(placeKey(hungarian, 24, "+", CONTROL), { code: 20, shift: true });
  assert.deepEqual(placeKey(hungarian, 44, "/", COMMAND), { code: 22, shift: true });
  const french = layout({ [PLAIN]: { 20: "\"", 21: "'", 23: "(" }, [COMMAND]: { 20: "\"", 21: "'", 23: "(" } });
  for (const [usCode, mark, code] of [[39, "\"", 20], [39, "'", 21], [25, "(", 23]]) {
    assert.deepEqual(placeKey(french, usCode, mark, COMMAND), { code, shift: false });
    assert.equal(placeKey(french, usCode, mark, COMMAND | SHIFT), null);
  }
  const arabic = layout({ [PLAIN]: { 21: "\u0e20" }, [SHIFT]: { 20: "\u0623" }, [COMMAND]: NUMBER_ROW_UNDER_COMMAND });
  assert.equal(placeKey(arabic, -1, "\u0623", COMMAND), null);
  assert.deepEqual(placeKey(arabic, -1, "\u0e20", COMMAND), { code: 21, shift: false });
  assert.equal(placeKey(arabic, -1, "\u0e20", COMMAND | SHIFT), null);
});

test("a mark still goes to its own US screenshot key or to another key that types it, and a capital letter is left alone", () => {
  const us = layout({ [SHIFT]: { 20: "#", 21: "$", 23: "%" }, [COMMAND]: NUMBER_ROW_UNDER_COMMAND, [COMMAND | SHIFT]: NUMBER_ROW_UNDER_COMMAND });
  for (const [mark, code] of [["#", 20], ["$", 21], ["%", 23]]) {
    assert.deepEqual(placeKey(us, code, mark, COMMAND), { code, shift: true });
    assert.deepEqual(placeKey(us, code, mark, COMMAND | SHIFT), { code, shift: true });
  }
  const twice = layout({ [SHIFT]: { 20: "*", 30: "*" }, [COMMAND]: { ...NUMBER_ROW_UNDER_COMMAND, 30: "$" } });
  assert.deepEqual(placeKey(twice, 28, "*", COMMAND), { code: 30, shift: true });
  const dvorakLeft = layout({ [PLAIN]: { 21: "p" }, [COMMAND]: { 21: "p" } });
  assert.deepEqual(placeKey(dvorakLeft, 35, "P", COMMAND), { code: 21, shift: true });
  assert.deepEqual(placeKey(dvorakLeft, 35, "p", COMMAND | SHIFT), { code: 21, shift: false });
});
