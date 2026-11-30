import { existsSync } from "node:fs";
import { MessageChannel, Worker, receiveMessageOnPort, type MessagePort } from "node:worker_threads";

export interface WindowChatAsk {
  id: number;
  chat: string;
  dog: string;
}

export type WindowChatReply =
  | { id: number; chat: string; rows: Array<{ id: string; json: string }>; leaf: string | null; pages: number; ms: number; error?: undefined }
  | { id: number; chat: string; error: string };

export interface WindowChat {
  rows: Array<{ id: string; json: string }>;
  leaf: string | null;
}

export interface WindowChatReaderOptions {
  origin: string;
  home: string;
  bootstrapSecret: string;
  dogOf(chat: string): string;
  waitMs?: number;
  pageTimeoutMs?: number;
  worker?: URL;
}

export interface WindowChatReaderState {
  fetched: number;
  failed: number;
  waited: number;
  waitedMs: { total: number; max: number };
  timedOut: number;
  fetchMs: { max: number; total: number };
  lastError: string | null;
}

interface Pending {
  id: number;
  chat: string;
  done: Promise<WindowChat>;
  settle(reply: WindowChatReply): void;
  reply: WindowChatReply | null;
}

const answered = (pending: Pending): boolean => pending.reply !== null;

function chatOf(pending: Pending): WindowChat | null {
  const reply = pending.reply;
  return reply && reply.error === undefined ? { rows: reply.rows, leaf: reply.leaf } : null;
}

export const WINDOW_READ_WAIT_MS = 15_000;
const PAGE_TIMEOUT_MS = 20_000;

function workerUrl(): URL {
  const source = new URL("./window-chat-reader.worker.ts", import.meta.url);
  return existsSync(source) ? source : new URL("./laterdog/window-chat-reader.worker.js", import.meta.url);
}

export class WindowChatReader {
  private readonly options: WindowChatReaderOptions;
  private worker: Worker | null = null;
  private port: MessagePort | null = null;
  private signal: Int32Array | null = null;
  private nextId = 1;
  private readonly byChat = new Map<string, Pending>();
  private readonly byId = new Map<number, Pending>();
  private closed = false;
  private readonly counts: WindowChatReaderState = { fetched: 0, failed: 0, waited: 0, waitedMs: { total: 0, max: 0 }, timedOut: 0, fetchMs: { max: 0, total: 0 }, lastError: null };

  constructor(options: WindowChatReaderOptions) {
    this.options = options;
  }

  state(): WindowChatReaderState {
    return { ...this.counts, waitedMs: { ...this.counts.waitedMs }, fetchMs: { ...this.counts.fetchMs } };
  }

  fetch(chat: string): Promise<WindowChat> {
    return this.ask(chat).done;
  }

  readNow(chat: string): WindowChat | null {
    if (this.closed) return null;
    const pending = this.ask(chat);
    if (pending.reply) return chatOf(pending);
    const signal = this.signal!;
    const started = Date.now();
    const limit = this.options.waitMs ?? WINDOW_READ_WAIT_MS;
    this.counts.waited += 1;
    try {
      for (;;) {
        const seen = Atomics.load(signal, 0);
        this.drain();
        if (answered(pending)) break;
        const left = limit - (Date.now() - started);
        if (left <= 0) {
          this.counts.timedOut += 1;
          return null;
        }
        Atomics.wait(signal, 0, seen, left);
      }
    } finally {
      const waited = Date.now() - started;
      this.counts.waitedMs.total += waited;
      this.counts.waitedMs.max = Math.max(this.counts.waitedMs.max, waited);
    }
    return chatOf(pending);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of [...this.byId.values()]) pending.settle({ id: pending.id, chat: pending.chat, error: "the chat reader stopped" });
    this.port?.close();
    void this.worker?.terminate();
    this.worker = null;
    this.port = null;
  }

  private ask(chat: string): Pending {
    const held = this.byChat.get(chat);
    if (held) return held;
    this.start();
    const id = this.nextId++;
    let resolve!: (chat: WindowChat) => void;
    let reject!: (error: Error) => void;
    const done = new Promise<WindowChat>((ok, fail) => { resolve = ok; reject = fail; });
    done.catch(() => {});
    const pending: Pending = {
      id,
      chat,
      done,
      reply: null,
      settle: (reply) => {
        if (pending.reply) return;
        pending.reply = reply;
        this.byId.delete(id);
        if (this.byChat.get(chat) === pending) this.byChat.delete(chat);
        if (reply.error === undefined) {
          this.counts.fetched += 1;
          this.counts.fetchMs.total += reply.ms;
          this.counts.fetchMs.max = Math.max(this.counts.fetchMs.max, reply.ms);
          resolve({ rows: reply.rows, leaf: reply.leaf });
        } else {
          this.counts.failed += 1;
          this.counts.lastError = reply.error;
          reject(new Error(reply.error));
        }
      },
    };
    this.byChat.set(chat, pending);
    this.byId.set(id, pending);
    if (this.closed || !this.port) pending.settle({ id, chat, error: "the chat reader stopped" });
    else this.port.postMessage({ id, chat, dog: this.options.dogOf(chat) } satisfies WindowChatAsk);
    return pending;
  }

  private drain(): void {
    if (!this.port) return;
    for (let got = receiveMessageOnPort(this.port); got; got = receiveMessageOnPort(this.port)) this.take(got.message as WindowChatReply);
  }

  private take(reply: WindowChatReply): void {
    this.byId.get(reply.id)?.settle(reply);
  }

  private start(): void {
    if (this.worker || this.closed) return;
    const channel = new MessageChannel();
    this.signal = new Int32Array(new SharedArrayBuffer(4));
    this.worker = new Worker(this.options.worker ?? workerUrl(), {
      workerData: { origin: this.options.origin, home: this.options.home, bootstrapSecret: this.options.bootstrapSecret, port: channel.port2, signal: this.signal, pageTimeoutMs: this.options.pageTimeoutMs ?? PAGE_TIMEOUT_MS },
      transferList: [channel.port2],
      execArgv: [],
    });
    this.port = channel.port1;
    this.port.on("message", (reply: WindowChatReply) => this.take(reply));
    this.port.unref();
    this.worker.unref();
    const lost = (why: string) => {
      this.counts.lastError = why;
      this.worker = null;
      this.port?.close();
      this.port = null;
      for (const pending of [...this.byId.values()]) pending.settle({ id: pending.id, chat: pending.chat, error: why });
    };
    this.worker.once("error", (error: Error) => lost(`the chat reader failed: ${error.message}`));
    this.worker.once("exit", (code) => { if (!this.closed) lost(`the chat reader exited with code ${code}`); });
  }
}
