import { join } from "node:path";

import type { WireMessage } from "../../shared/wire.ts";
import { monthLedger, readMonthRows } from "./month-ledger.ts";

export const WAKE_JOURNAL_DIR = "wake-journal";

export type WakeSource = "routine" | "helper-report" | "letter" | "job";
export type WakeVerdict = "woke" | "skipped" | "would-skip" | "would-ask";
export type WakeResult = "something" | "nothing" | "failed" | "not-started";

export interface Wake {
  source: WakeSource;
  botId: string;
  threadId: string;
  trigger?: string;
  routineId?: string;
  verdict?: WakeVerdict;
  rule?: string;
}

export interface WakeRow extends Wake {
  at: string;
  verdict: WakeVerdict;
  result?: WakeResult;
}

export interface WakeJournalDeps {
  dir: string;
  messages(threadId: string): readonly WireMessage[];
  now?: () => number;
}

const FOR_PERSON: ReadonlySet<WireMessage["kind"]> = new Set<WireMessage["kind"]>(["options", "secret", "connector"]);

export function saidToPerson(message: WireMessage): boolean {
  if (message.role !== "bot") return false;
  if (message.needsYou || message.secureForm) return true;
  if (FOR_PERSON.has(message.kind)) return true;
  return message.kind === "text" && Boolean(message.text?.trim());
}

export function wakeJournalDir(dataDir: string): string {
  return join(dataDir, WAKE_JOURNAL_DIR);
}

export function readWakeRows(dataDir: string): WakeRow[] {
  return readMonthRows<WakeRow>(wakeJournalDir(dataDir));
}

export function createWakeJournal(deps: WakeJournalDeps) {
  const now = deps.now ?? Date.now;
  const ledger = monthLedger<WakeRow>(deps.dir, now);
  const open = new Map<string, { row: WakeRow; after: string | undefined }>();

  const rowFor = (wake: Wake): WakeRow => ({
    at: new Date(now()).toISOString(),
    source: wake.source,
    botId: wake.botId,
    threadId: wake.threadId,
    ...(wake.trigger ? { trigger: wake.trigger } : {}),
    ...(wake.routineId ? { routineId: wake.routineId } : {}),
    verdict: wake.verdict ?? "woke",
    ...(wake.rule ? { rule: wake.rule } : {}),
  });

  const close = (threadId: string, result?: WakeResult) => {
    const entry = open.get(threadId);
    if (!entry) return;
    open.delete(threadId);
    ledger.append(result ? { ...entry.row, result } : entry.row);
  };

  return {
    woke(wake: Wake): void {
      close(wake.threadId);
      open.set(wake.threadId, { row: rowFor(wake), after: deps.messages(wake.threadId).at(-1)?.id });
    },
    skipped(wake: Wake): void {
      ledger.append(rowFor(wake));
    },
    settled(threadId: string, ok: boolean): void {
      const entry = open.get(threadId);
      if (!entry) return;
      if (!ok) return close(threadId, "failed");
      const messages = deps.messages(threadId);
      const from = entry.after === undefined ? 0 : messages.findIndex((message) => message.id === entry.after) + 1;
      if (entry.after !== undefined && from === 0) return close(threadId);
      close(threadId, messages.slice(from).some(saidToPerson) ? "something" : "nothing");
    },
    notStarted(threadId: string): void {
      close(threadId, "not-started");
    },
    waiting(threadId: string): boolean {
      return open.has(threadId);
    },
    rows: () => ledger.read(),
  };
}

export type WakeJournal = ReturnType<typeof createWakeJournal>;
