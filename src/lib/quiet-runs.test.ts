import { describe, expect, it } from "vitest";
import type { Message, OptionCardData } from "@/state/store";
import { groupTranscript } from "./activity-runs";
import { foldExchanges, quietTranscriptItemShown } from "./quiet-lines";
import { foldQuiet, rowIsQuiet, type QuietContext } from "./quiet-runs";
import { foldTalk, type TalkTranscriptItem } from "./talk-runs";
import { foldTeams } from "./team-block";
import { creditsNotice, crossEngineNotice, carryOnNotice, homeNotice, routedNotice, switchNotice } from "../../server/laterdog/account-battery";
import { approvalHeldNote, approvalHeldReason, HELD_NOTE } from "../../server/auto-approve";
import { answeredWithoutLine } from "../../server/laterdog/answered-without";
import { CARRIED_NOTE } from "../../server/laterdog/late-approval";
import { STARTING_FRESH_LINE } from "../../server/laterdog/compaction-continue";
import { cutRoutineLine } from "../../server/laterdog/cut-routine";
import { continueOffer, endWords } from "../../server/laterdog/handoff-budget";
import { CONTINUING_NOTICE } from "../../server/laterdog/handoff-continue";
import { jobLostLine, jobNotWokenLine, jobWakeLine } from "../../server/laterdog/job-wake";
import { autoContinuedLine } from "../../server/laterdog/long-work";
import { modelBackNotice, modelChangeNotice } from "../../server/laterdog/model-change";
import { backoffNotice } from "../../server/laterdog/rate-backoff";
import {
  carryingHelpersNotice, channelReplyCutLine, helpersStoppedLine, notOwnerLine, pickingUpNotice, restartedAgainLine,
  stoppedPickupLine, tooOldLine, wakeLeftLine,
} from "../../server/laterdog/restart-pickup";
import { safeModeNotice } from "../../server/laterdog/safe-mode";
import { carryRefusedNotice } from "../../server/laterdog/session-carry";
import { carryOnLine, stoppedLine, teammateCarryOnLine } from "../../server/laterdog/stall-watch";
import { STOPPED_NOTICE } from "../../server/laterdog/stopped-notice";
import { pickedConversationBackUp } from "../../shared/resume-pickup";

const DAY = new Date(2026, 4, 4, 9, 0).getTime();
const NEXT_DAY = new Date(2026, 4, 5, 9, 0).getTime();
let minutes = 0;

type Tool = NonNullable<Message["tool"]>;
type Exchange = NonNullable<Message["exchange"]>;

const row = (id: string, fields: Partial<Message>): Message => ({ id, role: "bot", kind: "activity", at: DAY + ++minutes * 60_000, ...fields });
const you = (id: string) => row(id, { role: "user", kind: "text", text: "Sort the recipe cards" });
const said = (id: string) => row(id, { kind: "text", text: "The recipe cards are sorted." });
const step = (id: string) => row(id, { tool: { name: "Bash", ok: true } });
const digest = (id: string) => row(id, { kind: "digest" });
const note = (id: string, words: string, tool: Partial<Tool> = {}) => row(id, { tool: { name: `notice: ${words}`, ok: true, ...tool } });
const back = (id: string) => note(id, "Sonnet is answering again.");
const fresh = (id: string) => row(id, { tool: { name: STARTING_FRESH_LINE, ok: true } });

const card = (id: string, extra: Partial<OptionCardData> = {}) => row(id, {
  kind: "options",
  card: { requestId: `request-${id}`, tool: "Bash", title: "Run a command", subtitle: "ls recipes", options: ["Allow", "Deny"], answered: "allow", dismissed: true, ...extra },
});
const proposal = (id: string, extra: Partial<OptionCardData>) => card(id, {
  tool: "update_profile",
  profileRequest: { version: 1 } as OptionCardData["profileRequest"],
  ...extra,
});
const routineCard = (id: string, extra: Partial<OptionCardData> = {}) => card(id, {
  tool: "manage_routine",
  routineRequest: { version: 1, operation: { action: "create", routine: { name: "Water the plants" } } } as unknown as OptionCardData["routineRequest"],
  ...extra,
});

