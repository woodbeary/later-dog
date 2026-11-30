import { isDeepStrictEqual } from "node:util";
import type { ChatIndex, ChatIndexMode } from "./chat-index.ts";

export type IndexQuestion = "latest" | "person" | "cards" | "waiting" | "request" | "refs" | "said" | "tail" | "shown" | "sender" | "owner" | "whole" | "open";

export interface IndexReadsState {
  mode: ChatIndexMode;
  fed: number;
  known: number;
  answered: number;
  fromIndex: number;
  fellBack: number;
  fellBackBy: Partial<Record<IndexQuestion, { notFed: number; unanswered: number }>>;
  compared: number;
  same: number;
  differed: number;
  lastDifference: { question: IndexQuestion; at: number; detail: string } | null;
  feeding: { running: boolean; done: number; left: number; failures: number; lastError: string | null };
}

export interface IndexReadsOptions {
  index: ChatIndex;
  knownChats(): string[];
  startedSinceWatch?(threadId: string): boolean;
  now?: () => number;
  log?: (line: string) => void;
}

const TAIL_ROWS = 200;
const SOON_MS = 1_000;

const sameAnswer = (left: unknown, right: unknown) => isDeepStrictEqual(normal(left), normal(right));

function normal(value: unknown): unknown {
  if (value instanceof Map) return [...value.entries()].sort(([a], [b]) => String(a).localeCompare(String(b)));
  if (Array.isArray(value)) return value.map(normal).map((item) => JSON.stringify(item)).sort();
  return value;
}

export class IndexReads {
  private current: ChatIndexMode = "off";
  private readonly options: IndexReadsOptions;
  private readonly now: () => number;
  private readonly counts = { answered: 0, fromIndex: 0, fellBack: 0, compared: 0, same: 0, differed: 0 };
  private lastDifference: IndexReadsState["lastDifference"] = null;
  private readonly fellBackBy: IndexReadsState["fellBackBy"] = {};
  private fedCache: Set<string> | null = null;
  readonly feeding = { running: false, done: 0, left: 0, failures: 0, lastError: null as string | null };

  constructor(options: IndexReadsOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  get index(): ChatIndex {
    return this.options.index;
  }

  get mode(): ChatIndexMode {
    return this.current;
  }

  setMode(mode: ChatIndexMode): void {
    this.current = mode;
  }

  fedChanged(): void {
    this.fedCache = null;
  }

  private fed(): Set<string> {
    return this.fedCache ??= this.options.index.fedChats();
  }

  private covers(chats: readonly string[] | "all"): boolean {
    const fed = this.fed();
    const wanted = chats === "all" ? this.options.knownChats() : chats;
    return wanted.every((threadId) => fed.has(threadId) || this.adopt(threadId, fed));
  }

  private adopt(threadId: string, fed: Set<string>): boolean {
    let started = false;
    try {
      started = this.options.startedSinceWatch?.(threadId) ?? false;
    } catch {
      started = false;
    }
    if (!started) return false;
    this.options.index.markFed(threadId);
    fed.add(threadId);
    return true;
  }

  answer<T>(question: IndexQuestion, chats: readonly string[] | "all", local: () => T, fromIndex: (index: ChatIndex) => T | undefined): T {
    if (this.current === "off") return local();
    this.counts.answered += 1;
    const covered = this.covers(chats);
    if (this.current === "on") {
      if (covered) {
        try {
          const answer = fromIndex(this.options.index);
          if (answer !== undefined) {
            this.counts.fromIndex += 1;
            return answer;
          }
        } catch (error) {
          this.options.log?.(`[home-index] ${question} answered from the home's own copy: ${(error as Error).message}`);
        }
      }
      this.counts.fellBack += 1;
      const by = this.fellBackBy[question] ??= { notFed: 0, unanswered: 0 };
      if (covered) by.unanswered += 1;
      else by.notFed += 1;
      return local();
    }
    const mine = local();
    if (!covered) return mine;
    try {
      const theirs = fromIndex(this.options.index);
      if (theirs === undefined) return mine;
      this.counts.compared += 1;
      if (sameAnswer(mine, theirs)) this.counts.same += 1;
      else {
        this.counts.differed += 1;
        const detail = `${JSON.stringify(normal(mine)).slice(0, 300)} vs ${JSON.stringify(normal(theirs)).slice(0, 300)}`;
        this.lastDifference = { question, at: this.now(), detail };
        this.options.log?.(`[home-index] ${question} differs from the home's own copy: ${detail}`);
      }
    } catch (error) {
      this.options.log?.(`[home-index] ${question} could not be compared: ${(error as Error).message}`);
    }
    return mine;
  }

  state(): IndexReadsState {
    const fed = this.fed();
    const known = this.options.knownChats();
    return {
      mode: this.current,
      fed: known.filter((threadId) => fed.has(threadId)).length,
      known: known.length,
      ...this.counts,
      fellBackBy: structuredClone(this.fellBackBy),
      lastDifference: this.lastDifference,
      feeding: { ...this.feeding },
    };
  }
}

export interface ChatIndexFeederOptions {
  reads: IndexReads;
  objectPages(threadId: string, after: number): Promise<{ rows: Array<{ id: string; json: string; ord: number }>; more: boolean; leaf: string | null }>;
  pending(threadId: string): boolean;
  settle(): Promise<void>;
  knownChats(): string[];
  parallel?: number;
  log?: (line: string) => void;
}

export class ChatIndexFeeder {
  private readonly options: ChatIndexFeederOptions;
  private readonly touched = new Set<string>();
  private readonly feedingNow = new Set<string>();
  private running: Promise<void> | null = null;

