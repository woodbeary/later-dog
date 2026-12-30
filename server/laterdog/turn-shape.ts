import { fromHelper } from "./helper-hook.ts";

export type TurnShapeStart = { replyFirst: boolean; handOff: boolean; questions?: boolean; dogWrote?: boolean; swarm?: boolean; resumesHelpers?: boolean };

export type PreToolDenial = { hookEventName: "PreToolUse"; permissionDecision: "deny"; permissionDecisionReason: string };

export type HoldReason = "question" | "reply-first" | "foreground-helper" | "hand-off";

export type TurnHold = { why: HoldReason; output: PreToolDenial };

export type PostToolNote = { hookEventName: "PostToolUse"; additionalContext: string };

export type PostToolStop = { why: "helper-working"; output: PostToolNote; stopReason: string };

export const REPLY_FIRST_HELD =
  "Not run yet: the person has not heard from you in this turn. Send them one short line now, the answer or what you are doing, then call this tool again.";

export const HAND_OFF_NOW =
  "Not run: this would be your third round of tool calls in a turn the person started. Hand the rest to a background helper now (the Agent tool with run_in_background true) with a complete brief, tell the person in one line that you started, and end your turn.";

export const HAND_OFF_NOW_AFTER_REPLY =
  "Not run: this would be your third round of tool calls in a turn the person started. Hand the rest to a background helper now (the Agent tool with run_in_background true) with a complete brief, then end your turn without another message: the person already knows what you are doing.";

export const HAND_OFF_NOW_SWARM =
  "Not run: this would be your third round of tool calls in a turn the person started. Hand the rest on now with complete instructions: to start_swarm when it splits into independent parts, otherwise to a background helper (the Agent tool with run_in_background true). Tell the person in one line that you started, and end your turn.";

export const HAND_OFF_NOW_SWARM_AFTER_REPLY =
  "Not run: this would be your third round of tool calls in a turn the person started. Hand the rest on now with complete instructions: to start_swarm when it splits into independent parts, otherwise to a background helper (the Agent tool with run_in_background true). Then end your turn without another message: the person already knows what you are doing.";

export const HELPER_IN_BACKGROUND =
  "Not run: start the helper with run_in_background true, so you stay free to answer the person, then tell them in one line that you started and end your turn.";

export const HELPER_IN_BACKGROUND_AFTER_REPLY =
  "Not run: start the helper with run_in_background true, so you stay free to answer the person, then end your turn without another message: they already know what you are doing.";

export const HELPER_WORKING_AFTER_REPLY =
  "Your helper is working on it in the background. End your turn now without another message: the person already knows what you are doing.";

export const HELPER_WORKING_STOP = "Your helper has the work; this turn ended so the person hears from you once.";

export const DECIDE_YOURSELF =
  "Not asked: decide this yourself, do it, and tell the person in one line what you chose. A question card is only for setting up a new dog.";

export const TURN_SHAPE_ROUNDS = 2;

const QUESTION_TOOLS = /(?:^|__)(?:AskUserQuestion|request_user_input)$/;

const STARTS_WORK = /^(?:mcp__agents__)?(?:start_swarm|start_tasks)$/;

export function startsWork(name: string): boolean {
  return STARTS_WORK.test(name);
}

const HELPER_TOOLS = new Set(["Agent", "Task"]);
const HELPER_FOLLOW_UPS = new Set(["SendMessage"]);

export function handsWorkToHelper(name: string, input: unknown): boolean {
  return (HELPER_TOOLS.has(name) && record(input).run_in_background === true) || HELPER_FOLLOW_UPS.has(name);
}
const OPENING_TOOLS = /(?:^|__)(?:react|send_message|attach_file)$/;
const REPLYING_TOOLS = /(?:^|__)attach_file$/;
const FREE_TOOLS = /(?:^|__)(?:react|send_message|attach_file|AskUserQuestion|TodoWrite|set_plan|coordinate_bots|start_tasks|start_swarm|stop_all|check_helpers|list_bots|memory_update|memory_log|request_[a-z_]+|propose_[a-z_]+)$/;

type Turn = TurnShapeStart & { replied: boolean; answerDue: boolean; rounds: number; resultSince: boolean; handedOff: boolean; held: number };

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function toolName(payload: Record<string, unknown>): string {
  return typeof payload.tool_name === "string" ? payload.tool_name : "";
}

