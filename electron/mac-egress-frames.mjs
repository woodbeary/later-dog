import net from "node:net";

export const FRAME = Object.freeze({ OPEN: 1, OPENED: 2, DATA: 3, CREDIT: 4, END: 5, CLOSE: 6 });
export const HEADER_BYTES = 5;
export const MAX_PAYLOAD = 64 * 1024;
export const STREAM_WINDOW = 256 * 1024;
export const MAX_STREAMS = 64;
export const CREDIT_BATCH = 16 * 1024;
export const MAX_STREAM_ID = 0xffff_ffff;
export const REFUSED = "refused";
export const REPLACED = 4000;
export const HOLDERS = Object.freeze(["this", "other", "none"]);
const MAX_HOST = 253;
const MAX_ERROR = 200;
const EMPTY = Buffer.alloc(0);
const TYPES = new Set(Object.values(FRAME));
const HOST_NAME = /^(?=.{1,253}$)[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,62})(?:\.[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,62}))*\.?$/;

const validStream = stream => Number.isInteger(stream) && stream >= 1 && stream <= MAX_STREAM_ID;

export function encodeFrame(type, stream, payload = EMPTY) {
  if (!TYPES.has(type)) throw new RangeError("Unknown egress frame type");
  if (!validStream(stream)) throw new RangeError("Egress stream id out of range");
  if (payload.length > MAX_PAYLOAD) throw new RangeError("Egress frame payload is too large");
  const frame = Buffer.allocUnsafe(HEADER_BYTES + payload.length);
  frame.writeUInt8(type, 0);
  frame.writeUInt32BE(stream, 1);
  frame.set(payload, HEADER_BYTES);
  return frame;
}

export function decodeFrame(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < HEADER_BYTES || bytes.length > HEADER_BYTES + MAX_PAYLOAD) return null;
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = view.readUInt8(0);
  const stream = view.readUInt32BE(1);
  if (!TYPES.has(type) || !validStream(stream)) return null;
  const payload = view.subarray(HEADER_BYTES);
  if (type === FRAME.DATA && payload.length === 0) return null;
  if ((type === FRAME.OPENED || type === FRAME.END) && payload.length !== 0) return null;
  if (type === FRAME.CREDIT && readCredit(payload) === null) return null;
  if (type === FRAME.OPEN && readOpen(payload) === null) return null;
  if (type === FRAME.CLOSE && readClose(payload) === null) return null;
  return { type, stream, payload };
}

export function validHost(host) {
  if (typeof host !== "string" || host.length === 0 || host.length > MAX_HOST) return false;
  return net.isIP(host) !== 0 || HOST_NAME.test(host);
}

export const validPort = port => Number.isInteger(port) && port >= 1 && port <= 65535;

export function openFrame(stream, host, port) {
  if (!validHost(host) || !validPort(port)) throw new RangeError("Egress destination is not valid");
  return encodeFrame(FRAME.OPEN, stream, Buffer.from(JSON.stringify({ host, port })));
}

export function readOpen(payload) {
  if (payload.length === 0 || payload.length > 512) return null;
  let parsed;
  try { parsed = JSON.parse(Buffer.from(payload).toString("utf8")); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const keys = Object.keys(parsed);
  if (keys.length !== 2 || !validHost(parsed.host) || !validPort(parsed.port)) return null;
  return { host: parsed.host, port: parsed.port };
}

export function creditFrame(stream, bytes) {
  if (!Number.isInteger(bytes) || bytes < 1 || bytes > STREAM_WINDOW) throw new RangeError("Egress credit out of range");
  const payload = Buffer.allocUnsafe(4);
  payload.writeUInt32BE(bytes, 0);
  return encodeFrame(FRAME.CREDIT, stream, payload);
}

export function readCredit(payload) {
  if (payload.length !== 4) return null;
  const bytes = Buffer.from(payload.buffer, payload.byteOffset, 4).readUInt32BE(0);
  return bytes >= 1 && bytes <= STREAM_WINDOW ? bytes : null;
}

export function closeFrame(stream, error) {
  if (error === undefined) return encodeFrame(FRAME.CLOSE, stream);
  return encodeFrame(FRAME.CLOSE, stream, Buffer.from(JSON.stringify({ error: String(error).slice(0, MAX_ERROR) })));
}

export function readClose(payload) {
  if (payload.length === 0) return {};
  if (payload.length > 1024) return null;
  let parsed;
  try { parsed = JSON.parse(Buffer.from(payload).toString("utf8")); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.error !== "string") return null;
  return { error: parsed.error.slice(0, MAX_ERROR) };
}

export function asBytes(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (Array.isArray(data) && data.every(Buffer.isBuffer)) return Buffer.concat(data);
  return null;
}
