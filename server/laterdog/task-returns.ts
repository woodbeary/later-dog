import { readFileSync } from "node:fs";
import { writeFileAtomic } from "../atomic.ts";
import { readText } from "./read-text.ts";

export const TASK_RETURN_WATCH_MS = 30_000;
export const TASK_RETURN_SETTLE_MS: readonly number[] = [500, 3_000, 10_000];
export const TASK_QUIET_MS = 6 * 60_000;
export const TASK_RETURN_DEADLINE_MS = 2 * 60 * 60 * 1000;
export const TASK_REPLY_MAX = 6_000;
export const KEPT_TASK_RETURNS = 200;

export type TaskReturnState = "running" | "done" | "failed" | "late" | "dropped";

export interface TaskReturn {
  botId: string;
  parentThreadId: string;
  threadId: string;
  title: string;
  startedAt: number;
  state: TaskReturnState;
  reply?: string;
  error?: string;
  endedAt?: number;
  quietSince?: number;
  returnedAt?: number;
}

export interface ChatMessage { role: string; kind?: string; text?: string; at?: number }

export interface TaskReturnDeps {
  file?: string;
  messages(threadId: string): readonly ChatMessage[];
  busy(botId: string, threadId: string): boolean;
  dogExists(botId: string): boolean;
  resume(botId: string, parentThreadId: string, text: string, line: string, settled: () => void): Promise<unknown>;
  note?(line: string): void;
  held?(startedAt: number): boolean;
  now?: () => number;
  every?: (run: () => void, ms: number) => { stop(): void };
  after?: (run: () => void, ms: number) => void;
}

const isRecord = (value: unknown): value is TaskReturn => {
  const row = value as Partial<TaskReturn> | null;
  return Boolean(row) && typeof row!.botId === "string" && typeof row!.parentThreadId === "string" && typeof row!.threadId === "string" &&
    typeof row!.title === "string" && typeof row!.startedAt === "number" && typeof row!.state === "string";
};

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const STATE_WORDS: Record<TaskReturnState, string> = { running: "still working", done: "done", failed: "failed", late: "still working after two hours", dropped: "stopped" };

export function taskReturnText(records: readonly TaskReturn[]): string {
  const budget = Math.max(400, Math.floor(TASK_REPLY_MAX / Math.max(1, records.length)));
  const tasks = records.map((record) => ({
    title: record.title, state: STATE_WORDS[record.state], task: record.threadId,
    reply: record.reply ? cut(record.reply, budget) : record.error ?? "no reply",
  }));
  const names = records.map((record) => `“${record.title}”`).join(", ");
  const head = records.length === 1 ? `Your task ${names} has come back.` : `${records.length} of your tasks have come back: ${names}.`;
  return `${head} Pass the result on to the person in your own words, and say plainly if a task failed or is still working. A reply cut short ends with … and its task conversation holds the rest.\n${readText("your tasks", JSON.stringify(tasks))}`;
}

export function taskReturnLine(records: readonly TaskReturn[]): string {
  const done = records.filter((record) => record.state === "done").length;
  return records.length === 1 ? `Task “${records[0]!.title}” came back, passing it on` : `${done} of ${records.length} tasks came back, passing them on`;
}

