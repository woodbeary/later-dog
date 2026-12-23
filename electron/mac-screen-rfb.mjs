import { constants as zlibConstants, deflateSync, inflateSync } from "node:zlib";

export const RFB_VERSION = "RFB 003.008\n";
export const ENCODING = Object.freeze({ tight: 7, desktopSize: -223, fence: -312, extendedClipboard: -1063131698 });
const FENCE = 248;
const FENCE_HEADER = 9;
const QUALITY_WORST = -32;
const QUALITY_BEST = -23;
const JPEG_QUALITY = Object.freeze([0.15, 0.29, 0.41, 0.42, 0.62, 0.77, 0.79, 0.86, 0.92, 0.97]);
export const DEFAULT_QUALITY_LEVEL = 6;
export const CLIPBOARD = Object.freeze({ text: 1, caps: 1 << 24, request: 1 << 25, peek: 1 << 26, notify: 1 << 27, provide: 1 << 28 });
export const CLIPBOARD_MAX = 1 << 20;
const CUT_TEXT_MAX = 4 << 20;
const SECURITY_NONE = 1;
const TIGHT_JPEG = 0x90;
const FENCE_ASK = Buffer.from([FENCE, 0, 0, 0, 0x80, 0, 0, 0, 1, 0]);
const MAX_RECT_WIDTH = 2048;

export const jpegQuality = level => JPEG_QUALITY[Math.max(0, Math.min(9, level))];

export function pixelFormat() {
  const format = Buffer.alloc(16);
  format.writeUInt8(32, 0);
  format.writeUInt8(24, 1);
  format.writeUInt8(0, 2);
  format.writeUInt8(1, 3);
  format.writeUInt16BE(255, 4);
  format.writeUInt16BE(255, 6);
  format.writeUInt16BE(255, 8);
  format.writeUInt8(16, 10);
  format.writeUInt8(8, 11);
  format.writeUInt8(0, 12);
  return format;
}

