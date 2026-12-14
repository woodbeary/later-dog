import assert from "node:assert/strict";
import { test } from "node:test";
import { inflateSync } from "node:zlib";
import { CLIPBOARD, clipboardProvide, compactLength, createRfbServer, ENCODING, jpegQuality, providedText, RFB_VERSION, tightJpegRect } from "./mac-screen-rfb.mjs";

const { default: Deflator } = await import(new URL("../node_modules/@novnc/novnc/core/deflator.js", import.meta.url).href);

const encodings = list => {
  const message = Buffer.alloc(4 + list.length * 4);
  message[0] = 2;
  message.writeUInt16BE(list.length, 2);
  list.forEach((encoding, index) => message.writeInt32BE(encoding, 4 + index * 4));
  return message;
};

const updateRequest = (incremental, width = 1280, height = 800) => {
  const message = Buffer.alloc(10);
  message[0] = 3;
  message[1] = incremental ? 1 : 0;
  message.writeUInt16BE(width, 6);
  message.writeUInt16BE(height, 8);
  return message;
};

const viewerCut = (flags, payload = Buffer.alloc(0)) => {
  const body = Buffer.concat([Buffer.alloc(4), payload]);
  body.writeUInt32BE(flags >>> 0, 0);
  const head = Buffer.alloc(8);
  head[0] = 6;
  head.writeInt32BE(-body.length, 4);
  return Buffer.concat([head, body]);
};

const noVncProvide = text => {
  const utf8 = Buffer.from(`${text.replace(/\r\n|\r|\n/g, "\r\n")}\0`, "utf8");
  const sized = Buffer.concat([Buffer.alloc(4), utf8]);
  sized.writeUInt32BE(utf8.length, 0);
  return viewerCut(CLIPBOARD.provide | CLIPBOARD.text, Buffer.from(new Deflator().deflate(new Uint8Array(sized))));
};

function server({ collect = async () => ({ width: 1280, height: 800, rects: [] }), clipboard = null } = {}) {
  const sent = [];
  const calls = { collect: [], refresh: 0, pointer: [], key: [], set: [], closed: null };
  const rfb = createRfbServer({
    width: 1280,
    height: 800,
    name: "later.dog",
    send: chunk => sent.push(Buffer.from(chunk)),
    close: reason => { calls.closed = reason; },
    screen: { collect: options => { calls.collect.push(options); return collect(options); }, refresh: () => { calls.refresh += 1; } },
    pointer: (x, y, mask) => calls.pointer.push([x, y, mask]),
    key: (keysym, down) => calls.key.push([keysym, down]),
    clipboard: clipboard ?? { set: text => calls.set.push(text), get: async () => "" },
  });
  return { rfb, sent, calls, all: () => Buffer.concat(sent) };
}

const handshake = ({ rfb, sent }) => {
  rfb.receive(Buffer.from(RFB_VERSION));
  rfb.receive(Buffer.from([1]));
  rfb.receive(Buffer.from([1]));
  sent.length = 0;
};

const settle = () => new Promise(resolve => setImmediate(resolve));

test("a viewer signs in with no password, the way the cloud computer's link is its own key", () => {
  const { rfb, sent, calls } = server();
  assert.equal(Buffer.concat(sent).toString("latin1"), RFB_VERSION);
  rfb.receive(Buffer.from("RFB 003.008\n").subarray(0, 5));
  rfb.receive(Buffer.from("RFB 003.008\n").subarray(5));
  assert.deepEqual([...sent[1]], [1, 1]);
  rfb.receive(Buffer.from([1]));
  assert.deepEqual([...sent[2]], [0, 0, 0, 0]);
  rfb.receive(Buffer.from([1]));
  const init = sent[3];
  assert.equal(init.readUInt16BE(0), 1280);
  assert.equal(init.readUInt16BE(2), 800);
  assert.equal(init[4], 32);
  assert.equal(init.subarray(24).toString(), "later.dog");
  assert.equal(calls.closed, null);
});

test("a viewer that speaks another version or asks for a password is turned away", () => {
  const other = server();
  other.rfb.receive(Buffer.from("RFB 003.003\n"));
  assert.equal(other.calls.closed, "The viewer speaks another VNC version");
  const password = server();
  password.rfb.receive(Buffer.from(RFB_VERSION));
  password.rfb.receive(Buffer.from([2]));
  assert.equal(password.calls.closed, "The viewer asked for another sign-in");
});

test("the screen goes out as JPEG pieces only when the viewer asks, whole the first time and changed parts after", async () => {
  const jpeg = Buffer.alloc(300, 7);
  const pending = [];
  const viewer = server({ collect: () => new Promise(resolve => pending.push(resolve)) });
  handshake(viewer);
  viewer.rfb.receive(encodings([ENCODING.tight, ENCODING.desktopSize, -32 + 9]));
  assert.equal(viewer.calls.collect.length, 0);
  viewer.rfb.receive(updateRequest(false));
  assert.deepEqual(viewer.calls.collect, [{ full: true, quality: jpegQuality(9) }]);
  pending.shift()({ width: 1280, height: 800, rects: [{ x: 0, y: 0, w: 1280, h: 800, jpeg }] });
  await settle();
  const update = viewer.all();
  assert.equal(update[0], 0);
  assert.equal(update.readUInt16BE(2), 1);
  assert.equal(update.readInt32BE(12), ENCODING.tight);
  assert.equal(update[16], 0x90);
  assert.deepEqual([...update.subarray(17, 19)], [...compactLength(300)]);
  assert.equal(update.length, 4 + 12 + 1 + 2 + 300);
  viewer.sent.length = 0;
  viewer.rfb.receive(updateRequest(true));
  assert.deepEqual(viewer.calls.collect[1], { full: false, quality: jpegQuality(9) });
  viewer.rfb.receive(updateRequest(false));
  assert.equal(viewer.calls.refresh, 1);
  pending.shift()({ width: 1280, height: 800, rects: [{ x: 64, y: 128, w: 64, h: 64, jpeg: Buffer.alloc(10) }] });
  await settle();
  assert.equal(viewer.all().readUInt16BE(4), 64);
  assert.equal(viewer.calls.collect.length, 3);
});

