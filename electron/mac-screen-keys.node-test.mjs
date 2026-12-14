import assert from "node:assert/strict";
import { test } from "node:test";
import { createMacKeys, createMacPointer, keysymText, MAC_FLAG, RFB_BUTTON, SCROLL_STEP } from "./mac-screen-keys.mjs";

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

test("Command from a Mac or iPhone viewer makes a shortcut, which goes as the key itself", () => {
  const keys = createMacKeys();
  assert.deepEqual(keys.press(KEYSYM.commandFromMac, true), [{ code: 55, down: true, flags: MAC_FLAG.command }]);
  assert.deepEqual(keys.press(0x63, true), [{ code: 8, down: true, flags: MAC_FLAG.command }]);
  assert.deepEqual(keys.press(0x63, false), [{ code: 8, down: false, flags: MAC_FLAG.command }]);
  assert.deepEqual(keys.press(KEYSYM.commandFromMac, false), [{ code: 55, down: false, flags: 0 }]);
  keys.press(KEYSYM.control, true);
  assert.deepEqual(keys.press(0x63, true), [{ code: 8, down: true, flags: MAC_FLAG.control }]);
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
