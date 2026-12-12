import type { WireMessage } from "../../shared/wire.ts";
import type { WorkFacts } from "./work-state.ts";

type Tool = NonNullable<WireMessage["tool"]>;
type Said = Pick<WireMessage, "role" | "kind" | "tool">;

export const STOPPED_NOTICE: Tool = { name: "notice: Stopped", ok: true };
const SAYS_STOPPED = /^(?:notice:\s*)?Stopped\b/;

export function stoppedNotice(facts: Pick<WorkFacts, "stopped">, sinceRequest: readonly Said[]): Tool | undefined {
  if (facts.stopped?.cause !== "you") return undefined;
  const alreadySaid = sinceRequest.some((message) => message.role === "bot" && message.kind === "activity" && SAYS_STOPPED.test(message.tool?.name ?? ""));
  return alreadySaid ? undefined : STOPPED_NOTICE;
}

export function sinceLastAsk<T extends Pick<WireMessage, "role">>(messages: readonly T[]): T[] {
  return messages.slice(messages.findLastIndex((message) => message.role === "user") + 1);
}
