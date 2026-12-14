const { ipcRenderer } = require("electron");

const TILE = 64;
const MAX_PIECE_WIDTH = 2048;
let width = 0;
let height = 0;
let columns = 0;
let rows = 0;
let canvas = null;
let context = null;
let sent = null;
let latest = null;
let framed = false;
let fresh = false;
let forceFull = true;
let waiter = null;
let answering = false;
let track = null;

const tileChanged = (before, after, left, right, top, bottom) => {
  for (let y = top; y < bottom; y += 1) {
    const base = y * width;
    for (let x = left; x < right; x += 1) {
      if (before[base + x] !== after[base + x]) return true;
    }
  }
  return false;
};

const changedTiles = (before, after) => {
  const dirty = new Uint8Array(columns * rows);
  for (let row = 0; row < rows; row += 1) {
    const top = row * TILE;
    const bottom = Math.min(top + TILE, height);
    for (let column = 0; column < columns; column += 1) {
      const left = column * TILE;
      if (tileChanged(before, after, left, Math.min(left + TILE, width), top, bottom)) dirty[row * columns + column] = 1;
    }
  }
  return dirty;
};

const piecesOf = dirty => {
  const open = new Map();
  const spans = [];
  for (let row = 0; row < rows; row += 1) {
    let column = 0;
    while (column < columns) {
      if (!dirty[row * columns + column]) { column += 1; continue; }
      const start = column;
      while (column < columns && dirty[row * columns + column]) column += 1;
      const key = `${start}:${column}`;
      const span = open.get(key);
      if (span && span.last === row - 1) span.last = row;
      else {
        const made = { start, end: column, first: row, last: row };
        open.set(key, made);
        spans.push(made);
      }
    }
  }
  const pieces = [];
  for (const span of spans) {
    const y = span.first * TILE;
    const h = Math.min((span.last + 1) * TILE, height) - y;
    const right = Math.min(span.end * TILE, width);
    for (let x = span.start * TILE; x < right; x += MAX_PIECE_WIDTH) pieces.push({ x, y, w: Math.min(MAX_PIECE_WIDTH, right - x), h });
  }
  return pieces;
};

const answer = async () => {
  if (!waiter || answering || !framed || !(fresh || forceFull)) return;
  answering = true;
  if (latest) {
    context.drawImage(latest, 0, 0, width, height);
    latest.close();
    latest = null;
  }
  const pixels = new Uint32Array(context.getImageData(0, 0, width, height).data.buffer);
  const dirty = forceFull || !sent ? new Uint8Array(columns * rows).fill(1) : changedTiles(sent, pixels);
  fresh = false;
  forceFull = false;
  if (!dirty.includes(1)) {
    answering = false;
    return;
  }
  const { id, quality } = waiter;
  waiter = null;
  const rects = await Promise.all(piecesOf(dirty).map(async piece => {
    const surface = new OffscreenCanvas(piece.w, piece.h);
    surface.getContext("2d", { alpha: false }).drawImage(canvas, piece.x, piece.y, piece.w, piece.h, 0, 0, piece.w, piece.h);
    const blob = await surface.convertToBlob({ type: "image/jpeg", quality });
    return { ...piece, jpeg: new Uint8Array(await blob.arrayBuffer()) };
  }));
  sent = pixels;
  answering = false;
  ipcRenderer.send("laterdog-mac-screen:tiles", { id, width, height, rects });
  void answer();
};

const readFrames = async reader => {
  let reason = "The screen picture ended";
  for (;;) {
    let next;
    try { next = await reader.read(); } catch (error) { reason = `The screen picture failed: ${error?.message ?? error}`; break; }
    if (next.done) break;
    latest?.close();
    latest = next.value;
    framed = true;
    fresh = true;
    void answer();
  }
  ipcRenderer.send("laterdog-mac-screen:failed", { reason });
};

ipcRenderer.on("laterdog-mac-screen:start", async (_event, request) => {
  try {
    width = request.width;
    height = request.height;
    columns = Math.ceil(width / TILE);
    rows = Math.ceil(height / TILE);
    canvas = new OffscreenCanvas(width, height);
    context = canvas.getContext("2d", { alpha: false, willReadFrequently: true });
    const stream = await navigator.mediaDevices.getDisplayMedia({
      audio: false,
      video: { width: { ideal: width }, height: { ideal: height }, frameRate: { ideal: request.fps, max: request.fps } },
    });
    track = stream.getVideoTracks()[0];
    const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    ipcRenderer.send("laterdog-mac-screen:ready", { width, height });
    void readFrames(reader);
  } catch (error) {
    ipcRenderer.send("laterdog-mac-screen:failed", { reason: String(error?.message ?? error) });
  }
});

ipcRenderer.on("laterdog-mac-screen:collect", (_event, { id, full, quality }) => {
  if (full) forceFull = true;
  waiter = { id, quality };
  void answer();
});

ipcRenderer.on("laterdog-mac-screen:refresh", () => {
  forceFull = true;
  void answer();
});

ipcRenderer.on("laterdog-mac-screen:stop", () => {
  track?.stop();
  latest?.close();
  latest = null;
});
