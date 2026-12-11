export const EGRESS_HOST = "127.0.0.1";
export const EGRESS_PORT = 18080;
export const EGRESS_RUN_DIR = "/home/dog/.laterdog-engine/run";
export const EGRESS_SOCKET = `${EGRESS_RUN_DIR}/egress.sock`;
export const EGRESS_PROTOCOL = 1;

export const FRAME_HEADER_BYTES = 9;
export const MAX_DATA_BYTES = 32 * 1024;
export const MAX_FRAME_PAYLOAD = 64 * 1024;
export const STREAM_WINDOW = 32 * 1024;
export const MAX_ATTACH_STREAMS = 64;
export const ATTACH_CREDIT_LIMIT = 2 * 1024 * 1024;

export const Frame = {
  open: 1,
  route: 2,
  data: 3,
  credit: 4,
  end: 5,
  close: 6,
  ping: 7,
  pong: 8,
  state: 9,
  hello: 10,
} as const;

export const Route = { direct: 0, mac: 1, refused: 2 } as const;
export type RouteAnswer = keyof typeof Route;

export const AttachState = { direct: 0, ask: 1 } as const;

export interface EgressFrame {
  type: number;
  id: number;
  payload: Buffer;
}

const NOTHING = Buffer.alloc(0);

export function encodeFrame(type: number, id: number, payload: Buffer = NOTHING): Buffer {
  if (payload.length > MAX_FRAME_PAYLOAD) throw new RangeError("egress frame payload is too large");
  const header = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(id >>> 0, 1);
  header.writeUInt32BE(payload.length, 5);
  return payload.length ? Buffer.concat([header, payload]) : header;
}

export function creditFrame(id: number, bytes: number): Buffer {
  const payload = Buffer.allocUnsafe(4);
  payload.writeUInt32BE(bytes >>> 0, 0);
  return encodeFrame(Frame.credit, id, payload);
}

export function byteFrame(type: number, id: number, value: number): Buffer {
  return encodeFrame(type, id, Buffer.from([value]));
}

export function openFrame(id: number, host: string, port: number): Buffer {
  return encodeFrame(Frame.open, id, Buffer.from(JSON.stringify({ host, port })));
}

export function readOpen(payload: Buffer): { host: string; port: number } | null {
  try {
    const parsed = JSON.parse(payload.toString("utf8")) as { host?: unknown; port?: unknown };
    if (typeof parsed.host !== "string" || !parsed.host || parsed.host.length > 255) return null;
    if (typeof parsed.port !== "number" || !Number.isInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535) return null;
    return { host: parsed.host, port: parsed.port };
  } catch {
    return null;
  }
}

export function readCredit(payload: Buffer): number {
  return payload.length >= 4 ? payload.readUInt32BE(0) : 0;
}

export class FrameReader {
  #pending: Buffer = NOTHING;

  push(chunk: Buffer): EgressFrame[] {
    this.#pending = this.#pending.length ? Buffer.concat([this.#pending, chunk]) : chunk;
    const frames: EgressFrame[] = [];
    while (this.#pending.length >= FRAME_HEADER_BYTES) {
      const length = this.#pending.readUInt32BE(5);
      if (length > MAX_FRAME_PAYLOAD) throw new RangeError("egress frame payload is too large");
      if (this.#pending.length < FRAME_HEADER_BYTES + length) break;
      frames.push({
        type: this.#pending.readUInt8(0),
        id: this.#pending.readUInt32BE(1),
        payload: Buffer.from(this.#pending.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + length)),
      });
      this.#pending = this.#pending.subarray(FRAME_HEADER_BYTES + length);
    }
    if (!this.#pending.length) this.#pending = NOTHING;
    return frames;
  }
}

export type CreditRelease = Array<[id: number, bytes: number]>;

export class CreditCap {
  readonly limit: number;
  #outstanding = new Map<number, number>();
  #waiting: Array<{ id: number; bytes: number }> = [];
  #total = 0;

  constructor(limit = ATTACH_CREDIT_LIMIT) {
    this.limit = limit;
  }

  get total(): number {
    return this.#total;
  }

  grant(id: number, bytes: number): CreditRelease {
    if (bytes > 0) this.#waiting.push({ id, bytes });
    return this.#flush();
  }

  received(id: number, bytes: number): CreditRelease {
    const held = this.#outstanding.get(id) ?? 0;
    const used = Math.min(held, bytes);
    if (held - used > 0) this.#outstanding.set(id, held - used);
    else this.#outstanding.delete(id);
    this.#total -= used;
    return this.#flush();
  }

  closed(id: number): CreditRelease {
    this.#total -= this.#outstanding.get(id) ?? 0;
    this.#outstanding.delete(id);
    this.#waiting = this.#waiting.filter((entry) => entry.id !== id);
    return this.#flush();
  }

  #flush(): CreditRelease {
    const released: CreditRelease = [];
    while (this.#waiting.length && this.#total < this.limit) {
      const head = this.#waiting[0];
      const bytes = Math.min(head.bytes, this.limit - this.#total);
      head.bytes -= bytes;
      if (!head.bytes) this.#waiting.shift();
      this.#total += bytes;
      this.#outstanding.set(head.id, (this.#outstanding.get(head.id) ?? 0) + bytes);
      released.push([head.id, bytes]);
    }
    return released;
  }
}
