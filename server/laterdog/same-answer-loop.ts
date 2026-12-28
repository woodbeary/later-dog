import { basename } from "node:path";

import { callKey } from "../repeat-detector.ts";

export const SAME_ANSWER_NUDGE = 6;
export const SAME_ANSWER_LIMIT = 10;

export interface SameAnswerLoopFound {
  call: string;
  times: number;
  step: "nudge" | "stop";
}

interface CallRun {
  answer: string;
  times: number;
}

interface ThreadCalls {
  pending: Map<string, { key: string; call: string }>;
  seen: Set<string>;
  runs: Map<string, CallRun>;
  nudged: boolean;
  ended: boolean;
}

const PURE_WAIT = /^\s*sleep\s+\d+(\.\d+)?[smh]?\s*$/;

function fieldsOfArgs(args: string | undefined): { command?: unknown; file_path?: unknown; path?: unknown } {
  try {
    const parsed: unknown = JSON.parse(args ?? "");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function onlyWaits(args: string | undefined): boolean {
  const command = fieldsOfArgs(args).command;
  return PURE_WAIT.test(typeof command === "string" ? command : args ?? "");
}

function callName(tool: string, args: string | undefined, shown: string | undefined): string {
  const said = (shown ?? "").replace(/\s+/g, " ").trim();
  if (said && said !== tool) return said;
  const { file_path: filePath, path } = fieldsOfArgs(args);
  const file = typeof filePath === "string" ? filePath : typeof path === "string" ? path : undefined;
  return file ? `${tool} ${basename(file)}` : tool;
}

export class SameAnswerLoop {
  private readonly threads = new Map<string, ThreadCalls>();
  private readonly limit: number;
  private readonly nudge: number;
  private readonly maxCallsPerThread: number;

  constructor(opts: { limit?: number; nudge?: number; maxCallsPerThread?: number } = {}) {
    this.limit = opts.limit ?? SAME_ANSWER_LIMIT;
    this.nudge = opts.nudge ?? SAME_ANSWER_NUDGE;
    this.maxCallsPerThread = opts.maxCallsPerThread ?? 256;
    if (!Number.isInteger(this.limit) || this.limit < 2) throw new Error("limit must be an integer of at least 2");
  }

  started(threadId: string, call: { itemId?: string; tool: string; args?: string; shown?: string }): void {
    if (!call.itemId || onlyWaits(call.args)) return;
    const key = callKey(call.tool, call.args);
    if (!key) return;
    const thread = this.thread(threadId);
    if (thread.pending.size >= this.maxCallsPerThread) thread.pending.delete(thread.pending.keys().next().value!);
    thread.pending.set(call.itemId, { key, call: callName(call.tool, call.args, call.shown) });
  }

  completed(threadId: string, result: { itemId?: string; ok: boolean; answerDigest?: string }): SameAnswerLoopFound | undefined {
    const thread = this.threads.get(threadId);
    const started = result.itemId ? thread?.pending.get(result.itemId) : undefined;
    if (!thread || !started) return undefined;
    thread.pending.delete(result.itemId!);
    if (!result.answerDigest) {
      thread.runs.delete(started.key);
      return undefined;
    }
    const answer = `${result.ok ? "ok" : "failed"}:${result.answerDigest}`;
    this.noteNews(thread, `${started.key}\u0000${answer}`);
    const previous = thread.runs.get(started.key);
    const times = previous?.answer === answer ? previous.times + 1 : 1;
    thread.runs.set(started.key, { answer, times });
    if (thread.ended) return undefined;
    if (times >= this.limit) {
      thread.ended = true;
      return { call: started.call, times, step: "stop" };
    }
    if (times < this.nudge || thread.nudged) return undefined;
    thread.nudged = true;
    return { call: started.call, times, step: "nudge" };
  }

  settle(threadId: string): void {
    this.threads.delete(threadId);
  }

  private noteNews(thread: ThreadCalls, observation: string): void {
    if (thread.seen.has(observation)) return;
    if (thread.seen.size >= this.maxCallsPerThread) thread.seen.delete(thread.seen.keys().next().value!);
    thread.seen.add(observation);
    thread.runs.clear();
  }

  private thread(threadId: string): ThreadCalls {
    let thread = this.threads.get(threadId);
    if (!thread) this.threads.set(threadId, (thread = { pending: new Map(), seen: new Set(), runs: new Map(), nudged: false, ended: false }));
    return thread;
  }
}

function shortCall(found: SameAnswerLoopFound): string {
  return found.call.length > 80 ? `${found.call.slice(0, 80)}…` : found.call;
}

export function sameAnswerLine(name: string | undefined, found: SameAnswerLoopFound): string {
  return `${name?.trim() || "The dog"} stopped: it ran ${shortCall(found)} ${found.times} times and got the same answer every time, with nothing new in between. Reply when it should try again or do something else.`;
}

export function sameAnswerNote(found: SameAnswerLoopFound): string {
  return `[later.dog note, not typed by the person: you have run ${shortCall(found).replace(/[\]\n]/g, " ")} ${found.times} times and got the same answer every time. If you are waiting for something, wait much longer between checks. If only the person can change the answer, say what you need from them and end your turn. Otherwise try another way.]`;
}