const teammate = (name: string, direction: "to" | "from") => ({ groupId: `dm-${name}`, threadId: `dm-${name}-thread`, withBotId: name.toLowerCase(), withName: name, withColor: "blue" as const, direction });
const record = (id: string, name: string, status: Exchange["status"]): Exchange => ({
  id: `ask-${id}`, status, owner: { dog: "Pickle", person: false }, from: "Pickle", to: name, request: "Count the blue mugs",
  ...(status === "completed" ? { reply: "Seven." } : {}),
});
const answered = (id: string, name: string, status: Exchange["status"] = "completed") =>
  row(id, { tool: { name: `${name} replied`, ok: true }, comm: teammate(name, "from"), roomRequest: { id: `ask-${id}`, phase: "result" }, exchange: record(id, name, status) });

type Layout = Array<string | string[]>;

function fold(messages: Message[], context: Partial<QuietContext> = {}) {
  const renders = (item: Parameters<typeof quietTranscriptItemShown>[0]) => quietTranscriptItemShown(item, false);
  const grouped = groupTranscript(messages, { byAnchorId: new Map(), hiddenIds: new Set() });
  return foldQuiet(
    foldTalk(foldTeams(foldExchanges(grouped, { renders, hasGroup: () => true }), renders), renders),
    { unreadSince: null, used: new Set(), ...context },
  );
}

function layout(messages: Message[], context: Partial<QuietContext> = {}): Layout {
  const idOf = (item: TalkTranscriptItem) => item.kind === "message" ? item.message.id : item.messages[0]!.id;
  const drawn = (id: string) => !["tool", "sum"].includes(id);
  return fold(messages, context).flatMap((item): Layout => {
    if (item.kind === "quiet") return [item.members.map(idOf)];
    return drawn(idOf(item)) ? [idOf(item)] : [];
  });
}

interface Case { name: string; rows: Message[]; layout: Layout; unreadAfter?: string; used?: string[] }

const FOLDS: Case[] = [
  { name: "two plain notices become one line", rows: [you("ask"), back("a"), fresh("b"), said("answer")], layout: ["ask", ["a", "b"], "answer"] },
  { name: "one quiet row stays as it is", rows: [you("ask"), back("a"), said("answer")], layout: ["ask", "a", "answer"] },
  {
    name: "allowed commands and notices are one line",
    rows: [card("one"), card("two", { answerScope: "always" }), card("three", { answeredBy: { via: "call" } as OptionCardData["answeredBy"] }), back("a"), fresh("b"), said("answer")],
    layout: [["one", "two", "three", "a", "b"], "answer"],
  },
  {
    name: "a row carrying the server's turn bookkeeping folds",
    rows: [{ ...back("a"), turnId: "t1", requestMessageId: "ask", parentId: "ask" } as Message, { ...card("b"), turnId: "t1", requestMessageId: "ask", parentId: "a" } as Message, said("answer")],
    layout: [["a", "b"], "answer"],
  },
  { name: "rows that are not drawn do not break a run", rows: [back("a"), step("tool"), digest("sum"), fresh("b"), said("answer")], layout: [["a", "b"], "answer"] },
  {
    name: "a new day starts its own line",
    rows: [back("a"), fresh("b"), { ...back("c"), at: NEXT_DAY }, { ...fresh("d"), at: NEXT_DAY + 1 }, { ...said("answer"), at: NEXT_DAY + 2 }],
    layout: [["a", "b"], ["c", "d"], "answer"],
  },
  { name: "the unread line starts its own line", rows: [back("a"), fresh("b"), back("c"), fresh("d"), said("answer")], unreadAfter: "b", layout: [["a", "b"], ["c", "d"], "answer"] },
  { name: "the newest row of the chat is never folded", rows: [back("a"), fresh("b"), back("c")], layout: [["a", "b"], "c"] },
  { name: "the newest row is the newest one that is drawn", rows: [back("a"), fresh("b"), step("tool")], layout: ["a", "b"] },
  {
    name: "a row the person has used stays on its own",
    rows: [back("a"), fresh("b"), back("c"), fresh("d"), back("e"), said("answer")],
    used: ["c"],
    layout: [["a", "b"], "c", ["d", "e"], "answer"],
  },
];

