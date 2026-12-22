import { createHash } from "node:crypto";
import { bothEnds } from "./card-text.ts";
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
  const { kind, command, permissions, fileChanges, cwd, environmentId, grantRoot, additionalPermissions, networkApprovalContext, reason } = params;
  if (kind === "writeStdin") return undefined;
  if (command === undefined && permissions === undefined && fileChanges === undefined) return undefined;
  return callDigest(tool, { command, permissions, fileChanges, cwd, environmentId, grantRoot, additionalPermissions, networkApprovalContext, reason });
}

export function fileChangeDigest(tool: string, changes: unknown, params: Record<string, unknown>): string | undefined {
  if (!Array.isArray(changes) || !changes.length) return undefined;
  return callDigest(tool, { changes, grantRoot: params.grantRoot, environmentId: params.environmentId });
}

export function reportedCallDigest(tool: string, call: { title?: unknown; kind?: unknown; rawInput?: unknown; content?: unknown; locations?: unknown }): string | undefined {
  const input = call.rawInput;
  if (typeof input !== "object" || input === null || !Object.keys(input).length) return undefined;
  const edits = Array.isArray(call.content) ? call.content.filter((part) => (part as { type?: unknown } | null)?.type === "diff") : [];
  return callDigest(tool, { title: call.title, kind: call.kind, input, edits, locations: call.locations });
}

const CALL_MARK = /\nlaterdog-call:([0-9a-f]{64})$/;

export function markedDetail(detail: string, digest: string | undefined): string {
  return digest ? `${detail}\nlaterdog-call:${digest}` : detail;
}

export function markedDigest(message: unknown): string | undefined {
  return typeof message === "string" ? CALL_MARK.exec(message)?.[1] : undefined;
}

export function cardDetail(detail: string): string {
  return bothEnds(detail, 400, 200, () => "\n…\n");
}
