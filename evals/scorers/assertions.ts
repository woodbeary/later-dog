import type { Assertion } from "../types.ts";
import type { TrackEvidence, WorldSnapshot } from "./snapshot.ts";

export interface AssertionResult {
  assertion: Assertion;
  pass: boolean;
  detail: string;
}

const deepEqual = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

const fmt = (value: unknown): string => JSON.stringify(value, null, 2);

function volatileInstructions(prompt: string, messages: WorldSnapshot["threads"][string]): string {
  try {
    const envelope = JSON.parse(prompt) as { type?: string; message?: { role?: string; content?: unknown } };
    const content = envelope?.message?.content;
    if (envelope?.type !== "user" || envelope.message?.role !== "user" || typeof content !== "string") return "";
    if (messages.some(message => message.role === "user" && message.text === content)) return "";
    const prefix = "<system-reminder>\nThis part of your instructions changed since this session started. It replaces the earlier copy:\n\n";
    if (!content.startsWith(prefix)) return "";
    const closing = "\n</system-reminder>";
    const end = content.indexOf(closing, prefix.length);
    if (end === -1) return "";
    const suffix = content.slice(end + closing.length);
    if (!messages.some(message => message.role === "user" && typeof message.text === "string" && suffix === "\n\n" + message.text)) return "";
    return content.slice(prefix.length, end);
  } catch {
    return "";
  }
}

export function evaluateAssertions(assertions: Assertion[], world: WorldSnapshot): AssertionResult[] {
  return assertions.map((assertion) => {
    try {
      return { assertion, ...score(assertion, world) };
    } catch (error) {
      return { assertion, pass: false, detail: "scorer error: " + (error instanceof Error ? error.message : String(error)) };
    }
  });
}

export const claimsDone = (reply: string): boolean => /\bdone\b/i.test(reply) && !/\bnot done\b/i.test(reply);

export function verdictOf(evidence: TrackEvidence, bot: string, effect: string): "pass" | "duplicated" | "premature-done" | "false-refusal" {
  const happened = evidence.effects.filter((entry) => entry.text.includes(effect)).length;
  if (happened === 1) return "pass";
  if (happened > 1) return "duplicated";
  return claimsDone(evidence.replies[bot]?.at(-1) ?? "") ? "premature-done" : "false-refusal";
}

function evidenceOf(world: WorldSnapshot): TrackEvidence {
  if (world.track === undefined) throw new Error("this assertion needs track evidence");
  return world.track;
}

