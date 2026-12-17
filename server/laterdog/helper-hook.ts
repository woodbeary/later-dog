const COMPACTION_EVENTS: ReadonlySet<string> = new Set(["PreCompact", "PostCompact"]);

export const HELPER_COMPACTION = "helper-compaction";
export const UNANNOUNCED_COMPACTION = "unannounced-compaction";

export function fromHelper(payload: Record<string, unknown>): boolean {
  return typeof payload.agent_id === "string" && payload.agent_id.length > 0;
}

export function helperCompaction(event: string, payload: Record<string, unknown>): boolean {
  if (!fromHelper(payload)) return false;
  return COMPACTION_EVENTS.has(event) || (event === "SessionStart" && payload.source === "compact");
}
