import net from "node:net";
import os from "node:os";
import dns from "node:dns/promises";
import {
  asBytes, closeFrame, creditFrame, decodeFrame, encodeFrame, FRAME, CREDIT_BATCH, HOLDERS, MAX_PAYLOAD, MAX_STREAMS, readCredit, readOpen, REFUSED, REPLACED, STREAM_WINDOW,
} from "./mac-egress-frames.mjs";

export const WEB_PORTS = Object.freeze([80, 443]);
export const RETRY_STEPS_MS = Object.freeze([2000, 5000, 15_000, 60_000]);
export const EGRESS_PATH = "/api/egress/mac/";
export const SETTLE_MS = 10_000;
const CONNECT_MS = 10_000;
const PROTOCOL_ERROR = 1002;
const OPEN = 1;

const PRIVATE_V4 = [
  [[0, 0, 0, 0], 8], [[10, 0, 0, 0], 8], [[100, 64, 0, 0], 10], [[127, 0, 0, 0], 8], [[169, 254, 0, 0], 16], [[172, 16, 0, 0], 12],
  [[192, 0, 0, 0], 24], [[192, 0, 2, 0], 24], [[192, 88, 99, 0], 24], [[192, 168, 0, 0], 16], [[198, 18, 0, 0], 15],
  [[198, 51, 100, 0], 24], [[203, 0, 113, 0], 24], [[224, 0, 0, 0], 4], [[240, 0, 0, 0], 4],
];
const v6 = (words, bits) => [words.flatMap(word => [word >> 8, word & 0xff]), bits];
const PRIVATE_V6 = [
  v6([0, 0, 0, 0, 0, 0, 0, 0], 96), v6([0x64, 0xff9b, 1, 0, 0, 0, 0, 0], 48), v6([0x100, 0, 0, 0, 0, 0, 0, 0], 64),
  v6([0x2001, 0xdb8, 0, 0, 0, 0, 0, 0], 32), v6([0xfc00, 0, 0, 0, 0, 0, 0, 0], 7), v6([0xfe80, 0, 0, 0, 0, 0, 0, 0], 10),
  v6([0xfec0, 0, 0, 0, 0, 0, 0, 0], 10), v6([0xff00, 0, 0, 0, 0, 0, 0, 0], 8), v6([0, 0, 0, 0, 0xffff, 0, 0, 0], 96),
];
const MAPPED = v6([0, 0, 0, 0, 0, 0xffff, 0, 0], 96);
const NAT64 = v6([0x64, 0xff9b, 0, 0, 0, 0, 0, 0], 96);
const SIX_TO_FOUR = v6([0x2002, 0, 0, 0, 0, 0, 0, 0], 16);
const GLOBAL_V6 = v6([0x2000, 0, 0, 0, 0, 0, 0, 0], 3);
export const OWN_SITE_BITS = 48;

const inPrefix = (bytes, [base, bits]) => {
  for (let index = 0; index < base.length && bits > 0; index++, bits -= 8) {
    const mask = bits >= 8 ? 0xff : (0xff << (8 - bits)) & 0xff;
    if ((bytes[index] & mask) !== (base[index] & mask)) return false;
  }
  return true;
};

function v4Bytes(text) {
  const parts = text.split(".");
  if (parts.length !== 4 || !parts.every(part => /^\d{1,3}$/.test(part))) return null;
  const bytes = parts.map(Number);
  return bytes.every(byte => byte <= 255) ? bytes : null;
}

function v6Bytes(text) {
  let head = text.split("%")[0];
  let tail = null;
  if (head.includes(".")) {
    const cut = head.lastIndexOf(":");
    tail = v4Bytes(head.slice(cut + 1));
    if (!tail) return null;
    head = `${head.slice(0, cut + 1)}0:0`;
  }
  const halves = head.split("::");
  if (halves.length > 2) return null;
  const words = half => half === "" ? [] : half.split(":");
  const left = words(halves[0]);
  const right = halves.length === 2 ? words(halves[1]) : [];
  const gap = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (gap < 0 || (halves.length === 2 && gap === 0 && left.length + right.length !== 8)) return null;
  const all = [...left, ...Array(gap).fill("0"), ...right];
  if (all.length !== 8 || !all.every(word => /^[0-9a-f]{1,4}$/i.test(word))) return null;
  const bytes = all.flatMap(word => { const value = parseInt(word, 16); return [value >> 8, value & 0xff]; });
  if (tail) bytes.splice(12, 4, ...tail);
  return bytes;
}

