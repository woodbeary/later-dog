import { Duplex } from "node:stream";
import type { RawData, WebSocket } from "ws";
import {
  asBytes, closeFrame, creditFrame, CREDIT_BATCH, decodeFrame, encodeFrame, FRAME, MAX_PAYLOAD, MAX_STREAM_ID, MAX_STREAMS, openFrame, readClose,
  readCredit, REFUSED, REPLACED, STREAM_WINDOW, validHost, validPort, type EgressHolder,
} from "../electron/mac-egress-frames.mjs";

export interface EgressMac { id: string; name: string }

const OPEN_MS = 15_000;
const PING_MS = 30_000;
const OPEN = 1;
const PROTOCOL_ERROR = 1002;
const NOT_ALLOWED = 1008;

const lostBeforeHeard = (): void => {};

interface Pending { resolve: (stream: Duplex | null) => void; timer: NodeJS.Timeout }

interface Link {
  ws: WebSocket;
  mac: EgressMac;
  allowed: () => boolean;
  streams: Map<number, TunnelStream>;
  pending: Map<number, Pending>;
  next: number;
  alive: boolean;
  ping: NodeJS.Timeout;
  gone: boolean;
}

class TunnelStream extends Duplex {
  private credit = STREAM_WINDOW;
  private received = 0;
  private credited = 0;
  private waiting: (() => void) | null = null;
  private peerClosed = false;
  private remoteEnded = false;
  private readonly link: Link;
  readonly id: number;
  private readonly forget: (stream: TunnelStream) => void;
  constructor(link: Link, id: number, forget: (stream: TunnelStream) => void) {
    super({ allowHalfOpen: true, readableHighWaterMark: MAX_PAYLOAD, writableHighWaterMark: MAX_PAYLOAD });
    this.link = link;
    this.id = id;
    this.forget = forget;
    this.on("error", lostBeforeHeard);
  }
  private send(frame: Buffer): void {
    if (this.link.ws.readyState === OPEN) this.link.ws.send(frame);
  }
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    this.sendFrom(chunk, 0, done);
  }
  private sendFrom(chunk: Buffer, offset: number, done: (error?: Error | null) => void): void {
    while (offset < chunk.length) {
      if (this.peerClosed || this.destroyed) { done(); return; }
      if (this.credit === 0) { this.waiting = () => this.sendFrom(chunk, offset, done); return; }
      const size = Math.min(this.credit, MAX_PAYLOAD, chunk.length - offset);
      this.send(encodeFrame(FRAME.DATA, this.id, chunk.subarray(offset, offset + size)));
      this.credit -= size;
      offset += size;
    }
    done();
  }
  override _final(done: (error?: Error | null) => void): void {
    if (!this.peerClosed) this.send(encodeFrame(FRAME.END, this.id));
    done();
  }
  override _read(): void {
    this.giveCredit(true);
  }
  private giveCredit(wanted = false): void {
    if (this.peerClosed) return;
    const owed = this.received - this.credited;
    const grant = wanted ? owed : owed - this.readableLength;
    if (grant <= 0 || (grant < CREDIT_BATCH && this.readableLength > 0)) return;
    this.credited += grant;
    this.send(creditFrame(this.id, grant));
  }
  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    this.waiting = null;
    if (!this.peerClosed) {
      this.peerClosed = true;
      this.send(closeFrame(this.id));
    }
    this.forget(this);
    done(error);
  }
  data(payload: Buffer): boolean {
    if (this.remoteEnded || this.received + payload.length - this.credited > STREAM_WINDOW) return false;
    this.received += payload.length;
    if (!this.destroyed) this.push(payload);
    this.giveCredit();
    return true;
  }
  more(bytes: number): boolean {
    this.credit += bytes;
    if (this.credit > STREAM_WINDOW) return false;
    const resume = this.waiting;
    this.waiting = null;
    resume?.();
    return true;
  }
  ended(): void {
    this.remoteEnded = true;
    if (!this.destroyed) this.push(null);
  }
  closedByMac(error?: string): void {
    this.peerClosed = true;
    this.forget(this);
    const resume = this.waiting;
    this.waiting = null;
    resume?.();
    if (error) { this.destroy(new Error(`The Mac closed this connection: ${error}`)); return; }
    this.remoteEnded = true;
    if (!this.destroyed) this.push(null);
  }
  lost(): void {
    this.peerClosed = true;
    this.waiting = null;
    this.destroy(new Error("The Mac's connection to later.dog went away"));
  }
}

function refusedStream(): Duplex {
  const stream = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
  stream.push(null);
  return stream;
}

export class MacEgress {
  private link: Link | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly timing: { openMs?: number; pingMs?: number };
  constructor(timing: { openMs?: number; pingMs?: number } = {}) {
    this.timing = timing;
  }

