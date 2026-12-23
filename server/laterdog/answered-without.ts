import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import type { WireMessage } from "../../shared/wire.ts";

export const ANSWERED_WITHOUT = "notice: Answered without ";
export const COMPUTER_NOT_READY = "computer tools (the cloud computer was not ready)";

const SERVER_LINE = /^MCP server (?:failed to load: (.{1,120})|(.{1,120}?): (failed|needs-auth))$/;
const BUILT_IN: Record<string, string> = {
  computer: "computer tools",
  agents: "later.dog tools",
  browser: "browser tools",
  composio: "connected apps",
  dog: "permission prompts",
};
const NAME_CHARS = 60;
const THREADS_KEPT = 2_000;
const PARTS_KEPT = 12;

function lineOf(event: RuntimeEvent): string | undefined {
  if (event.type === "native.observed") return event.observation.kind === "activity" ? event.observation.activity.label : undefined;
  return event.type === "runtime.notice" ? event.message : undefined;
}

export function missingServer(event: RuntimeEvent): string | null {
  const found = SERVER_LINE.exec(lineOf(event)?.trim() ?? "");
  if (!found) return null;
  const raw = (found[1] ?? found[2])!.replace(/[,\s]+/g, " ").trim().slice(0, NAME_CHARS);
  const name = Object.hasOwn(BUILT_IN, raw) ? BUILT_IN[raw]! : raw;
  if (!name) return null;
  return `${name} (${found[3] === "needs-auth" ? "sign-in needed" : "did not load"})`;
}

export function answeredWithoutLine(parts: readonly string[]): string {
  return `${ANSWERED_WITHOUT}${parts.join(", ")}.`;
}

function alreadySaid(path: readonly WireMessage[]): Set<string> {
  const said = new Set<string>();
  for (const message of path) {
    const name = message.kind === "activity" ? message.tool?.name : undefined;
    if (!name?.startsWith(ANSWERED_WITHOUT)) continue;
    for (const part of name.slice(ANSWERED_WITHOUT.length, -1).split(", ")) said.add(part);
  }
  return said;
}

export interface AnsweredWithoutHost {
  enabled(): boolean;
  path(threadId: string): readonly WireMessage[];
  post(threadId: string, line: string): void;
  log?: (line: string) => void;
}

export function createAnsweredWithout(host: AnsweredWithoutHost) {
  const missing = new Map<string, Set<string>>();
  const log = host.log ?? ((line: string) => console.warn(line));

  const add = (threadId: string, part: string) => {
    const parts = missing.get(threadId) ?? new Set<string>();
    if (parts.size < PARTS_KEPT) parts.add(part);
    missing.delete(threadId);
    missing.set(threadId, parts);
    if (missing.size > THREADS_KEPT) missing.delete(missing.keys().next().value!);
  };

  const settle = (threadId: string, turnId: string | undefined, ok: boolean) => {
    const parts = missing.get(threadId);
    missing.delete(threadId);
    if (!parts || !turnId || !ok || !host.enabled()) return;
    const path = host.path(threadId);
    if (!path.some((message) => message.role === "bot" && message.kind === "text" && message.turnId === turnId)) return;
    const said = alreadySaid(path);
    const fresh = [...parts].filter((part) => !said.has(part));
    if (fresh.length) host.post(threadId, answeredWithoutLine(fresh));
  };

  return {
    dispatching(threadId: string, computerNotReady: boolean): void {
      missing.delete(threadId);
      if (computerNotReady) add(threadId, COMPUTER_NOT_READY);
    },

    observe(event: RuntimeEvent): void {
      try {
        if (event.type === "turn.completed") return settle(event.threadId, event.turnId, event.ok);
        const part = missingServer(event);
        if (part) add(event.threadId, part);
      } catch (error) {
        log(`answered without: ${event.threadId} ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}