export function serverInit({ width, height, name }) {
  const title = Buffer.from(name, "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt16BE(width, 0);
  head.writeUInt16BE(height, 2);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(title.length, 0);
  return Buffer.concat([head, pixelFormat(), length, title]);
}

export function compactLength(length) {
  const bytes = [length & 0x7f];
  if (length > 0x7f) {
    bytes[0] |= 0x80;
    bytes.push((length >> 7) & 0x7f);
    if (length > 0x3fff) {
      bytes[1] |= 0x80;
      bytes.push((length >> 14) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

function rectHeader(x, y, w, h, encoding) {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(x, 0);
  head.writeUInt16BE(y, 2);
  head.writeUInt16BE(w, 4);
  head.writeUInt16BE(h, 6);
  head.writeInt32BE(encoding, 8);
  return head;
}

export function tightJpegRect({ x, y, w, h, jpeg }) {
  if (w > MAX_RECT_WIDTH) throw new Error("A screen piece is wider than a VNC viewer accepts");
  return Buffer.concat([rectHeader(x, y, w, h, ENCODING.tight), Buffer.from([TIGHT_JPEG]), compactLength(jpeg.length), jpeg]);
}

export const desktopSizeRect = (width, height) => rectHeader(0, 0, width, height, ENCODING.desktopSize);

export function framebufferUpdate(rects) {
  const head = Buffer.alloc(4);
  head.writeUInt8(0, 0);
  head.writeUInt16BE(rects.length, 2);
  return Buffer.concat([head, ...rects]);
}

function cutText(body, signedLength) {
  const head = Buffer.alloc(8);
  head.writeUInt8(3, 0);
  head.writeInt32BE(signedLength, 4);
  return Buffer.concat([head, body]);
}

export const latinCutText = text => {
  const body = Buffer.from([...text].map(character => { const point = character.codePointAt(0); return point > 0xff ? 0x3f : point; }));
  return cutText(body, body.length);
};

export function clipboardMessage(flags, payload = Buffer.alloc(0)) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(flags >>> 0, 0);
  const body = Buffer.concat([head, payload]);
  return cutText(body, -body.length);
}

export function clipboardCaps() {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(CLIPBOARD_MAX, 0);
  return clipboardMessage(CLIPBOARD.caps | CLIPBOARD.request | CLIPBOARD.peek | CLIPBOARD.notify | CLIPBOARD.provide | CLIPBOARD.text, size);
}

export function clipboardProvide(text) {
  const data = Buffer.concat([Buffer.from(text, "utf8"), Buffer.from([0])]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  return clipboardMessage(CLIPBOARD.provide | CLIPBOARD.text, deflateSync(Buffer.concat([length, data])));
}

export function providedText(flags, payload) {
  if (!(flags & CLIPBOARD.text)) return null;
  const data = inflateSync(payload, { finishFlush: zlibConstants.Z_SYNC_FLUSH, maxOutputLength: CLIPBOARD_MAX + 64 });
  let offset = 0;
  for (let format = 0; format < 16; format += 1) {
    if (!(flags & (1 << format))) continue;
    if (offset + 4 > data.length) return null;
    const size = data.readUInt32BE(offset);
    offset += 4;
    const chunk = data.subarray(offset, offset + size);
    offset += size;
    if (format === 0) return chunk.toString("utf8").replace(/\0$/, "").replaceAll("\r\n", "\n");
  }
  return null;
}

export function createRfbServer({ width, height, name, send, close, screen, pointer, key, clipboard }) {
  let state = "version";
  let pending = Buffer.alloc(0);
  let encodings = new Set();
  let toldEncodings = false;
  let qualityLevel = DEFAULT_QUALITY_LEVEL;
  let request = null;
  let collecting = false;
  let ended = false;
  let clipboardCapsSent = false;
  let lastToViewer = null;

  const end = reason => {
    if (ended) return;
    ended = true;
    close(reason);
  };

  const pump = async () => {
    if (ended || collecting || !request) return;
    collecting = true;
    const wanted = request;
    request = null;
    let update;
    try {
      update = await screen.collect({ full: wanted.full, quality: jpegQuality(qualityLevel) });
    } catch (error) {
      collecting = false;
      end(error?.message ?? "The screen stopped");
      return;
    }
    collecting = false;
    if (ended || !update) return;
    const rects = [];
    if (update.width !== width || update.height !== height) {
      if (!encodings.has(ENCODING.desktopSize)) { end("This Mac's screen changed size"); return; }
      width = update.width;
      height = update.height;
      rects.push(desktopSizeRect(width, height));
    }
    for (const rect of update.rects) rects.push(tightJpegRect(rect));
    if (rects.length) send(framebufferUpdate(rects));
    else request ??= wanted;
    void pump();
  };

  const wantUpdate = full => {
    if (collecting && full) { screen.refresh(); request ??= { full: false }; return; }
    request = { full: full || request?.full === true };
    void pump();
  };

  const takeClipboardFromViewer = text => {
    if (typeof text !== "string" || text.length > CLIPBOARD_MAX) return;
    lastToViewer = text;
    clipboard?.set(text);
  };

  const extendedCutText = body => {
    if (body.length < 4) { end("A clipboard message was cut short"); return; }
    const flags = body.readUInt32BE(0);
    const payload = body.subarray(4);
    if (flags & CLIPBOARD.caps) return;
    if (flags & CLIPBOARD.provide) {
      let text = null;
      try { text = providedText(flags, payload); } catch { end("A clipboard message could not be read"); return; }
      if (text !== null) takeClipboardFromViewer(text);
      return;
    }
    if (flags & CLIPBOARD.notify) {
      if (flags & CLIPBOARD.text) send(clipboardMessage(CLIPBOARD.request | CLIPBOARD.text));
      return;
    }
    if (flags & (CLIPBOARD.request | CLIPBOARD.peek)) {
      void Promise.resolve(clipboard?.get()).then(text => {
        if (ended || typeof text !== "string" || !text) return;
        send(flags & CLIPBOARD.request ? clipboardProvide(text) : clipboardMessage(CLIPBOARD.notify | CLIPBOARD.text));
      }).catch(() => {});
    }
  };

  const message = () => {
    const type = pending[0];
    if (type === 0) return pending.length >= 20 ? 20 : 0;
    if (type === 2) {
      if (pending.length < 4) return 0;
      const count = pending.readUInt16BE(2);
      const size = 4 + count * 4;
      if (pending.length < size) return 0;
      encodings = new Set(Array.from({ length: count }, (_, index) => pending.readInt32BE(4 + index * 4)));
      toldEncodings = true;
      for (const encoding of encodings) {
        if (encoding >= QUALITY_WORST && encoding <= QUALITY_BEST) qualityLevel = encoding - QUALITY_WORST;
      }
      if (encodings.has(ENCODING.extendedClipboard) && !clipboardCapsSent) {
        clipboardCapsSent = true;
        send(clipboardCaps());
      }
      return size;
    }
    if (type === 3) {
      if (pending.length < 10) return 0;
      wantUpdate(pending[1] === 0);
      return 10;
    }
    if (type === 4) {
      if (pending.length < 8) return 0;
      key(pending.readUInt32BE(4), pending[1] !== 0);
      return 8;
    }
    if (type === 5) {
      if (pending.length < 6) return 0;
      pointer(pending.readUInt16BE(2), pending.readUInt16BE(4), pending[1]);
      return 6;
    }
    if (type === 6) {
      if (pending.length < 8) return 0;
      const length = pending.readInt32BE(4);
      const size = Math.abs(length);
      if (size > CUT_TEXT_MAX) { end("A clipboard message was too large"); return 0; }
      if (pending.length < 8 + size) return 0;
      const body = pending.subarray(8, 8 + size);
      if (length >= 0) takeClipboardFromViewer(body.toString("latin1"));
      else extendedCutText(Buffer.from(body));
      return 8 + size;
    }
    if (type === FENCE) {
      if (pending.length < FENCE_HEADER) return 0;
      const size = FENCE_HEADER + pending[FENCE_HEADER - 1];
      return pending.length >= size ? size : 0;
    }
    end(`The viewer sent a message this Mac does not take (${type})`);
    return 0;
  };

  const step = () => {
    if (state === "version") {
      if (pending.length < 12) return 0;
      if (pending.subarray(0, 12).toString("latin1") !== RFB_VERSION) { end("The viewer speaks another VNC version"); return 0; }
      state = "security";
      send(Buffer.from([1, SECURITY_NONE]));
      return 12;
    }
    if (state === "security") {
      if (pending.length < 1) return 0;
      if (pending[0] !== SECURITY_NONE) { end("The viewer asked for another sign-in"); return 0; }
      state = "init";
      send(Buffer.alloc(4));
      return 1;
    }
    if (state === "init") {
      if (pending.length < 1) return 0;
      state = "normal";
      send(serverInit({ width, height, name }));
      return 1;
    }
    return pending.length ? message() : 0;
  };

  send(Buffer.from(RFB_VERSION, "latin1"));

  return {
    receive(chunk) {
      if (ended) return;
      pending = pending.length ? Buffer.concat([pending, Buffer.from(chunk)]) : Buffer.from(chunk);
      for (;;) {
        const used = step();
        if (ended || used === 0) break;
        pending = pending.subarray(used);
      }
    },
    clipboardChanged(text) {
      if (ended || state !== "normal" || typeof text !== "string" || !text || text === lastToViewer) return;
      lastToViewer = text;
      if (encodings.has(ENCODING.extendedClipboard)) send(clipboardProvide(text.slice(0, CLIPBOARD_MAX)));
      else send(latinCutText(text));
    },
    ask() {
      if (!ended && state === "normal" && encodings.has(ENCODING.fence)) send(FENCE_ASK);
    },
    cannotBeAsked: () => toldEncodings && !encodings.has(ENCODING.fence),
    end,
    ended: () => ended,
  };
}