function handOffRefusal(turn: Turn): string {
  if (turn.swarm) return turn.replied ? HAND_OFF_NOW_SWARM_AFTER_REPLY : HAND_OFF_NOW_SWARM;
  return turn.replied ? HAND_OFF_NOW_AFTER_REPLY : HAND_OFF_NOW;
}

function hold(turn: Turn, why: HoldReason, reason: string): TurnHold {
  turn.held += 1;
  return { why, output: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
}

export class TurnShape {
  readonly #turns = new Map<string, Turn>();

  begin(threadId: string, start: TurnShapeStart): void {
    if (!start.replyFirst && !start.handOff && start.questions !== false) {
      this.#turns.delete(threadId);
      return;
    }
    const handOff = start.handOff && !start.resumesHelpers;
    this.#turns.set(threadId, { ...start, handOff, replied: false, answerDue: false, rounds: 0, resultSince: false, handedOff: false, held: 0 });
  }

  end(threadId: string): void {
    this.#turns.delete(threadId);
  }

  replied(threadId: string): void {
    const turn = this.#turns.get(threadId);
    if (!turn) return;
    turn.replied = true;
    turn.answerDue = false;
  }

  personWrote(threadId: string): void {
    const turn = this.#turns.get(threadId);
    if (turn) turn.answerDue = true;
  }

  facts(threadId: string): { replied: boolean; rounds: number; handedOff: boolean; held: number } | null {
    const turn = this.#turns.get(threadId);
    return turn ? { replied: turn.replied, rounds: turn.rounds, handedOff: turn.handedOff, held: turn.held } : null;
  }

  awaitsReply(threadId: string, body: unknown): boolean {
    const turn = this.#turns.get(threadId);
    if (!turn || !turn.replyFirst || turn.replied) return false;
    const payload = record(record(body).payload ?? body);
    return !fromHelper(payload) && !OPENING_TOOLS.test(toolName(payload));
  }

  beforeTool(threadId: string, body: unknown): TurnHold | null {
    const turn = this.#turns.get(threadId);
    if (!turn) return null;
    const payload = record(record(body).payload ?? body);
    if (fromHelper(payload)) return null;
    const name = toolName(payload);
    const input = record(payload.tool_input);
    if (turn.questions === false && QUESTION_TOOLS.test(name)) return hold(turn, "question", DECIDE_YOURSELF);
    if (turn.replyFirst && !turn.replied && !OPENING_TOOLS.test(name)) return hold(turn, "reply-first", REPLY_FIRST_HELD);
    if (HELPER_TOOLS.has(name) && turn.handOff && !turn.handedOff && input.run_in_background !== true) {
      return hold(turn, "foreground-helper", turn.replied ? HELPER_IN_BACKGROUND_AFTER_REPLY : HELPER_IN_BACKGROUND);
    }
    if (HELPER_TOOLS.has(name) || HELPER_FOLLOW_UPS.has(name)) {
      turn.handedOff = true;
      return null;
    }
    if (FREE_TOOLS.test(name) || (name === "Bash" && input.run_in_background === true)) return null;
    if (!turn.handOff || turn.handedOff) return null;
    if (turn.rounds === 0 || turn.resultSince) {
      turn.rounds += 1;
      turn.resultSince = false;
    }
    if (turn.rounds <= TURN_SHAPE_ROUNDS) return null;
    return hold(turn, "hand-off", handOffRefusal(turn));
  }

  afterTool(threadId: string, body: unknown): PostToolStop | null {
    const turn = this.#turns.get(threadId);
    if (!turn) return null;
    const payload = record(record(body).payload ?? body);
    if (fromHelper(payload)) return null;
    turn.resultSince = true;
    const name = toolName(payload);
    if (REPLYING_TOOLS.test(name)) this.replied(threadId);
    if (startsWork(name)) turn.handedOff = true;
    const helperWorking = handsWorkToHelper(name, payload.tool_input) && record(payload.tool_response).success !== false;
    if (!helperWorking || !turn.replied || turn.answerDue || turn.dogWrote || turn.resumesHelpers) return null;
    return { why: "helper-working", output: { hookEventName: "PostToolUse", additionalContext: HELPER_WORKING_AFTER_REPLY }, stopReason: HELPER_WORKING_STOP };
  }
}
