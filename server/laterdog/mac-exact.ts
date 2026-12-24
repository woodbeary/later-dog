import { createHash } from "node:crypto";
import type { SharedComputerOperation } from "../shared-computers.ts";
import { callDigest } from "./approval-digest.ts";
import { bothEnds, type Shown } from "./card-text.ts";
import { stableText } from "./repeated-tool-call.ts";

export const MAC_SCREEN_MOVED = "Not done: this Mac's screen was used or looked at again after the card was shown, so that Allow no longer covers it. Look at the screen, then send the action you need.";
export const MAC_ALLOWED_ONCE = "Not done: the person allowed this once and another identical call used it. Check what that one did before sending it again.";
export const UNANSWERED_MAC_INPUT_TEXT = "Not done this time. This same action was just sent to this Mac and no answer came back, so it may already have happened. Look at the screen, and if it still needs it, send it again.";
export const UNANSWERED_MAC_TYPED_TEXT = "Not sent this time. This same input was just sent to a command on this Mac and no answer came back, so it may have arrived. Check with command_output, and send it again only if it is still needed.";

export interface MacCall {
  action: string;
  command?: string;
  cwd?: string;
  input?: string;
  close_input?: boolean;
  command_id?: string;
  tool_name?: string;
  arguments?: Record<string, unknown>;
  computer_id?: string;
  wait_seconds?: number;
  shown?: Shown;
}

const VIEWS: ReadonlySet<string> = new Set(["get_window_state", "get_desktop_state", "get_accessibility_tree", "get_browser_state", "zoom"]);
const READS: ReadonlySet<string> = new Set([
  "list_apps", "list_windows", "get_screen_size", "get_cursor_position", "get_session_state", "get_agent_cursor_state",
]);
const SETTINGS: ReadonlySet<string> = new Set([
  "start_session", "end_session", "escalate_session", "move_cursor", "set_agent_cursor_enabled", "set_agent_cursor_motion", "set_agent_cursor_style",
]);
const NO_ANSWER = /may have completed|before retrying|transport closed|response exceeded limit/i;

export type ScreenUse = "view" | "read" | "setting" | "input";

export function screenUse(call: MacCall): ScreenUse | null {
  if (call.action !== "computer_call") return null;
  const tool = call.tool_name ?? "";
  if (VIEWS.has(tool) || tool === "browser_dialog" && call.arguments?.action === "inspect") return "view";
  if (READS.has(tool)) return "read";
  return SETTINGS.has(tool) ? "setting" : "input";
}

const typesIntoCommand = (call: MacCall): boolean => call.action === "command_input" && Boolean(call.input || call.shown?.input || call.close_input);

export const allowedOnceOnly = (call: MacCall): boolean => screenUse(call) === "input" || call.action === "command_input";

export const followsCommandAllow = (call: MacCall): boolean => call.action === "command_output" || call.action === "command_stop";

export function macCallDigest(tool: string, computerId: string, call: MacCall, screen?: string): string | undefined {
  const { computer_id: _named, wait_seconds: _wait, shown, command, ...args } = call;
  return callDigest(tool, { ...args, computer: computerId, command: shown?.command ?? command, notes: shown?.notes, screen });
}

export function carriedYes(exact: boolean, saidYes: boolean, askedMac: unknown): { personSaidYes: boolean; named: { computer_id?: string } } {
  if (!exact || !saidYes) return { personSaidYes: saidYes, named: {} };
  return typeof askedMac === "string" ? { personSaidYes: true, named: { computer_id: askedMac } } : { personSaidYes: false, named: {} };
}

export function macExactDetail(call: MacCall): string | null {
  if (call.action === "command_input") {
    const typed = call.shown?.input ?? call.input ?? "";
    return [`typing into a command it already started${call.close_input ? ", then ending its input" : ""}`, bothEnds(typed.trim())].filter(Boolean).join("\n");
  }
  if (call.action !== "computer_call") return null;
  const given = Object.entries(call.arguments ?? {})
    .filter(([name]) => !["pid", "window_id", "session"].includes(name))
    .map(([name, value]) => `${name} ${typeof value === "string" ? value : JSON.stringify(value)}`);
  const tool = (call.tool_name ?? "").replaceAll("_", " ");
  return bothEnds([tool, ...(given.length ? [given.join(", ")] : [])].join(": "));
}

export interface MacHold {
  key: string;
  refusal: string;
  untilSeen?: string;
}

export const macScreenName = (computerId: string) => `mac:${computerId}`;

export function macInputHold(computerId: string, call: MacCall): MacHold | null {
  if (typesIntoCommand(call)) {
    return {
      key: `\0mac-input\0${JSON.stringify([computerId, call.command_id ?? "", call.shown?.input ?? call.input ?? "", call.close_input === true])}`,
      refusal: UNANSWERED_MAC_TYPED_TEXT,
    };
  }
  if (screenUse(call) !== "input") return null;
  return {
    key: `\0mac-screen\0${JSON.stringify([computerId, call.tool_name ?? ""])}\0${stableText(call.arguments ?? {}) ?? ""}`,
    refusal: UNANSWERED_MAC_INPUT_TEXT,
    untilSeen: macScreenName(computerId),
  };
}

export function answerWasLost(result: unknown): boolean {
  const answer = result as { isError?: unknown; content?: { text?: unknown }[] } | null;
  if (answer?.isError !== true) return false;
  return NO_ANSWER.test(String(answer.content?.[0]?.text ?? ""));
}

export const answeredWithoutError = (result: unknown): boolean => (result as { isError?: unknown } | null)?.isError !== true;

export interface DogMacScreens {
  mark(computerId: string): string;
  using(computerId: string, operation: SharedComputerOperation): void;
  saw(computerId: string, operation: SharedComputerOperation, result: unknown): void;
}

export interface MacScreens {
  for(botId: string): DogMacScreens;
}

export function createMacScreens(): MacScreens {
  const inputs = new Map<string, number>();
  const views = new Map<string, string>();
  return {
    for: (botId) => ({
      mark: (computerId) => `${inputs.get(computerId) ?? 0}\n${views.get(`${computerId}\n${botId}`) ?? ""}`,
      using(computerId, operation) {
        if (screenUse(operation) === "input") inputs.set(computerId, (inputs.get(computerId) ?? 0) + 1);
      },
      saw(computerId, operation, result) {
        if (screenUse(operation) !== "view" || !answeredWithoutError(result)) return;
        views.set(`${computerId}\n${botId}`, createHash("sha256").update(JSON.stringify(result) ?? "").digest("hex"));
      },
    }),
  };
}