  accept(ws: WebSocket, mac: EgressMac, allowed: () => boolean = () => true): void {
    const previous = this.link;
    const link: Link = {
      ws, mac: { id: mac.id, name: mac.name }, allowed, streams: new Map(), pending: new Map(), next: 1, alive: true, gone: false,
      ping: setInterval(() => {
        if (!this.still(link)) return;
        if (!link.alive) { ws.terminate(); return; }
        link.alive = false;
        try { ws.ping(); } catch { ws.terminate(); }
      }, this.timing.pingMs ?? PING_MS),
    };
    link.ping.unref();
    this.link = link;
    if (previous) {
      this.drop(previous);
      try { previous.ws.close(REPLACED, "Another Mac took over"); } catch { previous.ws.terminate(); }
    }
    ws.on("pong", () => { link.alive = true; });
    ws.on("message", (data: RawData, binary: boolean) => {
      if (link.gone) return;
      const bytes = binary ? asBytes(data) : null;
      if (!bytes || !this.receive(link, bytes)) this.broken(link);
    });
    ws.on("close", () => this.dropAndTell(link));
    ws.on("error", () => { ws.terminate(); this.dropAndTell(link); });
    this.tell();
  }

  connected(): boolean {
    return this.link !== null && this.link.ws.readyState === OPEN;
  }

  current(): EgressMac | null {
    return this.connected() ? { ...this.link!.mac } : null;
  }

  holder(macId: string): EgressHolder {
    const held = this.current();
    return held === null ? "none" : held.id === macId ? "this" : "other";
  }

  recheck(): void {
    if (this.link) this.still(this.link);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  open(host: string, port: number): Promise<Duplex | null> {
    const link = this.link;
    if (!link || link.gone || link.ws.readyState !== OPEN || !this.still(link) || !validHost(host) || !validPort(port)) return Promise.resolve(null);
    if (link.streams.size + link.pending.size >= MAX_STREAMS) return Promise.resolve(null);
    const id = this.allocate(link);
    if (id === null) return Promise.resolve(null);
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        if (!link.pending.delete(id)) return;
        this.send(link, closeFrame(id));
        resolve(null);
      }, this.timing.openMs ?? OPEN_MS);
      timer.unref();
      link.pending.set(id, { resolve, timer });
      this.send(link, openFrame(id, host, port));
    });
  }

  close(): void {
    const link = this.link;
    if (!link) return;
    this.dropAndTell(link);
    try { link.ws.close(1001, "later.dog is stopping"); } catch { link.ws.terminate(); }
  }

  private allocate(link: Link): number | null {
    for (let tries = 0; tries <= MAX_STREAMS * 2; tries++) {
      const id = link.next;
      link.next = link.next >= MAX_STREAM_ID ? 1 : link.next + 1;
      if (!link.streams.has(id) && !link.pending.has(id)) return id;
    }
    return null;
  }

  private send(link: Link, frame: Buffer): void {
    if (link.ws.readyState === OPEN) link.ws.send(frame);
  }

  private receive(link: Link, bytes: Buffer): boolean {
    const frame = decodeFrame(bytes);
    if (!frame) return false;
    const stream = link.streams.get(frame.stream);
    switch (frame.type) {
      case FRAME.OPENED: {
        const waiting = link.pending.get(frame.stream);
        if (!waiting) { if (!stream) this.send(link, closeFrame(frame.stream)); return stream === undefined; }
        link.pending.delete(frame.stream);
        clearTimeout(waiting.timer);
        const opened = new TunnelStream(link, frame.stream, gone => { if (link.streams.get(gone.id) === gone) link.streams.delete(gone.id); });
        link.streams.set(frame.stream, opened);
        waiting.resolve(opened);
        return true;
      }
      case FRAME.CLOSE: {
        const reason = readClose(frame.payload)?.error;
        const waiting = link.pending.get(frame.stream);
        if (waiting) {
          link.pending.delete(frame.stream);
          clearTimeout(waiting.timer);
          waiting.resolve(reason === REFUSED ? refusedStream() : null);
          return true;
        }
        stream?.closedByMac(reason);
        return true;
      }
      case FRAME.DATA:
        if (link.pending.has(frame.stream)) return false;
        return stream ? stream.data(frame.payload) : true;
      case FRAME.CREDIT:
        if (link.pending.has(frame.stream)) return false;
        return stream ? stream.more(readCredit(frame.payload)!) : true;
      case FRAME.END:
        stream?.ended();
        return !link.pending.has(frame.stream);
      default:
        return false;
    }
  }

  private still(link: Link): boolean {
    let allowed = false;
    try { allowed = link.allowed(); } catch {}
    if (allowed) return true;
    try { link.ws.close(NOT_ALLOWED, "This Mac may no longer carry traffic"); } catch { link.ws.terminate(); }
    this.dropAndTell(link);
    return false;
  }

  private broken(link: Link): void {
    try { link.ws.close(PROTOCOL_ERROR, "Protocol error"); } catch { link.ws.terminate(); }
    this.dropAndTell(link);
  }

  private drop(link: Link): void {
    if (link.gone) return;
    link.gone = true;
    clearInterval(link.ping);
    for (const waiting of link.pending.values()) { clearTimeout(waiting.timer); waiting.resolve(null); }
    link.pending.clear();
    for (const stream of link.streams.values()) stream.lost();
    link.streams.clear();
  }

  private dropAndTell(link: Link): void {
    if (link.gone) return;
    this.drop(link);
    if (this.link === link) {
      this.link = null;
      this.tell();
    }
  }

  private tell(): void {
    for (const listener of this.listeners) {
      try { listener(); } catch {}
    }
  }
}
