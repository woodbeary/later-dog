import { basename } from "node:path";

import { callKey } from "../repeat-detector.ts";

export const SAME_ANSWER_NUDGE = 6;
export const SAME_ANSWER_LIMIT = 10;

export interface SameAnswerLoopFound {
  call: string;
  times: number;
}

interface StartedCall {
  key: string;
  call: string;
  counted: boolean;
}

interface ThreadCalls {
  pending: Map<string, StartedCall>;
  seen: Set<string>;
  runs: Map<string, { answer: string; times: number }>;
  owed?: SameAnswerLoopFound;
  told: boolean;
  ended: boolean;
}

interface CallStart {
  itemId?: string;
  tool: string;
  args?: string;
  inputDigest?: string;
  shown?: string;
}

const PURE_WAIT = /^\s*sleep\s+\d+(\.\d+)?[smh]?\s*$/;
const IN_A_SHELL = /^\s*(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+(["'])([\s\S]*)\1\s*$/;

function fieldsOfArgs(args: string | undefined): { command?: unknown; file_path?: unknown; path?: unknown; run_id?: unknown } {
  try {
    const parsed: unknown = JSON.parse(args ?? "");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function waitsOnARun(tool: string, args: string | undefined): boolean {
  const { command, run_id: runId } = fieldsOfArgs(args);
  return typeof command !== "string" && typeof runId === "string" && tool.includes("run_on_computer");
}

function onlySleeps(args: string | undefined): boolean {
  const { command } = fieldsOfArgs(args);
  const ran = typeof command === "string" ? command : args ?? "";
  return PURE_WAIT.test(IN_A_SHELL.exec(ran)?.[2] ?? ran);
}

function callName({ tool, args, shown }: CallStart): string {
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

  started(threadId: string, call: CallStart): SameAnswerLoopFound | undefined {
    const waiting = this.threads.get(threadId);
    const owed = waiting?.owed;
    if (waiting) waiting.owed = undefined;
    if (call.itemId && !onlySleeps(call.args)) this.track(this.thread(threadId), call.itemId, call);
    return owed;
  }

  completed(threadId: string, result: { itemId?: string; ok: boolean; answerDigest?: string }): SameAnswerLoopFound | undefined {
    const thread = this.threads.get(threadId);
    const started = result.itemId ? thread?.pending.get(result.itemId) : undefined;
    if (!thread || !started) return undefined;
    thread.pending.delete(result.itemId!);
    const answer = result.answerDigest ? `${result.ok ? "ok" : "failed"}:${result.answerDigest}` : "";
    this.noteNews(thread, `${started.key}\u0000${answer}`);
    if (!started.counted) return undefined;
    if (!answer) {
      thread.runs.delete(started.key);
      return undefined;
    }
    const previous = thread.runs.get(started.key);
    const times = previous?.answer === answer ? previous.times + 1 : 1;
    thread.runs.set(started.key, { answer, times });
    if (thread.ended) return undefined;
    const found = { call: started.call, times };
    if (times >= this.limit) {
      thread.ended = true;
      thread.owed = undefined;
      return found;
    }
    if (times >= this.nudge && !thread.told) {
      thread.told = true;
      thread.owed = found;
    }
    return undefined;
  }

  settle(threadId: string): void {
    this.threads.delete(threadId);
  }

  private track(thread: ThreadCalls, itemId: string, call: CallStart): void {
    const previewed = callKey(call.tool, call.args);
    const key = call.inputDigest ? `${call.tool}:${call.inputDigest}` : previewed ?? call.tool;
    if (thread.pending.size >= this.maxCallsPerThread) thread.pending.delete(thread.pending.keys().next().value!);
    const counted = previewed !== null && !waitsOnARun(call.tool, call.args);
    thread.pending.set(itemId, { key, call: callName(call), counted });
  }

  private noteNews(thread: ThreadCalls, observation: string): void {
    if (thread.seen.has(observation)) return;
    if (thread.seen.size >= this.maxCallsPerThread) thread.seen.delete(thread.seen.keys().next().value!);
    thread.seen.add(observation);
    thread.runs.clear();
    thread.owed = undefined;
    thread.told = false;
  }

  private thread(threadId: string): ThreadCalls {
    let thread = this.threads.get(threadId);
    if (!thread) this.threads.set(threadId, (thread = { pending: new Map(), seen: new Set(), runs: new Map(), told: false, ended: false }));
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