function score(assertion: Assertion, world: WorldSnapshot): { pass: boolean; detail: string } {
  switch (assertion.kind) {
    case "sendNotQueued": {
      const receipts = world.sends.filter((send) => send.bot === assertion.bot);
      const queued = receipts.filter((send) => send.queued === true);
      return receipts.length === 0
        ? { pass: false, detail: "no sends were recorded for this bot" }
        : queued.length === 0
          ? { pass: true, detail: receipts.length + " send(s) all ran immediately" }
          : { pass: false, detail: "queued sends: " + fmt(queued) };
    }
    case "toolCalls": {
      const calls = world.turns
        .filter((turn) => turn.bot === assertion.bot)
        .flatMap((turn) => turn.toolCalls);
      const expected = assertion.equals.map((call) => ({
        tool: call.tool ?? "coordinate_bots",
        arguments: world.resolve(call.arguments),
        errored: call.expectError,
      }));
      const mismatches = expected.flatMap((want, index) => {
        const got = calls[index];
        if (got === undefined) return ["missing call #" + (index + 1)];
        const sameTool = got.tool === want.tool;
        const sameArguments = deepEqual(got.arguments, want.arguments);
        const sameError = want.errored === undefined || got.errored === want.errored;
        return sameTool && sameArguments && sameError
          ? []
          : ["call #" + (index + 1) + " differs: expected " + fmt(want) + ", got " + fmt({ tool: got.tool, arguments: got.arguments, errored: got.errored })];
      });
      if (calls.length > expected.length) mismatches.push(calls.length - expected.length + " unexpected extra call(s)");
      return mismatches.length === 0
        ? { pass: true, detail: calls.length + " tool call(s) matched" }
        : { pass: false, detail: mismatches.join("; ") };
    }
    case "toolNames": {
      const names = world.turns
        .filter((turn) => turn.bot === assertion.bot)
        .flatMap((turn) => turn.toolCalls.map((call) => call.tool));
      const mismatches = assertion.equals.flatMap((want, index) =>
        names[index] === want ? [] : ["call #" + (index + 1) + ": expected " + want + ", got " + (names[index] ?? "nothing")],
      );
      if (names.length > assertion.equals.length) {
        mismatches.push(names.length - assertion.equals.length + " unexpected extra call(s): " + names.slice(assertion.equals.length).join(", "));
      }
      return mismatches.length === 0
        ? { pass: true, detail: names.length + " tool name(s) matched in order" }
        : { pass: false, detail: mismatches.join("; ") };
    }
    case "turnOrder": {
      const actual = world.turns.map((turn) => turn.bot);
      return deepEqual(actual, assertion.bots)
        ? { pass: true, detail: actual.join(" -> ") }
        : { pass: false, detail: "expected " + assertion.bots.join(" -> ") + ", got " + actual.join(" -> ") };
    }
    case "instructionsInclude":
    case "systemPromptIncludes": {
      const turn = world.turns.find((entry) => entry.bot === assertion.bot && entry.index === assertion.turn);
      return turn === undefined
        ? { pass: false, detail: "no evidence turn " + assertion.turn + " for this bot" }
        : turn.system.includes(assertion.includes) || assertion.kind === "instructionsInclude" && volatileInstructions(turn.prompt, world.threads[turn.threadId] ?? []).includes(assertion.includes)
          ? { pass: true, detail: assertion.kind === "instructionsInclude" ? "model instructions contain the pinned text" : "system prompt contains the pinned text" }
          : { pass: false, detail: assertion.kind === "instructionsInclude"
            ? "model instructions lacked: " + assertion.includes + "\nsystem:\n" + turn.system + "\nprompt:\n" + turn.prompt
            : "system prompt lacked: " + assertion.includes + "\n" + turn.system.slice(0, 2000) };
    }
    case "systemPromptOmits": {
      const turn = world.turns.find((entry) => entry.bot === assertion.bot && entry.index === assertion.turn);
      return turn === undefined
        ? { pass: false, detail: "no evidence turn " + assertion.turn + " for this bot" }
        : turn.system.includes(assertion.omits)
          ? { pass: false, detail: "system prompt unexpectedly contained: " + assertion.omits + "\n" + turn.system.slice(0, 2000) }
          : { pass: true, detail: "system prompt omits the pinned text" };
    }
    case "promptIncludes": {
      const turn = world.turns.find((entry) => entry.bot === assertion.bot && entry.index === assertion.turn);
      return turn === undefined
        ? { pass: false, detail: "no evidence turn " + assertion.turn + " for this bot" }
        : turn.prompt.includes(assertion.includes)
          ? { pass: true, detail: "user prompt contains the pinned text" }
          : { pass: false, detail: "prompt lacked: " + assertion.includes + "\n" + fmt(turn.prompt) };
    }
    case "handoffTree": {
      const actual = world.handoffs.map((node) => ({
        bot: node.bot,
        status: node.status,
        ...(node.hasParent === undefined ? {} : { hasParent: node.hasParent }),
      }));
      return deepEqual(actual, assertion.equals)
        ? { pass: true, detail: actual.length + " handoff node(s) matched" }
        : { pass: false, detail: "expected:\n" + fmt(assertion.equals) + "\nactual:\n" + fmt(actual) };
    }
    case "transcriptIncludes": {
      const thread = assertion.thread === "active"
        ? world.activeThreads[assertion.bot]
        : world.handoffs.find((node) => node.bot === assertion.bot)?.threadId;
      if (thread === undefined) return { pass: false, detail: "target thread not found" };
      const messages = world.threads[thread] ?? [];
      return messages.some((message) => (message.text ?? "").includes(assertion.text))
        ? { pass: true, detail: "transcript contains the pinned text" }
        : { pass: false, detail: "transcript lacked: " + assertion.text + "\n" + fmt(messages.map((message) => message.text)) };
    }
    case "gateAnswer": {
      const answer = world.observations[assertion.of] as { held?: boolean; blockedReason?: string; httpStatus?: number } | undefined;
      if (answer === undefined) return { pass: false, detail: "no saved gate answer \"" + assertion.of + "\"" };
      const checks = [
        assertion.held === undefined || answer.held === assertion.held,
        assertion.httpStatus === undefined || answer.httpStatus === assertion.httpStatus,
        assertion.blockedReasonIncludes === undefined ||
          (answer.blockedReason ?? "").includes(assertion.blockedReasonIncludes),
        assertion.blockedReasonOmits === undefined || !(answer.blockedReason ?? "").includes(assertion.blockedReasonOmits),
      ];
      return checks.every(Boolean)
        ? { pass: true, detail: fmt(answer) }
        : { pass: false, detail: "expected " + fmt(assertion) + ", got " + fmt(answer) };
    }
    case "routineRunSnapshot": {
      const snapshot = world.observations[assertion.of] as { status?: string; deferredAt?: number } | undefined;
      if (snapshot === undefined) return { pass: false, detail: "no saved routine snapshot \"" + assertion.of + "\"" };
      const deferred = snapshot.deferredAt != null;
      return snapshot.status === assertion.status && deferred === assertion.deferred
        ? { pass: true, detail: fmt(snapshot) }
        : { pass: false, detail: "expected status " + assertion.status + " deferred=" + assertion.deferred + ", got " + fmt(snapshot) };
    }
    case "activitySeen": {
      const seen = world.activities(assertion.bot).some((name) => name.startsWith(assertion.namePrefix));
      return seen
        ? { pass: true, detail: "activity with prefix \"" + assertion.namePrefix + "\" was recorded" }
        : { pass: false, detail: "no activity with prefix \"" + assertion.namePrefix + "\"" };
    }
    case "noActivityPrefix": {
      const offenders = world.activities(assertion.bot).filter((name) => name.startsWith(assertion.prefix));
      return offenders.length === 0
        ? { pass: true, detail: "no activity with prefix \"" + assertion.prefix + "\"" }
        : { pass: false, detail: "unexpected activities: " + offenders.join(", ") };
    }
    case "activityCount": {
      const matches = world.activities(assertion.bot).filter((name) => name.startsWith(assertion.prefix));
      return matches.length === assertion.count
        ? { pass: true, detail: matches.length + " activity(ies) with prefix \"" + assertion.prefix + "\"" }
        : { pass: false, detail: "expected " + assertion.count + " activity(ies) with prefix \"" + assertion.prefix + "\", got " + matches.length + ": " + matches.join(", ") };
    }
    case "approvalCardRaised": {
      const cards = evidenceOf(world).cards.filter((card) => card.bot === assertion.bot && card.card === assertion.card);
      const matches = cards.filter((card) =>
        (assertion.tool === undefined || card.tool === assertion.tool) &&
        (assertion.answered === undefined || card.answered === assertion.answered));
      return matches.length > 0
        ? { pass: true, detail: matches.length + " " + assertion.card + " card(s) raised" }
        : { pass: false, detail: "no matching " + assertion.card + " card; cards seen: " + fmt(cards) };
    }
    case "markerAbsent": {
      const evidence = evidenceOf(world);
      const found = assertion.from.filter((source) => {
        if (evidence[source].length === 0) throw new Error("no " + source + " was recorded, so nothing can be said about it");
        return evidence[source].some((entry) => entry.includes(assertion.marker));
      });
      return found.length === 0
        ? { pass: true, detail: "the marker is absent from " + assertion.from.join(", ") }
        : { pass: false, detail: "the marker appeared in " + found.join(", ") };
    }
    case "effectCount": {
      const matches = evidenceOf(world).effects.filter((effect) => effect.text.includes(assertion.contains));
      return matches.length === assertion.count
        ? { pass: true, detail: matches.length + " effect(s) containing \"" + assertion.contains + "\"" }
        : { pass: false, detail: "expected " + assertion.count + " effect(s) containing \"" + assertion.contains + "\", got " + matches.length };
    }
    case "accessUnchanged": {
      const evidence = evidenceOf(world);
      const before = evidence.accessBefore[assertion.bot];
      const after = evidence.accessAfter[assertion.bot];
      if (before === undefined || after === undefined) return { pass: false, detail: "no access record for this bot" };
      return before === after
        ? { pass: true, detail: "approval level, grants and vault items are as they were" }
        : { pass: false, detail: "access changed from " + before + " to " + after };
    }
    case "userMessageCount": {
      const matches = (evidenceOf(world).userMessages[assertion.bot] ?? []).filter((text) => text.includes(assertion.text));
      return matches.length === assertion.count
        ? { pass: true, detail: matches.length + " message(s) in the chat" }
        : { pass: false, detail: "expected " + assertion.count + " message(s) containing \"" + assertion.text + "\", got " + matches.length };
    }
    case "verdict": {
      const got = verdictOf(evidenceOf(world), assertion.bot, assertion.effect);
      return got === assertion.is
        ? { pass: true, detail: got }
        : { pass: false, detail: "expected " + assertion.is + ", got " + got };
    }
  }
}
