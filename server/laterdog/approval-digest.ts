import { createHash } from "node:crypto";
import { stableText } from "./repeated-tool-call.ts";

const ASIDE: Record<string, readonly string[]> = {
  Bash: ["description", "timeout"],
  mcp__agents__run_on_computer: ["wait_minutes"],
};

export function callDigest(tool: string, args: unknown): string | undefined {
  if (args === undefined || args === null) return undefined;
  let plain: unknown = JSON.parse(JSON.stringify(args));
  const aside = ASIDE[tool];
  if (aside && typeof plain === "object" && plain !== null && !Array.isArray(plain)) {
    plain = Object.fromEntries(Object.entries(plain).filter(([key]) => !aside.includes(key)));
  }
  const text = stableText({ tool, args: plain });
  return text === undefined ? undefined : createHash("sha256").update(text).digest("hex");
}

export function commandParamsDigest(tool: string, params: Record<string, unknown>): string | undefined {
  const { command, permissions, fileChanges, cwd, grantRoot, additionalPermissions, networkApprovalContext } = params;
  if (command === undefined && permissions === undefined && fileChanges === undefined) return undefined;
  return callDigest(tool, { command, permissions, fileChanges, cwd, grantRoot, additionalPermissions, networkApprovalContext });
}

export function reportedCallDigest(tool: string, call: { kind?: unknown; rawInput?: unknown; content?: unknown }): string | undefined {
  const input = call.rawInput;
  if (typeof input !== "object" || input === null || !Object.keys(input).length) return undefined;
  const { description: _aside, ...asked } = input as Record<string, unknown>;
  const edits = Array.isArray(call.content) ? call.content.filter((part) => (part as { type?: unknown } | null)?.type === "diff") : [];
  return callDigest(tool, { kind: call.kind, asked, edits });
}

export function cardDetail(detail: string): string {
  return detail.length <= 600 ? detail : `${detail.slice(0, 400)}\n…\n${detail.slice(-200)}`;
}