test("a new screen size reaches a viewer that takes it, and closes one that cannot", async () => {
  const resized = { width: 1440, height: 900, rects: [{ x: 0, y: 0, w: 1440, h: 900, jpeg: Buffer.alloc(4) }] };
  const taking = server({ collect: async () => resized });
  handshake(taking);
  taking.rfb.receive(encodings([ENCODING.tight, ENCODING.desktopSize]));
  taking.rfb.receive(updateRequest(false));
  await settle();
  const update = taking.all();
  assert.equal(update.readUInt16BE(2), 2);
  assert.equal(update.readUInt16BE(8), 1440);
  assert.equal(update.readUInt16BE(10), 900);
  assert.equal(update.readInt32BE(12), ENCODING.desktopSize);
  const fixed = server({ collect: async () => resized });
  handshake(fixed);
  fixed.rfb.receive(encodings([ENCODING.tight]));
  fixed.rfb.receive(updateRequest(false));
  await settle();
  assert.equal(fixed.calls.closed, "This Mac's screen changed size");
});

test("pieces are never wider than a viewer takes, and their lengths use the compact form", () => {
  assert.throws(() => tightJpegRect({ x: 0, y: 0, w: 2049, h: 1, jpeg: Buffer.alloc(1) }));
  assert.deepEqual([...compactLength(0x7f)], [0x7f]);
  assert.deepEqual([...compactLength(0x80)], [0x80, 0x01]);
  assert.deepEqual([...compactLength(0x4000)], [0x80, 0x80, 0x01]);
});

test("pointer and key messages reach the Mac, even split across chunks", () => {
  const viewer = server();
  handshake(viewer);
  const pointer = Buffer.from([5, 1, 0x01, 0x2c, 0x00, 0xc8]);
  const key = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61]);
  const both = Buffer.concat([pointer, key]);
  viewer.rfb.receive(both.subarray(0, 4));
  viewer.rfb.receive(both.subarray(4));
  assert.deepEqual(viewer.calls.pointer, [[300, 200, 1]]);
  assert.deepEqual(viewer.calls.key, [[0x61, true]]);
  viewer.rfb.receive(Buffer.from([9]));
  assert.match(viewer.calls.closed, /does not take/);
});

test("the clipboard goes both ways in the form the viewer packs it", async () => {
  const viewer = server({ clipboard: { set: text => viewer.calls.set.push(text), get: async () => "on the Mac" } });
  handshake(viewer);
  viewer.rfb.receive(encodings([ENCODING.tight, ENCODING.extendedClipboard]));
  const caps = viewer.all();
  assert.equal(caps[0], 3);
  assert.equal(caps.readUInt32BE(8) & CLIPBOARD.caps, CLIPBOARD.caps);
  viewer.sent.length = 0;
  viewer.rfb.receive(viewerCut(CLIPBOARD.notify | CLIPBOARD.text));
  assert.equal(viewer.all().readUInt32BE(8), CLIPBOARD.request | CLIPBOARD.text);
  viewer.rfb.receive(noVncProvide("café ✓\nline two"));
  assert.deepEqual(viewer.calls.set, ["café ✓\nline two"]);
  viewer.sent.length = 0;
  viewer.rfb.receive(viewerCut(CLIPBOARD.request | CLIPBOARD.text));
  await settle();
  const provided = viewer.all();
  assert.equal(provided.readUInt32BE(8), CLIPBOARD.provide | CLIPBOARD.text);
  assert.equal(providedText(CLIPBOARD.provide | CLIPBOARD.text, provided.subarray(12)), "on the Mac");
  viewer.sent.length = 0;
  viewer.rfb.clipboardChanged("café ✓\nline two");
  assert.equal(viewer.sent.length, 0);
  viewer.rfb.clipboardChanged("copied on the Mac");
  const pushed = viewer.all();
  const data = inflateSync(pushed.subarray(12));
  assert.equal(data.subarray(4, data.length - 1).toString("utf8"), "copied on the Mac");
  assert.equal(viewer.calls.closed, null);
});

test("a viewer without the extended clipboard gets Latin-1 text, and an unreadable clipboard message closes the screen", () => {
  const plain = server();
  handshake(plain);
  plain.rfb.receive(encodings([ENCODING.tight]));
  plain.rfb.clipboardChanged("café ✓");
  const cut = plain.all();
  assert.equal(cut[0], 3);
  assert.equal(cut.subarray(8).toString("latin1"), "café ?");
  const bad = server();
  handshake(bad);
  bad.rfb.receive(viewerCut(CLIPBOARD.provide | CLIPBOARD.text, Buffer.from("not zlib")));
  assert.equal(bad.calls.closed, "A clipboard message could not be read");
});

test("clipboard text this side sends reads back the same", () => {
  const message = clipboardProvide("line one\nline two ✓");
  assert.equal(providedText(message.readUInt32BE(8), message.subarray(12)), "line one\nline two ✓");
});