const STAYS: Array<[string, Message]> = [
  ["an approval waiting for an answer", card("x", { answered: undefined, dismissed: undefined })],
  ["an answer still being sent", card("x", { answered: undefined, pendingAnswer: "allow" })],
  ["a denied command", card("x", { answered: "deny" })],
  ["an expired card", card("x", { expired: true })],
  ["an unavailable card", card("x", { answered: "unavailable" })],
  ["a card resolved somewhere else", card("x", { answered: "resolved" })],
  ["a card with a note that says more than why it asked", card("x", { held: CARRIED_NOTE })],
  ["a card whose note says an answer did not arrive", card("x", { held: HELD_NOTE["approval.held.undelivered"], heldCode: "approval.held.undelivered" })],
  ["a card with a note about a connected account", card("x", { held: HELD_NOTE["approval.held.outbound"], heldCode: "approval.held.outbound" })],
  ["a connected account that was used", card("x", { outboundRequest: { tool: "send", app: "Notes" } })],
  ["an applied profile change with its Undo", proposal("x", { autoApplied: true })],
  ["a profile change that was undone", proposal("x", { autoApplied: true, undone: true })],
  ["a confirmed profile change", proposal("x", {})],
  ["a cancelled proposal", proposal("x", { answered: "deny" })],
  ["a routine that was applied", routineCard("x", { autoApplied: true })],
  ["a routine that was allowed", routineCard("x")],
  ["an answered question", card("x", { answered: "answer", questionRequest: {} as OptionCardData["questionRequest"] })],
  ["a finished takeover", card("x", { takeoverRequest: { step: "Sign in", reason: "sign-in", helpRequestId: "h", status: "done" } })],
  ["a device approval", card("x", { deviceApproval: { status: "approved" } as OptionCardData["deviceApproval"] })],
  ["a choice card with no approval behind it", card("x", { requestId: undefined, tool: undefined })],
  ["a card with something nobody has decided about", card("x", { somethingNew: true } as Partial<OptionCardData>)],
  ["a connector card", row("x", { kind: "connector", connector: { slug: "notes", label: "Notes", description: "", status: "connected", resumeKey: "k", resumed: true } })],
  ["a secret request", row("x", { kind: "secret", secret: { target: "vault", label: "Key", description: "", placeholder: "", helpUrl: "", requestKey: "k", provided: true, resumed: true } as unknown as Message["secret"] })],
  ["a routine run", row("x", { kind: "routine.run" })],
  ["a goal run", row("x", { kind: "goal.run" })],
  ["a summary chip", row("x", { kind: "compaction", compaction: { summary: "Sorted recipes.", firstKeptId: "a", foldedThroughId: "a", tokensBefore: 10, by: "harness" } })],
  ["a failed turn", row("x", { tool: { name: "error: The reply did not finish.", ok: false } })],
  ["a notice about something that did not work", note("x", "Sonnet is answering again.", { ok: false })],
  ["a notice that has not finished", note("x", "Sonnet is answering again.", { ok: undefined })],
  ["a notice with a Continue button", note("x", "Sonnet is answering again.", { resume: { handoffId: "h" } })],
  ["a line that lists what ran without asking", note("x", "2 without asking", { wentAhead: [{ tool: "Bash", action: "ran ls", skipped: "", at: 1 }] })],
  ["an older line that says what ran without asking", note("x", "ran without asking: Bash")],
  ["an account move with its recharge bar", note("x", "Sonnet is answering again.", { carry: { from: "main", to: "spare" } })],
  ["a progress line", note("x", "Sonnet is answering again.", { statusLine: "live" })],
  ["a row the server may still rewrite", note("x", "Sonnet is answering again.", { pickup: "restart" })],
  ["a notice with something nobody has decided about", note("x", "Sonnet is answering again.", { somethingNew: true } as Partial<Tool>)],
  ["a row with something nobody has decided about", { ...back("x"), somethingNew: true } as Message],
  ["a row another dog wrote", { ...back("x"), from: { botId: "birch", name: "Birch", color: "blue" } }],
  ["a row with a reaction", { ...back("x"), reactions: [{ emoji: "👍", by: "user" }] }],
  ["a row that carries a link to a thread", row("x", { tool: { name: "Opened thread #3 on Birch", ok: true }, threadRef: { botId: "birch", threadId: "t3", title: "Mugs" } })],
  ["a note passed along by another dog", row("x", { tool: { name: "FYI", ok: true }, from: { botId: "birch", name: "Birch", color: "blue" }, fyi: { text: "The kettle is on." } })],
  ["a note from later.dog about the dog's computer", row("x", { tool: { name: "This dog's cloud computer went back a copy", ok: true }, fyi: { text: "It went back.", home: true } })],
  ["a finished teammate exchange, which opens the conversation", answered("x", "Cedar")],
  ["a teammate still working", answered("x", "Cedar", "running")],
  ["a teammate that needs the person", answered("x", "Cedar", "needs-you")],
  ["a message bubble", said("x")],
];

