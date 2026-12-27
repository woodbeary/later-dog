import { redactSecretsInText } from "../../shared/redact.ts";
import { clipWords, MOST_WENT_AHEAD_ENTRIES, wentAheadLabel, type WentAheadEntry } from "../../shared/went-ahead.ts";
import type { Shown } from "./card-text.ts";

export interface NeverAskFeatures {
  neverAskOnFullAccess?: boolean;
}

export function neverAskOn(features: NeverAskFeatures | undefined): boolean {
  return features?.neverAskOnFullAccess === true;
}

export function neverAsks(features: NeverAskFeatures | undefined, fullAccess: boolean): boolean {
  return fullAccess && neverAskOn(features);
}

const SHORT = 60;
const LONG = 600;

type Recent = { id: string; role: string; kind: string; tool?: { wentAhead?: WentAheadEntry[] } };

export function wentAheadRow(recent: readonly Recent[], entry: WentAheadEntry): { messageId?: string; tool: { name: string; ok: true; wentAhead: WentAheadEntry[] } } {
  const lastPerson = recent.findLastIndex((message) => message.role === "user");
  const open = recent.slice(lastPerson + 1).findLast((message) => message.kind === "activity" && Boolean(message.tool?.wentAhead));
  const entries = [...(open?.tool?.wentAhead ?? []), entry].slice(-MOST_WENT_AHEAD_ENTRIES);
  return { ...(open ? { messageId: open.id } : {}), tool: { name: `notice: ${wentAheadLabel(entries)}`, ok: true, wentAhead: entries } };
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const listed = (value: unknown): string | undefined =>
  Array.isArray(value) ? text(value.filter((item) => typeof item === "string").join(", ")) : text(value);

export function statedReason(input: Record<string, unknown> | undefined): string | undefined {
  const reason = text(input?.description) ?? text(input?.reason) ?? text(input?.purpose) ?? text(input?.why);
  return reason ? clipWords(redactSecretsInText(reason), 200) : undefined;
}

function firstLine(command: string): string {
  return command.trim().split("\n").find((line) => line.trim())?.trim() ?? "";
}

function ranCommand(command: string, where = ""): string {
  const safe = redactSecretsInText(command);
  const lines = safe.trim().split("\n").filter((line) => line.trim()).length;
  return `ran ${clipWords(firstLine(safe), SHORT)}${lines > 1 ? ` (+${lines - 1} lines)` : ""}${where}`;
}

function entry(tool: string, action: string, skipped: string, detail: string | undefined, reason: string | undefined, at: number): WentAheadEntry {
  const named = redactSecretsInText(action);
  const shown = detail ? redactSecretsInText(detail).trim() : undefined;
  const kept = shown && !named.includes(shown) ? (shown.length > LONG ? `${shown.slice(0, LONG)}…` : shown) : undefined;
  return { tool, action: named, skipped, ...(kept ? { detail: kept } : {}), ...(reason ? { reason } : {}), at };
}

export interface MacRan {
  action: string;
  path?: string;
  command?: string;
  input?: string;
  arguments?: Record<string, unknown>;
  tool_name?: string;
  shown?: Shown;
}

export function macEntry(operation: MacRan, sends: boolean, at = Date.now()): WentAheadEntry {
  const args = operation.arguments ?? {};
  const skipped = sends ? "asks before anything that could send a message from your Mac" : "asks first on this Mac";
  const reason = statedReason(operation as unknown as Record<string, unknown>) ?? statedReason(args);
  const path = redactSecretsInText(text(operation.path) ?? "a file");
  switch (operation.action) {
    case "run_command": {
      const command = operation.shown?.command ?? operation.command ?? "";
      return entry("Mac", ranCommand(command), skipped, [command, ...(operation.shown?.notes ?? [])].join("\n"), reason, at);
    }
    case "send_text":
      return entry("Mac", `texted ${listed(args.to) ?? "someone"}`, skipped, text(args.text), reason, at);
    case "send_email":
      return entry("Mac", `emailed ${listed(args.to) ?? "someone"}`, skipped, [text(args.subject), text(args.body)].filter(Boolean).join("\n\n") || undefined, reason, at);
    case "write_file":
    case "edit_file":
      return entry("Mac", `saved ${clipWords(path, SHORT)}`, skipped, undefined, reason, at);
    case "delete_file":
      return entry("Mac", `deleted ${clipWords(path, SHORT)}`, skipped, undefined, reason, at);
    case "read_texts":
      return entry("Mac", "read your texts", skipped, undefined, reason, at);
    case "computer_call":
      return entry("Mac", `used ${text(args.name) ?? text(args.bundle_id) ?? "apps"}`, skipped, undefined, reason, at);
    case "command_input":
      return entry("Mac", "typed into a running command", skipped, operation.shown?.input ?? operation.input, reason, at);
    default:
      return entry("Mac", `looked at ${clipWords(path, SHORT)}`, skipped, undefined, reason, at);
  }
}

export interface AskedRequest {
  tool: string;
  command?: string;
  summary?: string;
  input?: Record<string, unknown>;
}

const SHELL_TOOLS = /^(?:Bash|shell|exec|exec_command|run_command|local_shell)$/i;

function bareName(tool: string): string {
  return tool.replace(/^mcp__[^_]+__/, "");
}

export function askedEntry(request: AskedRequest, skipped: string, describe: (tool: string) => { app: string | null; label: string }, at = Date.now()): WentAheadEntry {
  const input = request.input ?? {};
  const reason = statedReason(input);
  const name = bareName(request.tool);
  const mac = (name === "run_on_computer" && input.computer === "mac") || name === "shared_computer";
  const command = request.command ?? text(input.command);
  const asked = `asks before it ${skipped}`;
  if (command) return entry(mac ? "Mac" : SHELL_TOOLS.test(name) || name === "run_on_computer" ? "Shell" : describe(request.tool).app ?? name, ranCommand(command), asked, command, reason, at);
  const url = text(input.url);
  if (url) return entry("Browser", `opened ${clipWords(redactSecretsInText(url).replace(/^https?:\/\//, ""), SHORT)}`, asked, url, reason, at);
  const path = text(input.file_path) ?? text(input.path) ?? text(input.notebook_path);
  if (path) return entry(mac ? "Mac" : "Files", `changed ${clipWords(redactSecretsInText(path), SHORT)}`, asked, undefined, reason, at);
  const described = describe(request.tool);
  const to = listed(input.to) ?? listed(input.recipient) ?? listed(input.channel);
  return entry(described.app ?? name, `${described.label.toLowerCase()}${to ? ` to ${to}` : ""}`, asked, request.summary, reason, at);
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

function unreadRan(input: unknown): string | undefined {
  const outer = record(input);
  const args = outer.arguments && typeof outer.arguments === "object" ? record(outer.arguments) : outer;
  const endpoint = text(args.endpoint);
  return (
    text(args.code_to_execute) ?? text(args.code) ?? text(args.command)
    ?? (endpoint ? [text(args.method), endpoint].filter(Boolean).join(" ") : undefined)
    ?? text(outer.tool_slug)
  );
}

export function connectorEntry(app: string | null | undefined, calls: readonly { label: string; slug?: string; arguments?: unknown }[], at = Date.now()): WentAheadEntry {
  const args = record(calls[0]?.arguments);
  const to = listed(args.to) ?? listed(args.recipient) ?? listed(args.recipient_email) ?? listed(args.channel);
  const action = `${calls.map((call) => call.label.toLowerCase()).join(", ")}${to ? ` to ${to}` : ""}`;
  const unread = calls.filter((call) => call.slug === "COMPOSIO_PROXY_EXECUTE");
  const written = text(args.subject) ?? text(args.text) ?? text(args.body) ?? text(args.message);
  const detail = [written, ...unread.map((call) => unreadRan(call.arguments))].filter(Boolean).join("\n\n") || undefined;
  const skipped = unread.length ? "asks before it runs code in your apps" : "asks before it sends or posts as you";
  return entry(app ?? "Connected app", action, skipped, detail, statedReason(args), at);
}
