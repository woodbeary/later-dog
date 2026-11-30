import { ownerGuard, ownerGuardRequest, type OwnerGuardContext, type OwnerGuardRule } from "./owner-guard.ts";
import type { PreToolDenial } from "./turn-shape.ts";

export const ALWAYS_REFUSED: ReadonlySet<OwnerGuardRule> = new Set<OwnerGuardRule>(["force-push-default-branch", "delete-remote-repository"]);

export async function alwaysRefused(payload: Record<string, unknown>, context: OwnerGuardContext): Promise<PreToolDenial | null> {
  const tool = typeof payload.tool_name === "string" ? payload.tool_name : "";
  if (!tool) return null;
  const input = payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input as Record<string, unknown> : {};
  const command = typeof input.command === "string" ? input.command : undefined;
  const found = await ownerGuard(ownerGuardRequest(tool, command, undefined), context).catch(() => null);
  if (!found || found.ask || !ALWAYS_REFUSED.has(found.rule)) return null;
  return { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: found.message };
}