const around = (held: Message): Message[] => {
  const at = DAY + 1_000;
  return [
    { ...back("a"), at }, { ...fresh("b"), at: at + 1 },
    { ...held, at: at + 2 },
    { ...back("c"), at: at + 3 }, { ...fresh("d"), at: at + 4 }, { ...said("answer"), at: at + 5 },
  ];
};

describe("runs of quiet rows", () => {
  it.each(FOLDS)("$name", ({ rows, layout: expected, unreadAfter, used }) => {
    const unreadSince = unreadAfter ? rows.find((message) => message.id === unreadAfter)!.at : null;
    expect(layout(rows, { unreadSince, used: new Set(used) })).toEqual(expected);
  });

  it.each(STAYS)("never folds %s", (_name, held) => {
    expect(rowIsQuiet(held)).toBe(false);
    expect(layout(around(held))).toEqual([["a", "b"], "x", ["c", "d"], "answer"]);
  });

  it.each(["native-approval", "explicit-approval-block", "unattended"] as const)("folds an allowed command that still says why it asked (%s)", (source) => {
    const why = { source, permission: true };
    expect(rowIsQuiet(card("x", { held: approvalHeldReason(why), heldCode: approvalHeldNote(why) }))).toBe(true);
    expect(rowIsQuiet(card("x", { held: approvalHeldReason(why), heldCode: approvalHeldNote(why), answered: undefined }))).toBe(false);
  });

  it("keeps the same key while rows arrive", () => {
    const rows = [back("a"), fresh("b"), back("c"), fresh("d")];
    const keyAt = (count: number) => fold(rows.slice(0, count)).flatMap((item) => item.kind === "quiet" ? [item.id] : []);
    expect(keyAt(3)).toEqual(["quiet:a"]);
    expect(keyAt(4)).toEqual(["quiet:a"]);
  });
});