const publicV4 = bytes => !PRIVATE_V4.some(prefix => inPrefix(bytes, prefix));

export function publicAddress(address) {
  if (typeof address !== "string") return false;
  const family = net.isIP(address.split("%")[0]);
  if (family === 4) { const bytes = v4Bytes(address); return Boolean(bytes) && publicV4(bytes); }
  if (family !== 6) return false;
  const bytes = v6Bytes(address);
  if (!bytes) return false;
  if (inPrefix(bytes, MAPPED) || inPrefix(bytes, NAT64)) return publicV4(bytes.slice(12));
  if (inPrefix(bytes, SIX_TO_FOUR)) return publicV4(bytes.slice(2, 6));
  return !PRIVATE_V6.some(prefix => inPrefix(bytes, prefix));
}

function addressBytes(address) {
  if (typeof address !== "string") return null;
  const bare = address.split("%")[0];
  const family = net.isIP(bare);
  if (family === 4) return v4Bytes(bare);
  if (family !== 6) return null;
  const bytes = v6Bytes(bare);
  return bytes && inPrefix(bytes, MAPPED) ? bytes.slice(12) : bytes;
}

export function ownNetworks(interfaces = os.networkInterfaces()) {
  const networks = [];
  for (const entries of Object.values(interfaces ?? {})) {
    for (const entry of entries ?? []) {
      if (!entry || entry.internal) continue;
      const bytes = addressBytes(entry.address);
      if (!bytes) continue;
      const full = bytes.length * 8;
      const cut = typeof entry.cidr === "string" ? Number(entry.cidr.slice(entry.cidr.lastIndexOf("/") + 1)) : full;
      const bits = Number.isInteger(cut) && cut >= 0 && cut <= full ? cut : full;
      networks.push([bytes, bytes.length === 16 && inPrefix(bytes, GLOBAL_V6) ? Math.min(bits, OWN_SITE_BITS) : bits]);
    }
  }
  return networks;
}

export function onOwnNetwork(address, networks) {
  const bytes = addressBytes(address);
  return Boolean(bytes) && networks.some(([base, bits]) => base.length === bytes.length && inPrefix(bytes, [base, bits]));
}

