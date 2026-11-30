import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { capabilitySecret, signCapabilitySync } from "./signed-capability-node.ts";
import type { KeptSessionFetch } from "./engine-remote.ts";

export const SESSION_TAIL_ROUTE = "/api/internal/coordinator/session";
export const SESSION_READ_GENERATION = "session-read";
export const SESSION_TAIL_MAX_BYTES = 64 * 1024 * 1024;
export const SESSION_TAIL_PART_BYTES = 768 * 1024;
const READ_PASS_MS = 15 * 60_000;
const WRITE_PASS_MS = 10 * 60_000;
const CALL_MS = 20_000;
const HEAD_MS = 2_500;
const KNOWN_KEPT = 2_000;

export interface SessionTailHead {
  size: number;
  hash: string;
}

export interface SessionTailOptions {
  origin: string;
  home: string;
  bootstrapSecret: string;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
}

export interface SessionTailCounts {
  kept: number;
  keptBytes: number;
  unchanged: number;
  failed: number;
  restarted: number;
}

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export class SessionTail {
  readonly counts: SessionTailCounts = { kept: 0, keptBytes: 0, unchanged: 0, failed: 0, restarted: 0 };
  readonly #options: SessionTailOptions;
  readonly #secret: Buffer;
  readonly #send: typeof fetch;
  readonly #now: () => number;
  readonly #known = new Map<string, SessionTailHead>();
  readonly #running = new Map<string, Promise<SessionTailHead | null>>();

  constructor(options: SessionTailOptions) {
    this.#options = options;
    this.#secret = capabilitySecret(options.bootstrapSecret);
    this.#send = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
  }

  #pass(dog: string, chat: string, generation: string, lifetimeMs: number): string {
    const issuedAt = this.#now();
    return signCapabilitySync(this.#secret, { home: this.#options.home, dog, chat, generation, kind: "turns", issuedAt, expiresAt: issuedAt + lifetimeMs });
  }

  #remember(key: string, head: SessionTailHead | null): void {
    this.#known.delete(key);
    if (!head) return;
    this.#known.set(key, head);
    if (this.#known.size > KNOWN_KEPT) this.#known.delete(this.#known.keys().next().value!);
  }

  async #post(dog: string, chat: string, body: Record<string, unknown>, timeoutMs = CALL_MS): Promise<{ status: number; body: Record<string, any> | null }> {
    const response = await this.#send(`${this.#options.origin}${SESSION_TAIL_ROUTE}`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.#pass(dog, chat, "session-tail", WRITE_PASS_MS)}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: response.status, body: await response.json().catch(() => null) as Record<string, any> | null };
  }

  async head(dog: string, chat: string, name: string): Promise<SessionTailHead | null> {
    const key = `${dog}\0${chat}\0${name}`;
    const known = this.#known.get(key);
    if (known) return known;
    try {
      const answer = await this.#post(dog, chat, { op: "head", name }, HEAD_MS);
      const head = answer.body?.head;
      const found = head && typeof head.size === "number" && typeof head.hash === "string" ? { size: head.size, hash: head.hash } : null;
      this.#remember(key, found);
      return found;
    } catch {
      return null;
    }
  }

  keep(dog: string, chat: string, name: string, path: string): Promise<SessionTailHead | null> {
    const key = `${dog}\0${chat}\0${name}`;
    const before = this.#running.get(key) ?? Promise.resolve(null);
    const next = before.catch(() => null).then(() => this.#keep(dog, chat, name, path, key));
    this.#running.set(key, next);
    void next.finally(() => { if (this.#running.get(key) === next) this.#running.delete(key); });
    return next;
  }

  async #keep(dog: string, chat: string, name: string, path: string, key: string): Promise<SessionTailHead | null> {
    try {
      const size = (await stat(path)).size;
      if (size === 0 || size > SESSION_TAIL_MAX_BYTES) return null;
      const bytes = await readFile(path);
      const held = await this.head(dog, chat, name);
      for (let attempt = 0; attempt < 2; attempt++) {
        const from = attempt === 0 && held && held.size <= bytes.byteLength && sha(bytes.subarray(0, held.size)) === held.hash ? held.size : 0;
        if (from === bytes.byteLength) {
          this.counts.unchanged += 1;
          return held;
        }
        if (attempt === 1) this.counts.restarted += 1;
        const head = await this.#append(dog, chat, name, bytes, from, from ? held!.hash : null);
        if (head) {
          this.#remember(key, head);
          this.counts.kept += 1;
          this.counts.keptBytes += bytes.byteLength - from;
          return head;
        }
        this.#remember(key, null);
      }
      this.counts.failed += 1;
      return null;
    } catch (error) {
      this.counts.failed += 1;
      this.#remember(key, null);
      this.#options.log?.(`[session-tail] ${chat.slice(0, 8)} not kept: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  async #append(dog: string, chat: string, name: string, bytes: Buffer, from: number, prefixHash: string | null): Promise<SessionTailHead | null> {
    const hasher = createHash("sha256").update(bytes.subarray(0, from));
    let prefix = prefixHash;
    let head: SessionTailHead | null = null;
    for (let at = from; at < bytes.byteLength; at += SESSION_TAIL_PART_BYTES) {
      const part = bytes.subarray(at, Math.min(bytes.byteLength, at + SESSION_TAIL_PART_BYTES));
      hasher.update(part);
      const hash = hasher.copy().digest("hex");
      const answer = await this.#post(dog, chat, { op: "append", name, from: at, data: part.toString("base64"), prefixHash: prefix, size: at + part.byteLength, hash });
      if (answer.status !== 200 || !answer.body?.ok) return null;
      prefix = hash;
      head = { size: at + part.byteLength, hash };
    }
    return head;
  }

  fetchFor(dog: string, chat: string, name: string, head: SessionTailHead): Omit<KeptSessionFetch, "root"> {
    const token = this.#pass(dog, chat, SESSION_READ_GENERATION, READ_PASS_MS);
    const base = `${this.#options.origin}${SESSION_TAIL_ROUTE}?name=${encodeURIComponent(name)}`;
    return { path: name, size: head.size, hash: head.hash, token, url: (from) => `${base}&from=${from}` };
  }
}

let current: SessionTail | null = null;
export function setSessionTail(tail: SessionTail | null): void { current = tail; }
export function sessionTail(): SessionTail | null { return current; }