const job = (how: "finished" | "failed" | "lost") => ({ id: "aaaa0001", botId: "pickle", threadId: "main", command: "ls", startedAt: 1, end: { how, exitCode: 0, at: 2 } });
const account = (driverKind: string) => ({ driverKind }) as Parameters<typeof crossEngineNotice>[0];
const now = DAY;
const until = new Date(DAY + 3 * 3_600_000).toISOString();
const rest = { until, kind: "weekly" } as Parameters<typeof switchNotice>[0]["rest"];
const signIn = { until, kind: "setup" } as Parameters<typeof switchNotice>[0]["rest"];
const names = { to: "Spare", from: "Main", now, timeZone: "UTC" };
const quiet = (words: string) => rowIsQuiet(note("a", words.replace(/^(notice|recovery): /, "")));

describe("the wording the server writes today", () => {
  it.each([
    modelBackNotice("Opus 4.5"),
    pickedConversationBackUp("Pickle"),
    homeNotice({ name: "Main", now }),
    homeNotice({ name: "Main", now, left: { why: "off" } }),
    homeNotice({ name: "Main", now, left: { why: "signedOut" } }),
    routedNotice({ ...names, why: "room" }),
    routedNotice({ ...names }),
    STARTING_FRESH_LINE,
    "The chat outgrew the model's context, so later.dog summarized it and carried on with the same job.",
  ])("folds %s", (words) => {
    expect(quiet(words)).toBe(true);
  });

  it.each([
    switchNotice({ ...names }),
    switchNotice({ ...names, rest }),
    switchNotice({ ...names, rest: signIn }),
    routedNotice({ ...names, why: "low" }),
    routedNotice({ ...names, why: "off" }),
    routedNotice({ ...names, why: "signedOut" }),
    routedNotice({ ...names, rest }),
    routedNotice({ ...names, rest: signIn }),
    homeNotice({ name: "Main", now, left: { why: "limit", stay: "Spare", state: "resting", rest: rest! }, timeZone: "UTC" }),
    homeNotice({ name: "Main", now, left: { why: "limit", stay: "Spare", state: "credits" } }),
    homeNotice({ name: "Main", now, left: { why: "limit", stay: "Spare", state: "signedOut" } }),
    creditsNotice({ name: "Main", kind: "weekly", until, now, timeZone: "UTC" }),
    crossEngineNotice(account("claudeAgent"), account("codex"), "Continuing")!,
    carryOnNotice("Spare"),
    modelChangeNotice({ from: "Opus", to: "Sonnet", cause: "unavailable" }),
    modelChangeNotice({ from: "Opus", to: "Sonnet", cause: "safeguards" }),
    backoffNotice("rate_limited", 20_000),
    backoffNotice("overloaded", 180_000),
    autoContinuedLine("idle", 600_000),
    autoContinuedLine("capped", 600_000),
    CONTINUING_NOTICE,
    STOPPED_NOTICE.name,
    carryOnLine("Pickle"),
    teammateCarryOnLine("Birch", "Pickle"),
    stoppedLine("Pickle"),
    pickingUpNotice("Pickle"),
    pickingUpNotice("Pickle", "settings"),
    carryingHelpersNotice("Pickle"),
    stoppedPickupLine("Pickle"),
    channelReplyCutLine("Pickle"),
    notOwnerLine("Pickle"),
    tooOldLine("Pickle"),
    restartedAgainLine("Pickle"),
    wakeLeftLine("Pickle"),
    helpersStoppedLine("Pickle"),
    jobWakeLine("Pickle", [job("finished")]),
    jobWakeLine("Pickle", [job("failed")]),
    jobNotWokenLine("Pickle", [job("finished")]),
    jobLostLine("Pickle", [job("lost")]),
    continueOffer("idle", { idleMs: 600_000, hardCapMs: 3_600_000 }),
    endWords("ceiling", { idleMs: 600_000, hardCapMs: 3_600_000 }),
    cutRoutineLine({ routineName: "Water the plants" }),
    safeModeNotice(3),
    carryRefusedNotice("the home's disk is full"),
    answeredWithoutLine(["browser tools (did not load)"]),
    "The key was refused. Opus is answering again.",
    "Something new happened.",
  ])("keeps %s", (words) => {
    expect(quiet(words)).toBe(false);
  });
});