export function egressUrl(origin, grantId) {
  const url = new URL(origin);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error("Mac internet sharing needs an HTTPS server address");
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${EGRESS_PATH}${encodeURIComponent(grantId)}`;
  url.search = ""; url.hash = "";
  return url.toString();
}

export function createMacEgress({
  cookie = async () => "",
  WebSocket: Socket = globalThis.WebSocket,
  dial = options => net.connect(options),
  lookup = host => dns.lookup(host, { all: true, order: "verbatim" }),
  clock = { setTimeout: (work, ms) => setTimeout(work, ms).unref(), clearTimeout: timer => clearTimeout(timer) },
  now = () => Date.now(),
  ports = WEB_PORTS,
  vetAddress = publicAddress,
  networks = () => ownNetworks(),
  onChange = () => {},
} = {}) {
  let run = null;
  const tell = () => { try { onChange(); } catch {} };

  const send = (link, frame) => { if (link.socket?.readyState === OPEN) link.socket.send(frame); };

  const forget = (link, stream) => {
    if (link.streams.get(stream.id) === stream) link.streams.delete(stream.id);
    stream.closed = true;
    if (stream.timer) clock.clearTimeout(stream.timer);
    stream.timer = null;
  };

  const shut = (link, stream, error) => {
    if (stream.closed) return;
    forget(link, stream);
    send(link, closeFrame(stream.id, error));
    stream.socket?.destroy();
  };

  const pump = (link, stream) => {
    while (stream.pending.length && stream.credit > 0) {
      const first = stream.pending[0];
      const piece = first.subarray(0, Math.min(stream.credit, MAX_PAYLOAD));
      send(link, encodeFrame(FRAME.DATA, stream.id, piece));
      stream.credit -= piece.length;
      if (piece.length === first.length) stream.pending.shift(); else stream.pending[0] = first.subarray(piece.length);
    }
    if (stream.pending.length) { stream.socket?.pause(); return; }
    if (stream.ended && !stream.endSent) { stream.endSent = true; send(link, encodeFrame(FRAME.END, stream.id)); }
    if (stream.socketClosed) { forget(link, stream); send(link, closeFrame(stream.id)); return; }
    if (!stream.ended) stream.socket?.resume();
  };

  const giveCredit = (link, stream) => {
    if (stream.closed || stream.flushed === 0) return;
    if (stream.flushed < CREDIT_BATCH && (stream.socket?.writableLength ?? 0) > 0) return;
    send(link, creditFrame(stream.id, stream.flushed));
    stream.inFlight -= stream.flushed;
    stream.flushed = 0;
  };

  const wire = (link, stream, socket) => {
    stream.socket = socket;
    socket.on("data", chunk => { stream.pending.push(chunk); pump(link, stream); });
    socket.on("end", () => { stream.ended = true; pump(link, stream); });
    socket.on("close", hadError => {
      if (stream.closed) return;
      if (hadError) { shut(link, stream, stream.error ?? "reset"); return; }
      stream.socketClosed = true;
      pump(link, stream);
    });
    socket.on("error", error => { stream.error = error?.code ?? "reset"; });
    send(link, encodeFrame(FRAME.OPENED, stream.id));
  };

  const connectTo = (link, stream, addresses, port) => {
    const [next, ...rest] = addresses;
    if (!next) { shut(link, stream, "unreachable"); return; }
    let socket;
    try { socket = dial({ host: next.address, port, family: next.family, allowHalfOpen: true }); }
    catch { connectTo(link, stream, rest, port); return; }
    stream.socket = socket;
    const failed = () => {
      if (stream.closed || stream.socket !== socket) return;
      if (stream.timer) clock.clearTimeout(stream.timer);
      stream.timer = null;
      socket.destroy();
      connectTo(link, stream, rest, port);
    };
    stream.timer = clock.setTimeout(failed, CONNECT_MS);
    socket.once("error", failed);
    socket.once("connect", () => {
      socket.off("error", failed);
      if (stream.timer) clock.clearTimeout(stream.timer);
      stream.timer = null;
      if (stream.closed) { socket.destroy(); return; }
      wire(link, stream, socket);
    });
  };

  const open = async (link, id, destination) => {
    const stream = {
      id, socket: null, credit: STREAM_WINDOW, inFlight: 0, flushed: 0, pending: [], timer: null,
      closed: false, ended: false, endSent: false, socketClosed: false, error: null,
    };
    link.streams.set(id, stream);
    if (!ports.includes(destination.port)) { shut(link, stream, REFUSED); return; }
    let answers;
    try { answers = await lookup(destination.host); } catch { answers = null; }
    if (stream.closed) return;
    if (!Array.isArray(answers) || answers.length === 0) { shut(link, stream, "unresolved"); return; }
    let own;
    try { own = networks(); } catch { own = null; }
    if (!Array.isArray(own)) { shut(link, stream, REFUSED); return; }
    const allowed = answers.filter(answer => answer && typeof answer.address === "string" && vetAddress(answer.address) && !onOwnNetwork(answer.address, own));
    if (allowed.length === 0) { shut(link, stream, REFUSED); return; }
    connectTo(link, stream, allowed, destination.port);
  };

  const broken = link => { try { link.socket?.close(PROTOCOL_ERROR, "Protocol error"); } catch {} drop(link); };

  const receive = (link, data) => {
    const bytes = asBytes(data);
    const frame = bytes && decodeFrame(bytes);
    if (!frame) { broken(link); return; }
    const stream = link.streams.get(frame.stream);
    switch (frame.type) {
      case FRAME.OPEN:
        if (stream) { broken(link); return; }
        if (link.streams.size >= MAX_STREAMS) { send(link, closeFrame(frame.stream, "busy")); return; }
        void open(link, frame.stream, readOpen(frame.payload));
        return;
      case FRAME.DATA: {
        if (!stream) return;
        if (!stream.socket || stream.socket.connecting || stream.inFlight + frame.payload.length > STREAM_WINDOW) { broken(link); return; }
        const length = frame.payload.length;
        stream.inFlight += length;
        stream.socket.write(frame.payload, error => {
          if (error || stream.closed) return;
          stream.flushed += length;
          giveCredit(link, stream);
        });
        return;
      }
      case FRAME.CREDIT: {
        if (!stream) return;
        stream.credit += readCredit(frame.payload);
        if (stream.credit > STREAM_WINDOW) { broken(link); return; }
        pump(link, stream);
        return;
      }
      case FRAME.END:
        if (stream?.socket && !stream.socket.connecting) stream.socket.end();
        return;
      case FRAME.CLOSE:
        if (!stream) return;
        forget(link, stream);
        stream.socket?.destroy();
        return;
      default:
        broken(link);
    }
  };

  const drop = link => {
    if (link.dropped) return;
    link.dropped = true;
    for (const stream of link.streams.values()) { forget(link, stream); stream.socket?.destroy(); }
    const was = link.opened;
    link.opened = false;
    if (run?.link === link) run.link = null;
    if (was) tell();
    if (run && run === link.run) later(run);
  };

  const later = current => {
    if (current !== run || current.timer || current.link || current.stopped || current.replaced) return;
    if (!current.live()) return;
    const wait = RETRY_STEPS_MS[Math.min(current.attempt, RETRY_STEPS_MS.length - 1)];
    current.attempt++;
    current.timer = clock.setTimeout(() => { current.timer = null; void connect(current); }, wait);
  };

  const connect = async current => {
    if (current !== run || current.stopped || current.link) return;
    if (!current.live()) return;
    let url;
    try { url = egressUrl(current.origin, current.grantId); } catch { return; }
    let jar = "";
    try { jar = String(await cookie(current.origin) ?? ""); } catch {}
    if (current !== run || current.stopped || current.link || !current.live()) return;
    const headers = { origin: current.origin, "x-laterdog-lending": "1", "x-laterdog-computer-secret": current.secret, ...(jar ? { cookie: jar } : {}) };
    const link = { run: current, socket: null, streams: new Map(), opened: false, openedAt: 0, dropped: false };
    current.link = link;
    let socket;
    try { socket = new Socket(url, { headers }); }
    catch { drop(link); return; }
    link.socket = socket;
    socket.binaryType = "arraybuffer";
    socket.addEventListener("open", () => {
      if (link.dropped) { try { socket.close(); } catch {} return; }
      link.opened = true;
      link.openedAt = now();
      current.attempt = 0;
      tell();
    });
    socket.addEventListener("message", event => { if (!link.dropped) receive(link, event.data); });
    socket.addEventListener("close", event => {
      if (event?.code === REPLACED && current === run && !link.dropped) current.replaced = true;
      drop(link);
    });
    socket.addEventListener("error", () => { try { socket.close(); } catch {} drop(link); });
  };

  const retire = (link, code, reason) => { try { link.socket?.close(code, reason); } catch {} drop(link); };

  const homeHolds = holder => {
    const current = run;
    if (!current || current.stopped || !HOLDERS.includes(holder)) return;
    if (holder === "this") { current.replaced = false; return; }
    const link = current.link;
    if (link && (!link.opened || now() - link.openedAt < SETTLE_MS)) return;
    if (holder === "other") {
      current.replaced = true;
      if (current.timer) { clock.clearTimeout(current.timer); current.timer = null; }
      if (link) retire(link, 1000, "Another Mac carries the traffic");
      return;
    }
    current.replaced = false;
    if (link) retire(link, 1000, "Reconnecting");
    else later(current);
  };

  const halt = current => {
    if (!current) return;
    current.stopped = true;
    if (current.timer) clock.clearTimeout(current.timer);
    current.timer = null;
    const link = current.link;
    if (link) { try { link.socket?.close(1000, "Stopped"); } catch {} drop(link); }
  };

  return {
    start({ origin, grantId, secret, live = () => true }) {
      const key = `${origin}\n${grantId}\n${secret}`;
      if (run && run.key === key && !run.stopped) {
        run.live = live;
        if (!run.link && !run.timer && !run.replaced) void connect(run);
        return;
      }
      halt(run);
      run = { key, origin, grantId, secret, live, attempt: 0, timer: null, link: null, stopped: false, replaced: false };
      void connect(run);
    },
    stop() {
      const current = run;
      run = null;
      halt(current);
    },
    homeHolds,
    connected: () => Boolean(run?.link?.opened),
    streams: () => run?.link?.streams.size ?? 0,
  };
}
