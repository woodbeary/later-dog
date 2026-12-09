import type { EngineLeftRunning, RuntimeEvent } from "../../shared/runtime-events.ts";
import type { WireMessage } from "../../shared/wire.ts";
import { noteDiagnostic } from "./diagnostics-journal.ts";
import { linuxProc, type ProcReader } from "./process-group-state.ts";

export const LEFT_RUNNING_STEP = "Left programs running";
const NOTICE_CHARS = 240;
const NAMES_CHARS = 160;
const DEAD = new Set(["Z", "X", "x"]);

type Notice = Extract<RuntimeEvent, { type: "runtime.notice" }>;
type Row = Pick<WireMessage, "role" | "kind" | "tool" | "turnId">;

export interface StillRunning {
  count: number;
  names: string;
}

export function stillInGroup(group: number | undefined, reader: ProcReader = linuxProc, platform: NodeJS.Platform = process.platform): StillRunning | null {
  if (platform !== "linux" || !Number.isInteger(group) || group! <= 1) return null;
  let pids: string[];
  try { pids = reader.pids(); } catch { return null; }
  const names = new Set<string>();
  let count = 0;
  for (const pid of pids) {
    const text = reader.stat(pid);
    const open = text?.indexOf("(") ?? -1;
    const close = text?.lastIndexOf(")") ?? -1;
    if (!text || open < 1 || close < open) continue;
    const [state, , owner] = text.slice(close + 1).trim().split(/\s+/);
    if (Number(owner) !== group || !state || DEAD.has(state)) continue;
    count += 1;
    names.add(text.slice(open + 1, close));
  }
  return { count, names: [...names].join(", ").slice(0, NAMES_CHARS) };
}

export function noteEngineLeftRunning(left: EngineLeftRunning, who: { threadId: string; turnId?: string; botId?: string }, still: StillRunning | null = stillInGroup(left.group)): void {
  noteDiagnostic("engine.left-running", {
    threadId: who.threadId,
    ...(who.botId ? { botId: who.botId } : {}),
    note: "the engine stopped but could not confirm every program it started had closed",
    fields: {
      engine: left.engine.slice(0, 40),
      turnId: who.turnId ?? null,
      group: left.group ?? null,
      ...(still ? { stillRunning: still.count, names: still.names } : {}),
    },
  });
}

export function noticeRow(event: Notice, botId?: string): Row {
  if (!event.leftRunning) return { role: "bot", kind: "activity", tool: { name: `notice: ${event.message.slice(0, NOTICE_CHARS)}`, ok: true } };
  noteEngineLeftRunning(event.leftRunning, { threadId: event.threadId, turnId: event.turnId, botId });
  return {
    role: "bot", kind: "activity",
    ...(event.turnId ? { turnId: event.turnId } : {}),
    tool: { name: LEFT_RUNNING_STEP, ok: true, detail: event.message, leftRunning: { engine: event.leftRunning.engine } },
  };
}