  constructor(options: ChatIndexFeederOptions) {
    this.options = options;
  }

  touch(threadId: string): void {
    if (this.feedingNow.has(threadId)) this.touched.add(threadId);
  }

  forget(threadId: string): void {
    this.touched.delete(threadId);
    this.soonQueue.delete(threadId);
  }

  private readonly soonQueue = new Set<string>();
  private soonTimer: ReturnType<typeof setTimeout> | null = null;

  soon(threadId: string): void {
    if (this.feedingNow.has(threadId) || this.soonQueue.has(threadId) || this.options.reads.mode === "off") return;
    this.soonQueue.add(threadId);
    this.soonTimer ??= setTimeout(() => {
      this.soonTimer = null;
      const chats = [...this.soonQueue];
      this.soonQueue.clear();
      void (async () => {
        for (const threadId of chats) {
          if (this.options.reads.index.isFed(threadId)) continue;
          await this.feedChat(threadId).catch(() => false);
        }
      })();
    }, SOON_MS);
    this.soonTimer.unref?.();
  }

  run(): Promise<void> {
    return this.running ??= this.feedAll().finally(() => { this.running = null; });
  }

  async feedChat(threadId: string): Promise<boolean> {
    const index = this.options.reads.index;
    this.feedingNow.add(threadId);
    try {
      for (let round = 0; round < 3; round += 1) {
        if (this.options.pending(threadId)) await this.options.settle();
        if (this.options.pending(threadId)) return false;
        this.touched.delete(threadId);
        let after = 0;
        let tail: Array<{ id: string; json: string }> = [];
        let leaf: string | null = null;
        for (;;) {
          const page = await this.options.objectPages(threadId, after);
          if (page.rows.length) index.feed(threadId, page.rows);
          tail = [...tail, ...page.rows].slice(-TAIL_ROWS);
          leaf = page.leaf;
          if (!page.more || !page.rows.length) break;
          after = page.rows.at(-1)!.ord;
        }
        if (!this.touched.has(threadId)) {
          index.replaceTail(threadId, tail, leaf);
          index.markFed(threadId);
          this.options.reads.fedChanged();
          return true;
        }
      }
      return false;
    } finally {
      this.feedingNow.delete(threadId);
    }
  }

  private async feedAll(): Promise<void> {
    const state = this.options.reads.feeding;
    const fed = this.options.reads.index.fedChats();
    const chats = this.options.knownChats().filter((threadId) => !fed.has(threadId));
    if (!chats.length) return;
    state.running = true;
    state.left = chats.length;
    this.options.log?.(`[home-index] feeding ${chats.length} chat(s) from their chat objects`);
    let next = 0;
    const worker = async () => {
      while (next < chats.length && this.options.reads.mode !== "off") {
        const threadId = chats[next++]!;
        try {
          if (await this.feedChat(threadId)) state.done += 1;
        } catch (error) {
          state.failures += 1;
          state.lastError = (error as Error).message;
        }
        state.left -= 1;
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    await Promise.all(Array.from({ length: this.options.parallel ?? 4 }, worker));
    state.running = false;
    this.options.log?.(`[home-index] fed ${chats.length - state.left} of ${chats.length} chat(s), ${state.failures} failed so far`);
  }
}