export function installTaskReturns(deps: TaskReturnDeps) {
  const now = deps.now ?? Date.now;
  const every = deps.every ?? ((run: () => void, ms: number) => { const timer = setInterval(run, ms); timer.unref?.(); return { stop: () => clearInterval(timer) }; });
  const after = deps.after ?? ((run: () => void, ms: number) => { setTimeout(run, ms).unref?.(); });
  let records: TaskReturn[] | null = null;

  const load = (): TaskReturn[] => {
    if (records) return records;
    try {
      const parsed = deps.file ? JSON.parse(readFileSync(deps.file, "utf8")) as unknown : [];
      records = Array.isArray(parsed) ? parsed.filter(isRecord) : [];
    } catch {
      records = [];
    }
    return records;
  };

  const save = () => {
    const all = load();
    const open = all.filter((record) => record.returnedAt === undefined);
    const closed = all.filter((record) => record.returnedAt !== undefined).sort((a, b) => b.startedAt - a.startedAt).slice(0, Math.max(0, KEPT_TASK_RETURNS - open.length));
    records = [...open, ...closed].sort((a, b) => a.startedAt - b.startedAt);
    if (deps.file) writeFileAtomic(deps.file, `${JSON.stringify(records)}\n`, { mode: 0o600 });
  };

  const running = () => load().filter((record) => record.state === "running");

  const end = (record: TaskReturn, state: TaskReturnState, fields: Partial<TaskReturn> = {}) => {
    Object.assign(record, fields, { state, endedAt: now() });
    delete record.quietSince;
    save();
  };

  const settle = (record: TaskReturn, quietCheck: boolean): boolean => {
    if (record.state !== "running" || deps.held?.(record.startedAt)) return false;
    if (!deps.dogExists(record.botId)) { end(record, "dropped", { returnedAt: now() }); return false; }
    if (deps.busy(record.botId, record.threadId)) {
      if (record.quietSince !== undefined) { delete record.quietSince; save(); }
      if (now() - record.startedAt >= TASK_RETURN_DEADLINE_MS) { end(record, "late"); return true; }
      return false;
    }
    const path = deps.messages(record.threadId);
    const reply = path.findLast((message) => message.role === "bot" && message.kind === "text" && Boolean(message.text) && (message.at ?? 0) >= record.startedAt)?.text;
    if (reply) { end(record, "done", { reply }); return true; }
    if (!quietCheck) return false;
    if (record.quietSince === undefined) { record.quietSince = now(); save(); return false; }
    const lastAt = path.at(-1)?.at ?? record.startedAt;
    if (Math.min(now() - record.quietSince, now() - lastAt) < TASK_QUIET_MS) return false;
    end(record, "failed", { error: "it stopped without a reply" });
    return true;
  };

  const passBack = () => {
    const due = load().filter((record) => record.returnedAt === undefined && record.state !== "running" && record.state !== "dropped" && !deps.held?.(record.startedAt));
    const byParent = new Map<string, TaskReturn[]>();
    for (const record of due) {
      const key = `${record.botId}\0${record.parentThreadId}`;
      byParent.set(key, [...(byParent.get(key) ?? []), record]);
    }
    for (const group of byParent.values()) {
      const { botId, parentThreadId } = group[0]!;
      if (!deps.dogExists(botId)) { for (const record of group) record.returnedAt = now(); save(); continue; }
      if (deps.busy(botId, parentThreadId)) continue;
      for (const record of group) record.returnedAt = now();
      save();
      const text = taskReturnText(group);
      deps.note?.(`[tasks] ${group.length} back into ${parentThreadId.slice(0, 8)} (${text.length} chars)`);
      void deps.resume(botId, parentThreadId, text, taskReturnLine(group), () => after(passBack, TASK_RETURN_SETTLE_MS[0]!)).catch((error: Error) => deps.note?.(`[tasks] passing back into ${parentThreadId.slice(0, 8)} failed: ${error.message}`));
    }
  };

  const watch = () => {
    for (const record of running()) settle(record, true);
    passBack();
  };

  const settled = (threadId: string) => {
    for (const delay of TASK_RETURN_SETTLE_MS) {
      after(() => {
        const record = running().find((entry) => entry.threadId === threadId);
        if (record && settle(record, false)) passBack();
      }, delay);
    }
  };

  const started = (task: { botId: string; parentThreadId: string; threadId: string; title: string }) => {
    load().push({ ...task, startedAt: now(), state: "running" });
    save();
  };

  const forget = (threadId: string) => {
    const all = load();
    const kept = all.filter((record) => !(record.threadId === threadId && record.state === "running"));
    if (kept.length === all.length) return;
    records = kept;
    save();
  };

  const stopFrom = (botId: string, parentThreadId: string): number => {
    const stopped = running().filter((record) => record.botId === botId && record.parentThreadId === parentThreadId);
    for (const record of stopped) end(record, "dropped", { returnedAt: now() });
    return stopped.length;
  };

  const timer = every(watch, TASK_RETURN_WATCH_MS);
  return { started, settled, forget, watch, stopFrom, list: () => load() as readonly TaskReturn[], stop: () => timer.stop() };
}
