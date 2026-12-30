import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { WireMessage } from "../../shared/wire.ts";
import { repeatedCallLine } from "../repeat-detector.ts";
import {
  PICKUP_MAX_AGE_MS,
  PLANNED_PICKUP_CEILING,
  PLANNED_PICKUP_TRIES,
  answeredSince,
  answersPerson,
  channelReplyCutLine,
  couldNotLine,
  createInflightTurns,
  fileInflightLedger,
  notOwnerLine,
  pickUpAfterRestart,
  pickingUpNotice,
  planPickup,
  restartPickupPrompt,
  restartedAgainLine,
  stoppedPickupLine,
  tooOldLine,
  type InflightTurn,
  type RestartPickupHost,
  carryingHelpersNotice,
  helpersStoppedLine,
  restartHelpersPrompt,
  channelHelpersStoppedLine,
  sayUnpickedHelpers,
  restartNotePrompt,
  turnCause,
  wakeLeftLine,
  type TurnCause,
} from "./restart-pickup.ts";
import { jobWakePrompt } from "./job-wake.ts";
import { tellsToResumeHelpers } from "./resume-helpers.ts";

const NOW = 10_000_000;
let nextId = 0;
const message = (fields: Partial<WireMessage> & Pick<WireMessage, "role" | "kind">): WireMessage =>
  ({ id: `m${++nextId}`, at: NOW - 60_000 + nextId, ...fields }) as WireMessage;
const ask = (text = "Fix the login bug and open a PR.") => message({ role: "user", kind: "text", text });
const step = (name = "Bash", ok?: boolean) => message({ role: "bot", kind: "activity", turnId: "turn-1", tool: { name, itemId: `item-${nextId}`, ...(ok === undefined ? {} : { ok }) } });
const say = (text: string, turnId = "turn-1") => message({ role: "bot", kind: "text", text, turnId, turnTerminal: true });
const midTurn = (text: string, turnId = "turn-1") => message({ role: "bot", kind: "text", text, turnId });

const plan = (path: WireMessage[], overrides: Partial<Parameters<typeof planPickup>[0]> = {}) =>
  planPickup({ path, name: "Scout", owner: true, queued: false, routine: () => false, now: NOW, ...overrides });

describe("what counts as a reply to the person", () => {
  it("counts words, failures, asks and handoffs, not steps or status lines", () => {
    expect(answersPerson(say("Fixed it."))).toBe(true);
    expect(answersPerson(say("  "))).toBe(false);
    expect(answersPerson(message({ role: "bot", kind: "text", text: "", attachments: [{ kind: "audio", path: "a.m4a", mime: "audio/mp4" }] }))).toBe(true);
    expect(answersPerson(step())).toBe(false);
    expect(answersPerson(step("Bash", false))).toBe(false);
    expect(answersPerson(message({ role: "bot", kind: "activity", tool: { name: "error: the engine stopped", ok: false } }))).toBe(true);
    expect(answersPerson(message({ role: "bot", kind: "activity", tool: { name: "notice: Still on it: running tests", ok: true, statusLine: "live" } }))).toBe(false);
    expect(answersPerson(message({ role: "bot", kind: "activity", tool: { name: "recovery: Picking up where it stopped, on Max.", ok: true } }))).toBe(false);
    expect(answersPerson(message({ role: "bot", kind: "activity", tool: { name: "Handing off", ok: true }, threadRef: { botId: "b", threadId: "t", title: "x" } }))).toBe(true);
    expect(answersPerson(message({ role: "bot", kind: "screen" }))).toBe(false);
    expect(answersPerson(message({ role: "bot", kind: "routine.run" }))).toBe(true);
  });

  it("counts an open card as an ask, but not one the restart expired or the person answered", () => {
    const card = { title: "Allow?", subtitle: "", options: ["Allow"], requestType: "permission" as const, requestId: "r1" };
    expect(answersPerson(message({ role: "bot", kind: "options", card }))).toBe(true);
    expect(answersPerson(message({ role: "bot", kind: "options", card: { ...card, expired: true } }))).toBe(false);
    expect(answersPerson(message({ role: "bot", kind: "options", card: { ...card, answered: "Allow" } }))).toBe(false);
  });

  it("does not count a usage limit row while the account battery carries the work on", () => {
    const limit = message({ role: "bot", kind: "activity", tool: { name: "error: usage limit reached", ok: false, quota: { resetsAt: "2026-10-15T20:00:00Z" } } });
    expect(answersPerson(limit, false)).toBe(true);
    expect(answersPerson(limit, true)).toBe(false);
  });
});

describe("whether the person got their answer before the restart", () => {
  it("counts a turn's final words, not what the dog said on the way", () => {
    expect(answeredSince([midTurn("I'm checking the logs."), step()])).toBe(false);
    expect(answeredSince([midTurn("Found it: the session cookie expires at once."), step()])).toBe(false);
    expect(answeredSince([midTurn("Mapped 14 RPC methods so far. Terminal access on the Mac works."), step()])).toBe(false);
    expect(answeredSince([step(), say("Fixed it and opened PR #12.")])).toBe(true);
    expect(answeredSince([step(), say("I'm checking the logs.")])).toBe(true);
  });

  it("falls back to reading the words when a reply carries no turn", () => {
    const loose = (text: string) => message({ role: "bot", kind: "text", text });
    expect(answeredSince([loose("Fixed it and opened PR #12.")])).toBe(true);
    expect(answeredSince([loose("I'm checking the logs now.")])).toBe(false);
  });

  it("picks up long work that posted findings before the restart", () => {
    expect(plan([ask("Continue system 2 in full."), midTurn("Found the RPC table in the bundle."), step(), midTurn("Read 3 of 9 modules."), step()])).toMatchObject({ kind: "resume" });
  });

  it("only counts words from the turn that was running last", () => {
    const later = message({ role: "bot", kind: "activity", turnId: "turn-2", tool: { name: "Bash", itemId: "item-y" } });
    expect(answeredSince([midTurn("Found it: the cookie expires."), later])).toBe(false);
  });

  it("does not count the last turn's final words once a newer turn on the same message was running", () => {
    const continuation = message({ role: "bot", kind: "activity", turnId: "turn-2", tool: { name: "Bash", itemId: "item-x" } });
    expect(answeredSince([say("I'm checking Cloudflare now."), continuation])).toBe(false);
    const status = message({ role: "bot", kind: "activity", turnId: "turn-2", tool: { name: "notice: Still on it", ok: true, statusLine: "live" } });
    expect(answeredSince([say("Done."), status])).toBe(true);
  });

  it("counts a failure or an open question wherever it is", () => {
    expect(answeredSince([midTurn("Looking."), message({ role: "bot", kind: "activity", tool: { name: "error: the engine stopped", ok: false } })])).toBe(true);
  });
});

describe("a failure line the dog worked past", () => {
  const stopped = () => message({ role: "bot", kind: "activity", tool: { name: "error: Rex stopped before finishing", ok: false } });

  it("is not the person's answer, so a restart picks the work up again", () => {
    expect(answeredSince([step(), stopped(), step()])).toBe(false);
    expect(plan([ask(), step(), stopped(), step()]).kind).toBe("resume");
  });

  it("is still the answer when nothing was done after it", () => {
    expect(answeredSince([step(), stopped()])).toBe(true);
    expect(plan([ask(), step(), stopped()])).toEqual({ kind: "none", why: "answered" });
  });
});

describe("planning what to do with a message left without a reply", () => {
  it("picks the person's message up again when the restart cut the turn off", () => {
    const source = ask();
    expect(plan([say("hi"), source, step(), step("Edit")])).toEqual({ kind: "resume", source });
  });

  it("picks the message up even when the dog said a line on the way", () => {
    const source = ask();
    expect(plan([source, midTurn("I'm checking the login flow."), step()])).toEqual({ kind: "resume", source });
  });

  it("picks the message up when later.dog warned on the way that a call kept repeating", () => {
    const source = ask();
    const warning = message({ role: "bot", kind: "activity", tool: { name: repeatedCallLine(5, "Read:/tmp/v4/edl5.py"), ok: false } });
    expect(answersPerson(warning)).toBe(false);
    expect(plan([source, midTurn("On it: cutting v4."), step("Read"), warning, step("Bash")])).toEqual({ kind: "resume", source });
  });

  it("picks up a message the turn never got to", () => {
    const source = ask();
    expect(plan([source])).toEqual({ kind: "resume", source });
  });

  it("picks up after a usage limit the battery was going to carry on from", () => {
    const source = ask();
    const limit = message({ role: "bot", kind: "activity", tool: { name: "error: usage limit reached", ok: false, quota: {} } });
    expect(plan([source, step(), limit], { carriesOnAfterLimit: true })).toEqual({ kind: "resume", source });
    expect(plan([source, step(), limit], { carriesOnAfterLimit: false })).toEqual({ kind: "none", why: "answered" });
  });

  it("leaves answered, stopped, queued and dog-to-dog messages alone", () => {
    expect(plan([ask(), say("Done, PR #12 is open.")])).toEqual({ kind: "none", why: "answered" });
    expect(plan([message({ role: "user", kind: "text", text: "stop", requestCancelled: true })])).toEqual({ kind: "none", why: "stopped" });
    expect(plan([ask()], { queued: true })).toEqual({ kind: "none", why: "queued" });
    expect(plan([ask()], { busy: true })).toEqual({ kind: "none", why: "busy" });
    expect(plan([message({ role: "user", kind: "text", text: "help?", peerAsk: { botId: "b2", name: "Max" } })])).toEqual({ kind: "none", why: "from-a-dog" });
    expect(plan([ask()], { routine: () => true })).toEqual({ kind: "none", why: "routine" });
    expect(plan([say("hello")])).toEqual({ kind: "none", why: "no-message" });
  });

  it("says in one line why not when a restart cut off the pickup too", () => {
    const source = ask();
    const notice = message({ role: "bot", kind: "activity", tool: { name: `recovery: ${pickingUpNotice("Scout")}`, ok: true, pickup: "restart" } });
    expect(plan([source, notice, step()])).toEqual({ kind: "explain", source, line: restartedAgainLine("Scout") });
  });

  it("keeps picking up work that moves on across planned restarts, stops one that does not, and tries a crash once", () => {
    const source = ask();
    const notice = () => message({ role: "bot", kind: "activity", tool: { name: `recovery: ${pickingUpNotice("Scout")}`, ok: true, pickup: "restart" } });
    const once = [source, notice(), step()];
    expect(plan(once, { planned: true })).toEqual({ kind: "resume", source });
    expect(plan(once, { planned: false })).toEqual({ kind: "explain", source, line: restartedAgainLine("Scout") });
    const busy = [source, ...Array.from({ length: PLANNED_PICKUP_TRIES + 1 }, () => [notice(), step()]).flat()];
    expect(PLANNED_PICKUP_TRIES).toBe(3);
    expect(plan(busy, { planned: true })).toEqual({ kind: "resume", source });
    const idle = [source, step(), notice(), notice()];
    expect(plan(idle, { planned: true })).toEqual({ kind: "resume", source });
    expect(plan([...idle, notice()], { planned: true })).toEqual({ kind: "explain", source, line: restartedAgainLine("Scout") });
    const endless = [source, ...Array.from({ length: PLANNED_PICKUP_CEILING }, () => [notice(), step()]).flat()];
    expect(plan(endless, { planned: true })).toEqual({ kind: "explain", source, line: restartedAgainLine("Scout") });
    expect(plan([source, step()], { planned: false })).toEqual({ kind: "resume", source });
  });

  it("says in one line why not when someone other than the owner sent it", () => {
    const source = ask();
    expect(plan([source], { owner: false })).toEqual({ kind: "explain", source, line: notOwnerLine("Scout") });
  });

  it("says in one line why not when later.dog was off for hours", () => {
    const source = ask();
    expect(plan([source, step()], { now: NOW + PICKUP_MAX_AGE_MS })).toEqual({ kind: "explain", source, line: tooOldLine("Scout") });
  });

  it("warns that part of the job may be done in every line that asks to send it again after giving up", async () => {
    const source = ask();
    const notice = message({ role: "bot", kind: "activity", tool: { name: "recovery: picked up", ok: true, pickup: "restart" } });
    const lines = [
      plan([source, step()], { now: NOW + PICKUP_MAX_AGE_MS }),
      plan([source, step(), notice]),
      plan([source], { owner: false }),
    ].map((outcome) => outcome.kind === "explain" ? outcome.line : outcome.kind);
    const paths = { t1: [ask()] };
    const { host } = pickupHost(paths, { start: async () => { throw new Error("Claude is signed out"); } });
    const [failed] = await pickUpAfterRestart(host, [turn("t1")]);
    for (const line of [...lines, failed?.kind === "explained" ? failed.line : "", channelReplyCutLine("Scout")]) expect(line).toMatch(/may already be done/);
  });

  it("writes plain one-line reasons", () => {
    for (const line of [restartedAgainLine("Scout"), notOwnerLine("Scout"), tooOldLine("Scout"), couldNotLine("Scout", "the engine is signed out.")]) {
      expect(line).not.toMatch(/\n/);
      expect(line).toMatch(/Scout/);
      expect(line).toMatch(/Send (it|your message) again/);
    }
    expect(couldNotLine("Scout", "the engine is signed out.")).toBe("later.dog restarted before Scout replied and could not pick it up again: the engine is signed out. Some of it may already be done, so check first. Send it again to retry.");
  });

  it("gives the dog the person's words and tells it to check before repeating anything", () => {
    const prompt = restartPickupPrompt("Fix the login bug.");
    expect(prompt).toMatch(/^\[later\.dog restarted/);
    expect(prompt).toMatch(/Check the current state before you repeat anything/);
    expect(prompt.endsWith("\n\nFix the login bug.")).toBe(true);
  });
});

describe("remembering which turns are running", () => {
  let dir: string | undefined;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

  it("records running turns, forgets finished ones and keeps them through a crash", () => {
    dir = mkdtempSync(join(tmpdir(), "laterdog-inflight-"));
    const file = join(dir, "turns-running.json");
    let clock = 5;
    const turns = createInflightTurns(fileInflightLedger(file), { now: () => clock });
    turns.sync("bot-1", [{ threadId: "t1", busy: true, activity: "working" }, { threadId: "t2", activity: "idle" }]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([{ threadId: "t1", botId: "bot-1", since: 5 }]);
    clock = 9;
    turns.sync("bot-1", [{ threadId: "t1", busy: true, activity: "working" }, { threadId: "t2", activity: "parked.computer" }]);
    expect(turns.running()).toEqual([{ threadId: "t1", botId: "bot-1", since: 5 }, { threadId: "t2", botId: "bot-1", since: 9 }]);
    turns.sync("bot-1", [{ threadId: "t1", activity: "idle" }, { threadId: "t2", activity: "parked.computer" }]);
    expect(turns.running().map((turn) => turn.threadId)).toEqual(["t2"]);
    turns.sync("bot-2", [{ threadId: "t3", busy: true, activity: "waiting-on-you" }]);
    turns.forget("bot-1");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([{ threadId: "t3", botId: "bot-2", since: 9 }]);

    const afterCrash = createInflightTurns(fileInflightLedger(file));
    expect(afterCrash.takeLeftovers()).toEqual([{ threadId: "t3", botId: "bot-2", since: 9 }]);
    expect(afterCrash.takeLeftovers()).toEqual([]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([{ threadId: "t3", botId: "bot-2", since: 9 }]);
    afterCrash.settle("t3");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([]);
  });

  it("keeps the turns left running until they are taken, even while new ones start", () => {
    dir = mkdtempSync(join(tmpdir(), "laterdog-inflight-"));
    const file = join(dir, "turns-running.json");
    writeFileSync(file, JSON.stringify([{ threadId: "old", botId: "bot-1", since: 1 }, { nonsense: true }]));
    const turns = createInflightTurns(fileInflightLedger(file), { now: () => 2 });
    turns.sync("bot-1", [{ threadId: "new", busy: true }]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([{ threadId: "old", botId: "bot-1", since: 1 }, { threadId: "new", botId: "bot-1", since: 2 }]);
    expect(turns.takeLeftovers()).toEqual([{ threadId: "old", botId: "bot-1", since: 1 }]);
    turns.settle("old");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([{ threadId: "new", botId: "bot-1", since: 2 }]);
  });

  it("does not forget running turns while later.dog shuts down", () => {
    const written: InflightTurn[][] = [];
    let stopping = false;
    const turns = createInflightTurns({ read: () => [], write: (open) => { written.push(open); } }, { now: () => 1, stopping: () => stopping });
    turns.sync("bot-1", [{ threadId: "t1", busy: true }]);
    stopping = true;
    turns.sync("bot-1", [{ threadId: "t1", activity: "idle" }]);
    turns.forget("bot-1");
    expect(written.at(-1)).toEqual([{ threadId: "t1", botId: "bot-1", since: 1 }]);
  });

  it("marks the turns running when later.dog stops on purpose, and keeps the mark until they are taken", () => {
    dir = mkdtempSync(join(tmpdir(), "laterdog-inflight-"));
    const file = join(dir, "turns-running.json");
    writeFileSync(file, JSON.stringify([{ threadId: "old", botId: "bot-1", since: 1 }]));
    const turns = createInflightTurns(fileInflightLedger(file), { now: () => 2 });
    turns.sync("bot-1", [{ threadId: "new", busy: true }]);
    turns.markPlanned();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([
      { threadId: "old", botId: "bot-1", since: 1 },
      { threadId: "new", botId: "bot-1", since: 2, planned: true },
    ]);
    const afterRestart = createInflightTurns(fileInflightLedger(file));
    expect(afterRestart.cutByPlannedStop("new")).toBe(true);
    expect(afterRestart.cutByPlannedStop("old")).toBe(false);
    expect(afterRestart.takeLeftovers()).toEqual([
      { threadId: "old", botId: "bot-1", since: 1 },
      { threadId: "new", botId: "bot-1", since: 2, planned: true },
    ]);
    afterRestart.markPlanned();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([
      { threadId: "old", botId: "bot-1", since: 1, planned: true },
      { threadId: "new", botId: "bot-1", since: 2, planned: true },
    ]);
  });

  it("keeps a turn for the next start until its pickup is over, even when later.dog stops again first", () => {
    dir = mkdtempSync(join(tmpdir(), "laterdog-inflight-"));
    const file = join(dir, "turns-running.json");
    writeFileSync(file, JSON.stringify([{ threadId: "t1", botId: "bot-1", since: 1 }]));
    let stopping = false;
    const turns = createInflightTurns(fileInflightLedger(file), { stopping: () => stopping });
    turns.takeLeftovers();
    stopping = true;
    turns.settle("t1");
    expect(createInflightTurns(fileInflightLedger(file)).takeLeftovers()).toEqual([{ threadId: "t1", botId: "bot-1", since: 1 }]);
    const held: InflightTurn[] = [{ threadId: "own", botId: "bot-1", since: 1 }, { threadId: "room", botId: "bot-1", since: 1, channel: true }];
    const next = createInflightTurns({ read: () => held, write: () => {} });
    expect(["own", "room", "other"].map((thread) => next.waitsForPickup(thread))).toEqual([true, false, false]);
    next.takeLeftovers();
    expect(next.waitsForPickup("own")).toBe(true);
    next.settle("own");
    expect(next.waitsForPickup("own")).toBe(false);
  });

  it("leaves a summary turn out until its chat is idle, so a restart does not run the answered job again", () => {
    dir = mkdtempSync(join(tmpdir(), "laterdog-inflight-"));
    const file = join(dir, "turns-running.json");
    const turns = createInflightTurns(fileInflightLedger(file), { now: () => 7 });
    turns.leaveOut("t1");
    turns.sync("bot-1", [{ threadId: "t1", busy: true, activity: "working" }, { threadId: "t2", busy: true }]);
    turns.sync("bot-1", [{ threadId: "t1", busy: true, activity: "working" }, { threadId: "t2", busy: true }]);
    expect(turns.running().map((turn) => turn.threadId)).toEqual(["t2"]);
    turns.sync("bot-1", [{ threadId: "t1", activity: "idle" }, { threadId: "t2", busy: true }]);
    turns.sync("bot-1", [{ threadId: "t1", busy: true, activity: "working" }, { threadId: "t2", busy: true }]);
    expect(turns.running().map((turn) => turn.threadId)).toEqual(["t2", "t1"]);
  });

  it("records who is replying in a channel apart from a dog's own chats", () => {
    dir = mkdtempSync(join(tmpdir(), "laterdog-inflight-"));
    const file = join(dir, "turns-running.json");
    const turns = createInflightTurns(fileInflightLedger(file), { now: () => 4 });
    turns.channels([{ threadId: "room", botId: "bot-1" }]);
    turns.sync("bot-1", [{ threadId: "own", busy: true }]);
    turns.sync("bot-1", []);
    expect(turns.running()).toEqual([{ threadId: "room", botId: "bot-1", since: 4, channel: true }]);
    turns.channels([]);
    expect(turns.running()).toEqual([]);
  });

  it("starts empty from a missing or broken file", () => {
    dir = mkdtempSync(join(tmpdir(), "laterdog-inflight-"));
    expect(fileInflightLedger(join(dir, "none.json")).read()).toEqual([]);
    writeFileSync(join(dir, "broken.json"), "{");
    expect(fileInflightLedger(join(dir, "broken.json")).read()).toEqual([]);
  });
});

function pickupHost(paths: Record<string, WireMessage[]>, overrides: Partial<RestartPickupHost> = {}) {
  const started: Array<{ botId: string; threadId: string; prompt: string; requestMessageId: string }> = [];
  const causes: TurnCause[] = [];
  const timers: Array<() => void> = [];
  const host: RestartPickupHost = {
    path: (threadId) => paths[threadId] ?? [],
    dog: (threadId) => paths[threadId] ? { botId: "bot-1", name: "Scout" } : null,
    owner: () => true,
    queued: () => false,
    busy: () => false,
    routine: () => false,
    carriesOnAfterLimit: () => false,
    append: (threadId, fields) => {
      const full = message(fields as WireMessage);
      paths[threadId]!.push(full);
      return full;
    },
    patch: (threadId, messageId, patch) => {
      const list = paths[threadId]!;
      const at = list.findIndex((entry) => entry.id === messageId);
      list[at] = { ...list[at]!, ...patch };
    },
    start: async (botId, threadId, prompt, requestMessageId, cause) => { started.push({ botId, threadId, prompt, requestMessageId }); causes.push(cause); },
    blocked: (error) => (error as { code?: string }).code === "thread_limit",
    now: () => NOW,
    later: (run) => { timers.push(run); },
    log: () => {},
    ...overrides,
  };
  return { host, started, timers, causes };
}

const turn = (threadId: string): InflightTurn => ({ threadId, botId: "bot-1", since: NOW - 120_000 });

describe("what counts as answered for a job cut mid-turn", () => {
  const sentNote = () => message({ role: "bot", kind: "activity", turnId: "turn-1", tool: { name: "Sent to Rex", ok: true }, comm: { groupId: "g", withBotId: "rex", withName: "Rex", withColor: "blue", direction: "to" } });

  it("picks up a job that had only sent a teammate a note", () => {
    expect(plan([ask(), sentNote(), step()])).toMatchObject({ kind: "resume" });
  });

  it("judges a turn by what was written since it started, so an earlier reply does not stand for it", () => {
    const reply = say("Connect the account and I will carry on.");
    expect(plan([ask(), reply], { since: reply.at + 1 })).toMatchObject({ kind: "resume" });
    expect(plan([ask(), reply], { since: reply.at })).toEqual({ kind: "none", why: "answered" });
  });

  it("leaves a chat the coordinator resumes itself alone, unless helpers were cut there", () => {
    expect(plan([ask(), step()], { coordinated: true })).toEqual({ kind: "none", why: "coordinated" });
    expect(plan([ask(), step()], { coordinated: true, cutHelpers: [{ label: "Write the tests", startedAt: NOW - 30_000 }] })).toMatchObject({ kind: "helpers" });
  });

  const fromRex = () => message({ role: "bot", kind: "text", text: "@Scout check the CSV.", from: { botId: "rex", name: "Rex", color: "blue" }, roomRequest: { id: "r1", phase: "request" } });
  const toRex = () => message({ role: "bot", kind: "text", text: "CSV checked.", turnId: "turn-2", turnTerminal: true, roomRequest: { id: "r1", phase: "reply" } });

  it("does not take the dog's reply to a teammate for the reply to the person", () => {
    expect(plan([ask(), step(), fromRex(), toRex()])).toMatchObject({ kind: "resume" });
    expect(plan([ask(), say("Counted."), toRex()])).toEqual({ kind: "none", why: "answered" });
  });

  it("still starts a job that waited while the dog answered a teammate in the same chat", async () => {
    const paths = { cut: [ask(), step()] };
    let full = true;
    const { host, started, timers } = pickupHost(paths, {
      start: async (botId, threadId, prompt, requestMessageId) => {
        if (full) throw Object.assign(new Error("full"), { code: "thread_limit" });
        started.push({ botId, threadId, prompt, requestMessageId });
      },
    });
    await pickUpAfterRestart(host, [turn("cut")]);
    paths.cut.push(fromRex(), toRex());
    full = false;
    timers.shift()!();
    await new Promise((resolve) => setImmediate(resolve));
    expect(started.map((start) => start.threadId)).toEqual(["cut"]);
  });
});

describe("asking whether the coordinator has this turn", () => {
  it("asks about the turn that was cut, by when it started", async () => {
    const asked: Array<[string, number]> = [];
    const { host } = pickupHost({ cut: [ask(), step()] }, { coordinated: (threadId, since) => { asked.push([threadId, since]); return false; } });
    await pickUpAfterRestart(host, [turn("cut")]);
    expect(asked).toEqual([["cut", NOW - 120_000]]);
  });
});

describe("when a pickup is over", () => {
  it("says so for each turn it resumes or leaves alone, and not while it still waits for a free slot", async () => {
    const settled: string[] = [];
    let full = true;
    const { host, timers } = pickupHost({ answered: [ask(), say("Done.")], cut: [ask(), step()], full: [ask(), step()] }, {
      settled: (threadId) => settled.push(threadId),
      start: async (_botId, threadId) => { if (threadId === "full" && full) throw Object.assign(new Error("full"), { code: "thread_limit" }); },
    });
    await pickUpAfterRestart(host, [turn("answered"), turn("cut"), turn("full")]);
    expect(settled).toEqual(["answered", "cut"]);
    full = false;
    timers.shift()!();
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toEqual(["answered", "cut", "full"]);
  });

  it("starts nothing and settles nothing once later.dog is stopping again", async () => {
    const settled: string[] = [];
    const { host, started } = pickupHost({ cut: [ask(), step()] }, { halted: () => true, settled: (threadId) => settled.push(threadId) });
    expect(await pickUpAfterRestart(host, [turn("cut")])).toEqual([]);
    expect(started).toEqual([]);
    expect(settled).toEqual([]);
  });
});

describe("helpers a restart cut off after the reply was sent", () => {
  const helpers = ["Build the parser", "Write the tests"];
  const cut = helpers.map((label) => ({ label, startedAt: NOW - 30_000 }));
  const replied = () => [ask(), say("Two helpers are on it.")];

  it("carries them on, and only for the owner's own dog", () => {
    expect(plan(replied(), { cutHelpers: cut })).toMatchObject({ kind: "helpers", helpers });
    expect(plan(replied())).toEqual({ kind: "none", why: "answered" });
    expect(plan(replied(), { cutHelpers: cut, owner: false })).toMatchObject({ kind: "explain", line: helpersStoppedLine("Scout") });
    expect(plan(replied(), { owner: false })).toEqual({ kind: "none", why: "answered" });
  });

  it("does not call a note from another dog a reply, so the cut-off turn is picked up", () => {
    const note = message({ role: "bot", kind: "activity", tool: { name: "Message from Rex", ok: true }, comm: { groupId: "g", withBotId: "rex", withName: "Rex", withColor: "blue", direction: "from" } });
    const letter = message({ role: "bot", kind: "text", text: "@Scout the sheet is ready.", from: { botId: "rex", name: "Rex", color: "blue" }, roomRequest: { id: "r1", phase: "request" } });
    expect(answeredSince([note, letter])).toBe(false);
    expect(plan([ask(), note, letter])).toMatchObject({ kind: "resume" });
    expect(plan([ask(), midTurn("Looking."), note, letter])).toMatchObject({ kind: "resume" });
    expect(plan([ask(), midTurn("Two helpers are on it."), note, letter], { cutHelpers: cut })).toMatchObject({ kind: "helpers" });
  });

  it("tells a dog not to repeat itself only when it had written to the person", () => {
    const done = message({ role: "bot", kind: "activity", from: { botId: "rex", name: "Rex", color: "blue" }, tool: { name: "Rex is done", ok: true }, comm: { groupId: "g", withBotId: "rex", withName: "Rex", withColor: "blue", direction: "from" } });
    expect(plan([ask(), midTurn("Two helpers are on it.")], { cutHelpers: cut })).toMatchObject({ kind: "helpers", wrote: true });
    expect(plan([ask(), step()], { cutHelpers: cut })).toMatchObject({ kind: "helpers", wrote: false });
    expect(plan([ask(), done], { cutHelpers: cut })).toMatchObject({ kind: "helpers", wrote: false });
    expect(restartHelpersPrompt("x", helpers, true)).toContain("do not send that again");
    expect(restartHelpersPrompt("x", helpers, false)).not.toContain("do not send that again");
  });

  it("leaves an answered message alone when the work the restart cut was another dog's", () => {
    const note = message({ role: "bot", kind: "activity", tool: { name: "Message from Rex", ok: true }, comm: { groupId: "g", withBotId: "rex", withName: "Rex", withColor: "blue", direction: "from" } });
    const letter = message({ role: "bot", kind: "text", text: "@Scout read the sheet.", from: { botId: "rex", name: "Rex", color: "blue" }, roomRequest: { id: "r2", phase: "request" } });
    const path = [ask(), say("Sent it."), note, letter, message({ role: "bot", kind: "activity", turnId: "turn-2", tool: { name: "Read", itemId: "i9" } })];
    expect(plan(path)).toEqual({ kind: "none", why: "answered" });
    expect(plan(path, { cutHelpers: cut })).toEqual({ kind: "none", why: "answered" });
  });

  it("leaves helpers alone once the message is old, and says what to do", () => {
    expect(plan(replied(), { cutHelpers: cut, now: NOW + 3 * 24 * 60 * 60_000 })).toMatchObject({ kind: "explain", line: helpersStoppedLine("Scout") });
  });

  it("drops a waiting retry once the dog has spoken again", async () => {
    const paths = { t1: replied() };
    let starts = 0;
    const { host, timers } = pickupHost(paths, {
      cutHelpers: () => cut,
      start: async () => { starts += 1; throw Object.assign(new Error("busy"), { code: "thread_limit" }); },
    });
    await pickUpAfterRestart(host, [turn("t1")]);
    paths.t1.push(say("Both are going again.", "turn-2"));
    timers.shift()!();
    await Promise.resolve();
    expect(starts).toBe(1);
  });

  it("stops carrying them on after enough restarts and says what to do", () => {
    const tried = () => message({ role: "bot", kind: "activity", tool: { name: "recovery: carried on", ok: true, pickup: "restart" } });
    expect(plan([...replied(), tried(), tried()], { cutHelpers: cut, planned: true })).toMatchObject({ kind: "helpers" });
    expect(plan([...replied(), tried(), tried(), tried()], { cutHelpers: cut, planned: true })).toMatchObject({ kind: "explain", line: helpersStoppedLine("Scout") });
    expect(plan([...replied(), tried()], { cutHelpers: cut })).toMatchObject({ kind: "explain" });
  });

  it("still carries them on when later.dog restarts again before the pickup could start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "laterdog-helpers-"));
    try {
      const file = join(dir, "turns-running.json");
      createInflightTurns(fileInflightLedger(file)).sync("bot-1", [{ threadId: "t1", busy: true }]);
      const first = createInflightTurns(fileInflightLedger(file));
      first.keepHelpers(new Map([["t1", helpers], ["elsewhere", ["Other"]]]));
      first.takeLeftovers();
      first.markPlanned();

      const second = createInflightTurns(fileInflightLedger(file));
      second.keepHelpers(new Map());
      const [left] = second.takeLeftovers();
      expect(left).toMatchObject({ helpers, planned: true });
      const paths = { t1: [ask(), say("Two helpers are on it.")] };
      const { host, started } = pickupHost(paths, { cutHelpers: () => [] });
      await pickUpAfterRestart(host, [left!]);
      expect(started.map((turn) => turn.prompt)).toEqual([restartHelpersPrompt(paths.t1[0]!.text!, helpers, true)]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("starts a turn that names them and tells the dog to resume them, even once it waited for a free slot", async () => {
    const paths = { t1: replied() };
    let free = false;
    const prompts: string[] = [];
    const { host, timers } = pickupHost(paths, {
      cutHelpers: () => cut,
      start: async (_botId, _threadId, prompt) => {
        if (!free) throw Object.assign(new Error("busy"), { code: "thread_limit" });
        prompts.push(prompt);
      },
    });
    expect(await pickUpAfterRestart(host, [turn("t1")])).toEqual([{ threadId: "t1", kind: "waiting", sourceId: paths.t1[0]!.id }]);
    expect(paths.t1.at(-1)!.tool?.name).toBe(`recovery: ${carryingHelpersNotice("Scout")}`);
    free = true;
    timers.shift()!();
    await Promise.resolve();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('"Build the parser", "Write the tests"');
    expect(tellsToResumeHelpers(prompts[0]!)).toBe(true);
  });
});

describe("a restart that cut a turn serving a teammate", () => {
  const colors = { botId: "rex", name: "Rex", color: "blue" };
  const note = () => message({ role: "bot", kind: "activity", tool: { name: "Message from Rex", ok: true }, comm: { groupId: "g", withBotId: "rex", withName: "Rex", withColor: "blue", direction: "from" } });
  const request = () => message({ role: "bot", kind: "text", text: "@Scout check the list.", from: colors, roomRequest: { id: "r1", phase: "request" } });
  const forRex = (text: string) => message({ role: "bot", kind: "text", text, turnId: "turn-b", roomRequest: { id: "r1", phase: "reply" } });
  const working = () => message({ role: "bot", kind: "activity", turnId: "turn-b", tool: { name: "Read", itemId: "item-b" } });
  const served = (...before: WireMessage[]) => {
    const source = ask();
    const own = [source, ...(before.length ? before : [midTurn("Looking.", "turn-a")]), note()];
    const letter = request();
    return { path: [...own, letter, forRex("Checking it."), working()], errandSince: letter.at, source };
  };
  const older = (since: number) => [{ label: "Sort the photos", startedAt: since - 1 }];
  const its = (since: number) => [{ label: "Check the list", startedAt: since }];

  it("neither restarts the person's older request nor asks them to send it again", () => {
    const { path, errandSince } = served();
    for (const owner of [true, false]) {
      expect(plan(path, { owner, errandSince })).toEqual({ kind: "none", why: "from-a-dog" });
      expect(plan(path, { owner, errandSince, cutHelpers: its(errandSince) })).toEqual({ kind: "none", why: "from-a-dog" });
      expect(plan(path, { owner, errandSince, busy: true })).toEqual({ kind: "none", why: "busy" });
    }
    expect(plan(path)).toMatchObject({ kind: "resume" });
    expect(plan(path, { owner: false })).toMatchObject({ kind: "explain", line: notOwnerLine("Scout") });
  });

  it("still picks up a message the person wrote once that turn had started", () => {
    const { path, errandSince } = served();
    const later = ask("Add the gallery too.");
    expect(plan([...path, later], { errandSince })).toEqual({ kind: "resume", source: later });
  });

  it("carries on the helpers started before it, under the person's request, even once they had a reply", () => {
    for (const before of [midTurn("Two helpers are on it.", "turn-a"), say("Two helpers are on it.", "turn-a")]) {
      const { path, errandSince, source } = served(before);
      const carried = plan(path, { errandSince, cutHelpers: [...older(errandSince), ...its(errandSince)] });
      expect(carried).toEqual({ kind: "helpers", source, helpers: ["Sort the photos"], wrote: true });
      expect(plan(path, { errandSince, cutHelpers: older(errandSince), busy: true, coordinated: true })).toEqual(carried);
      expect(plan(path, { errandSince, cutHelpers: older(errandSince), owner: false })).toEqual({ kind: "explain", source, line: helpersStoppedLine("Scout") });
    }
  });

  it("carries on a helper started once the person's message went into that turn, and none started for the teammate before it", async () => {
    const { path, errandSince } = served();
    const steered: WireMessage = { ...ask("Add the gallery too."), steered: true };
    const rows = [...path, steered, working()];
    const cut = () => [{ label: "Check the list", startedAt: errandSince }, { label: "Build the gallery", startedAt: steered.at + 1 }];
    const carried = { kind: "helpers", source: steered, helpers: ["Build the gallery"], wrote: false };
    expect(plan(rows, { errandSince, cutHelpers: cut() })).toEqual(carried);
    expect(plan(rows, { errandSince, cutHelpers: cut(), coordinated: true })).toEqual(carried);
    const serving = { cutHelpers: cut, errandSince: () => errandSince };
    const { host, started } = pickupHost({ t1: [...rows] }, serving);
    expect(await pickUpAfterRestart(host, [turn("t1")])).toEqual([{ threadId: "t1", kind: "resumed", sourceId: steered.id }]);
    expect(started[0]?.prompt).toContain('Stopped: "Build the gallery".');
    const halted = pickupHost({ t1: [...rows] }, { ...serving, stopped: () => true });
    expect(await pickUpAfterRestart(halted.host, [turn("t1")])).toEqual([{ threadId: "t1", kind: "explained", line: helpersStoppedLine("Scout") }]);
  });

  it("does not count what the dog wrote for the teammate as told to the person", async () => {
    const { path, errandSince } = served(step());
    expect(plan(path, { errandSince, cutHelpers: older(errandSince) })).toMatchObject({ kind: "helpers", wrote: false });
    const paths = { t1: path };
    const prompts: string[] = [];
    let free = false;
    const { host, timers } = pickupHost(paths, {
      cutHelpers: () => older(errandSince),
      errandSince: () => errandSince,
      start: async (_botId, _threadId, prompt) => {
        if (!free) throw Object.assign(new Error("busy"), { code: "thread_limit" });
        prompts.push(prompt);
      },
    });
    expect(await pickUpAfterRestart(host, [turn("t1")])).toMatchObject([{ threadId: "t1", kind: "waiting" }]);
    paths.t1.push(forRex("The list is right."));
    free = true;
    timers.shift()!();
    await Promise.resolve();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('"Sort the photos"');
  });
});

describe("helpers a restart stopped in a chat that is not picked up", () => {
  const cut = () => [{ label: "Sort the photos", startedAt: NOW - 30_000 }];
  const row = { role: "bot", kind: "activity", tool: { name: `notice: ${helpersStoppedLine("Scout")}`, ok: true } };
  const leftAlone: Array<[string, Partial<RestartPickupHost>, WireMessage[]?]> = [
    ["the person pressed Stop", { stopped: () => true }],
    ["something is already queued", { queued: () => true }],
    ["the chat is busy", { busy: () => true }],
    ["the message was a routine's", { routine: () => true }],
    ["the message came from another dog", {}, [{ ...ask(), peerAsk: { botId: "rex", name: "Rex" } } as WireMessage]],
  ];

  it("writes one line for them, whatever the reason", async () => {
    for (const [why, overrides, path] of leftAlone) {
      for (const kept of [false, true]) {
        const paths = { t1: [...(path ?? [ask(), step()])] };
        const before = paths.t1.length;
        const { host, started } = pickupHost(paths, { ...overrides, ...(kept ? {} : { cutHelpers: cut }) });
        const left = kept ? { ...turn("t1"), helpers: ["Sort the photos"] } : turn("t1");
        expect(await pickUpAfterRestart(host, [left]), why).toEqual([{ threadId: "t1", kind: "explained", line: helpersStoppedLine("Scout") }]);
        expect(paths.t1.slice(before), why).toMatchObject([row]);
        expect(started, why).toEqual([]);
      }
    }
  });

  it("writes nothing where there were none of the person's to stop", async () => {
    for (const [why, overrides, path] of leftAlone) {
      const paths = { t1: [...(path ?? [ask(), step()])] };
      const before = paths.t1.length;
      const { host } = pickupHost(paths, { ...overrides, cutHelpers: cut, errandSince: () => NOW - 30_000 });
      expect((await pickUpAfterRestart(host, [turn("t1")]))[0], why).toMatchObject({ kind: "none" });
      expect(paths.t1.slice(before), why).toEqual([]);
    }
  });

  it("writes one line in each chat no pickup will look at, naming the dog where it is known", () => {
    const written: Array<[string, unknown]> = [];
    const chats: Record<string, { channel: false; name: string } | { channel: true; name?: string }> = {
      direct: { channel: false, name: "Scout" }, later: { channel: false, name: "Pip" }, room: { channel: true, name: "Rex" }, quiet: { channel: true },
    };
    sayUnpickedHelpers(["direct", "later", "room", "quiet", "gone"], {
      pickedUp: (threadId) => threadId === "later",
      chat: (threadId) => chats[threadId] ?? null,
      append: (threadId, fields) => written.push([threadId, fields.tool?.name]),
    });
    expect(written).toEqual([
      ["direct", `notice: ${helpersStoppedLine("Scout")}`],
      ["room", `notice: ${channelHelpersStoppedLine("Rex")}`],
      ["quiet", `notice: ${channelHelpersStoppedLine()}`],
    ]);
    expect(channelHelpersStoppedLine("Rex")).toBe("later.dog restarted and stopped Rex's helpers here. Send a message to carry them on.");
    expect(channelHelpersStoppedLine()).toBe("later.dog restarted and stopped a dog's helpers here. Send a message to carry them on.");
  });
});

describe("picking messages up after a restart", () => {
  it("starts the cut-off turn again on the same message and says so in one line", async () => {
    const source = ask();
    const paths = { t1: [source, step()] };
    const { host, started } = pickupHost(paths);
    expect(await pickUpAfterRestart(host, [turn("t1"), turn("t1")])).toEqual([{ threadId: "t1", kind: "resumed", sourceId: source.id }]);
    expect(started).toEqual([{ botId: "bot-1", threadId: "t1", prompt: restartPickupPrompt(source.text!), requestMessageId: source.id }]);
    expect(paths.t1.at(-1)).toMatchObject({ role: "bot", kind: "activity", tool: { name: `recovery: ${pickingUpNotice("Scout")}`, ok: true, pickup: "restart" } });
  });

  it("explains in one line instead of starting when it cannot", async () => {
    const source = ask();
    const paths = { t1: [source] };
    const { host, started } = pickupHost(paths, { owner: () => false });
    expect(await pickUpAfterRestart(host, [turn("t1")])).toEqual([{ threadId: "t1", kind: "explained", line: notOwnerLine("Scout") }]);
    expect(started).toEqual([]);
    expect(paths.t1.at(-1)).toMatchObject({ tool: { name: `error: ${notOwnerLine("Scout")}`, ok: false, pickup: "restart" } });
  });

  it("turns the notice into the reason when the engine refuses", async () => {
    const paths = { t1: [ask()] };
    const { host } = pickupHost(paths, { start: async () => { throw new Error("Claude is signed out"); } });
    const [outcome] = await pickUpAfterRestart(host, [turn("t1")]);
    expect(outcome).toEqual({ threadId: "t1", kind: "explained", line: couldNotLine("Scout", "Claude is signed out") });
    expect(paths.t1.filter((entry) => entry.tool?.pickup)).toHaveLength(1);
    expect(paths.t1.at(-1)).toMatchObject({ tool: { name: `error: ${couldNotLine("Scout", "Claude is signed out")}`, ok: false, pickup: "restart" } });
  });

  it("waits for a free slot when the dog is full, then starts", async () => {
    const source = ask();
    const paths = { t1: [source] };
    let full = true;
    const started: string[] = [];
    const { host, timers } = pickupHost(paths, {
      start: async (_botId, threadId) => {
        if (full) throw Object.assign(new Error("limit"), { code: "thread_limit" });
        started.push(threadId);
      },
    });
    expect(await pickUpAfterRestart(host, [turn("t1")])).toEqual([{ threadId: "t1", kind: "waiting", sourceId: source.id }]);
    full = false;
    timers.shift()!();
    await new Promise((resolve) => setImmediate(resolve));
    expect(started).toEqual(["t1"]);
  });

  it("drops a waiting pickup when the person sent something new meanwhile", async () => {
    const paths = { t1: [ask()] };
    const starts: string[] = [];
    const { host, timers } = pickupHost(paths, {
      start: async () => { starts.push("x"); throw Object.assign(new Error("limit"), { code: "thread_limit" }); },
    });
    await pickUpAfterRestart(host, [turn("t1")]);
    paths.t1.push(ask("never mind, do the other thing"));
    timers.shift()!();
    await new Promise((resolve) => setImmediate(resolve));
    expect(starts).toHaveLength(1);
  });

  it("leaves a conversation alone when the person pressed Stop before the pickup", async () => {
    const paths = { t1: [ask(), step()] };
    const { host, started } = pickupHost(paths, { stopped: (threadId) => threadId === "t1" });
    expect(await pickUpAfterRestart(host, [turn("t1")])).toEqual([{ threadId: "t1", kind: "none", why: "stopped" }]);
    expect(started).toEqual([]);
    expect(paths.t1.filter((entry) => entry.tool?.pickup)).toEqual([]);
  });

  it("drops a waiting pickup when the person pressed Stop meanwhile, and says so in its notice", async () => {
    const paths = { t1: [ask()] };
    const stops = new Set<string>();
    const starts: string[] = [];
    const { host, timers } = pickupHost(paths, {
      stopped: (threadId) => stops.has(threadId),
      start: async (_botId, threadId) => { starts.push(threadId); throw Object.assign(new Error("limit"), { code: "thread_limit" }); },
    });
    expect(await pickUpAfterRestart(host, [turn("t1")])).toEqual([{ threadId: "t1", kind: "waiting", sourceId: paths.t1[0]!.id }]);
    stops.add("t1");
    timers.shift()!();
    await new Promise((resolve) => setImmediate(resolve));
    expect(starts).toEqual(["t1"]);
    expect(timers).toEqual([]);
    expect(paths.t1.filter((entry) => entry.tool?.pickup)).toHaveLength(1);
    expect(paths.t1.at(-1)).toMatchObject({ tool: { name: `recovery: ${stoppedPickupLine("Scout")}`, ok: true, pickup: "restart" } });
  });

  it("gives up waiting with a one-line reason after the retry window", async () => {
    const paths = { t1: [ask()] };
    let clock = NOW;
    const { host, timers } = pickupHost(paths, {
      now: () => clock,
      retryForMs: 60_000,
      start: async () => { throw Object.assign(new Error("limit"), { code: "thread_limit" }); },
    });
    await pickUpAfterRestart(host, [turn("t1")]);
    clock += 61_000;
    timers.shift()!();
    await new Promise((resolve) => setImmediate(resolve));
    expect(paths.t1.at(-1)).toMatchObject({ tool: { name: `error: ${couldNotLine("Scout", "Scout stayed busy with other work")}`, ok: false } });
  });

  it("picks up again after a planned restart cut off the pickup, and explains after a crash", async () => {
    const pickedUp = () => message({ role: "bot", kind: "activity", tool: { name: `recovery: ${pickingUpNotice("Scout")}`, ok: true, pickup: "restart" } });
    const paths = { planned: [ask(), pickedUp(), step()], crashed: [ask(), pickedUp(), step()] };
    const { host, started } = pickupHost(paths);
    const outcomes = await pickUpAfterRestart(host, [{ ...turn("planned"), planned: true }, turn("crashed")]);
    expect(outcomes.map((outcome) => [outcome.threadId, outcome.kind])).toEqual([["planned", "resumed"], ["crashed", "explained"]]);
    expect(started.map((entry) => entry.threadId)).toEqual(["planned"]);
    expect(paths.crashed.at(-1)?.tool?.name).toContain(restartedAgainLine("Scout"));
  });

  it("leaves gone dogs and answered threads alone", async () => {
    const paths = { t1: [ask(), say("All done.")] };
    const { host, started } = pickupHost(paths);
    expect(await pickUpAfterRestart(host, [turn("t1"), turn("gone")])).toEqual([
      { threadId: "t1", kind: "none", why: "answered" },
      { threadId: "gone", kind: "none", why: "gone" },
    ]);
    expect(started).toEqual([]);
  });
});

describe("picking work back up after a settings change", () => {
  it("tells the dog and the chat it was a settings change, not a restart", () => {
    expect(restartPickupPrompt("Fix it.", "settings")).toMatch(/^\[later\.dog applied a settings change while you were working on the person's message below/);
    expect(restartPickupPrompt("Fix it.", "settings").endsWith("\n\nFix it.")).toBe(true);
    expect(pickingUpNotice("Scout", "settings")).toBe("later.dog applied a settings change while Scout was working on this, so Scout is picking it up again.");
    expect(pickingUpNotice("Scout")).toBe("later.dog restarted while Scout was working on this, so Scout is picking it up again.");
  });
});

const computerJob = { id: "job-7", botId: "bot-1", threadId: "t1", command: "pnpm report:send", startedAt: NOW - 500_000, end: { how: "finished" as const, exitCode: 0, at: NOW - 40_000 } };

function cutWhile(path: WireMessage[], cause: TurnCause, before: InflightTurn[] = []) {
  let saved = before;
  const turns = createInflightTurns({ read: () => saved, write: (next) => { saved = next; } }, { now: () => path.at(-1)!.at + 1 });
  turns.turnStarts("t1", cause);
  turns.sync("bot-1", [{ threadId: "t1", busy: true }]);
  return saved;
}

describe("a restart that cuts a turn later.dog started by itself", () => {
  it("knows which turns continue the person's message and which carry something else", () => {
    expect(turnCause("note", { cardContinuation: true })).toEqual({ kind: "note", note: "note" });
    expect(turnCause("note", { cardContinuation: true, coordination: { resumed: true } })).toEqual({ kind: "note", note: "note" });
    for (const facts of [undefined, {}, { cardContinuation: true, compactOnly: true }, { cardContinuation: true, routineRunId: "run" },
      { cardContinuation: true, automationSource: "schedule" }, { cardContinuation: true, coordination: { resumed: false } }]) {
      expect(turnCause("words", facts)).toEqual({ kind: "message" });
    }
  });

  it("gives the dog a finished computer job again without running the answered request", async () => {
    const source = ask("Send the weekly report.");
    const paths = { t1: [source, say("It is running on my computer.")] };
    const note = jobWakePrompt([computerJob]);
    const cutTurns = cutWhile(paths.t1, { kind: "note", note, jobs: [computerJob.id] });
    const { host, started, causes } = pickupHost(paths);
    expect(await pickUpAfterRestart(host, cutTurns)).toEqual([{ threadId: "t1", kind: "resumed", sourceId: source.id }]);
    expect(started.map((entry) => entry.prompt)).toEqual([restartNotePrompt(note, undefined)]);
    expect(started[0]!.prompt).toContain("job-7");
    expect(started[0]!.prompt).not.toContain("Send the weekly report.");
    expect(causes).toEqual([expect.objectContaining({ kind: "note", note, jobs: ["job-7"] })]);
  });

  it("leaves a computer job to its own wake while that has not been marked told", () => {
    const paths = [ask(), say("It is running.")];
    expect(plan(paths, { since: NOW, cause: { kind: "note", note: "n" }, redelivered: true })).toEqual({ kind: "none", why: "redelivered" });
  });

  it("starts nothing for a task or helper report, which is passed on again by itself", async () => {
    const paths = { t1: [ask("Find me flights."), say("I started a task for the flights.")] };
    const cutTurns = cutWhile(paths.t1, { kind: "redelivered" });
    const { host, started } = pickupHost(paths);
    expect(await pickUpAfterRestart(host, cutTurns)).toEqual([{ threadId: "t1", kind: "none", why: "redelivered" }]);
    expect(started).toEqual([]);
    expect(paths.t1).toHaveLength(2);
  });

  it("gives the dog the person's words too when the note cut was following a message with no final reply yet", () => {
    const source = ask("Connect my calendar and add the standup.");
    const before = [source, midTurn("I need the calendar first.", "turn-1"), step()];
    const result = plan(before, { since: NOW, cause: { kind: "note", note: "Connected.", at: before.at(-1)!.at + 1 } });
    expect(result).toMatchObject({ kind: "note", open: "Connect my calendar and add the standup." });
    expect(restartNotePrompt("Connected.", "Connect my calendar.")).toMatch(/still without a final reply:\nConnect my calendar\.\)$/);
  });

  it("tries the note again after planned restarts, then says in one line that it was left", async () => {
    const source = ask();
    const paths = { t1: [source, say("Running it.")] };
    const note = jobWakePrompt([computerJob]);
    let saved = cutWhile(paths.t1, { kind: "note", note }).map((entry) => ({ ...entry, planned: true }));
    const { host, started } = pickupHost(paths);
    for (let restart = 0; restart < PLANNED_PICKUP_TRIES; restart += 1) {
      expect((await pickUpAfterRestart(host, saved))[0]).toMatchObject({ kind: "resumed" });
    }
    expect(await pickUpAfterRestart(host, saved)).toEqual([{ threadId: "t1", kind: "explained", line: wakeLeftLine("Scout") }]);
    expect(started).toHaveLength(PLANNED_PICKUP_TRIES);
    expect(started.every((entry) => entry.prompt === restartNotePrompt(note, undefined))).toBe(true);
  });

  it("applies the message rules to something the person sent into that turn", () => {
    const paths = [ask(), say("Running it.")];
    const added = ask("Also send it to Rex.");
    expect(plan([...paths, added], { since: paths[1]!.at, cause: { kind: "redelivered", at: paths[1]!.at } })).toEqual({ kind: "resume", source: added });
  });

  it("still picks up a message the person asked to have answered a second time", async () => {
    const source = ask();
    const paths = { t1: [source, say("Here is an answer.")] };
    const cutTurns = cutWhile(paths.t1, { kind: "message" });
    expect(cutTurns[0]).not.toHaveProperty("cause");
    const { host, started } = pickupHost(paths);
    expect((await pickUpAfterRestart(host, cutTurns))[0]).toMatchObject({ kind: "resumed", sourceId: source.id });
    expect(started[0]!.prompt).toBe(restartPickupPrompt(source.text!));
  });

  it("keeps carrying helpers on when a restart cuts that turn too", async () => {
    const source = ask("Map the codebase.");
    const paths = { t1: [source, say("My helpers are on it.")] };
    const first = pickupHost(paths);
    await pickUpAfterRestart(first.host, [{ ...turn("t1"), planned: true, helpers: ["Read the server"] }]);
    expect(first.causes).toEqual([{ kind: "helpers", helpers: ["Read the server"] }]);
    const second = pickupHost(paths);
    await pickUpAfterRestart(second.host, cutWhile(paths.t1, first.causes[0]!).map((entry) => ({ ...entry, planned: true })));
    expect(second.started[0]!.prompt).toContain("\"Read the server\"");
    expect(second.causes).toEqual([{ kind: "helpers", helpers: ["Read the server"] }]);
  });

  it("remembers what a running turn carries, through a restart, and not after later.dog starts stopping", () => {
    let saved: InflightTurn[] = [];
    let stopping = false;
    const turns = createInflightTurns({ read: () => saved, write: (next) => { saved = next; } }, { now: () => 5, stopping: () => stopping });
    turns.turnStarts("t1", { kind: "note", note: "x".repeat(20_000) });
    turns.sync("bot-1", [{ threadId: "t1", busy: true }]);
    expect(saved[0]!.cause).toMatchObject({ kind: "note", at: 5 });
    expect((saved[0]!.cause as { note: string }).note).toHaveLength(8_000);
    turns.turnStarts("t1", { kind: "redelivered" });
    expect(saved[0]!.cause).toEqual({ kind: "redelivered", at: 5 });
    stopping = true;
    turns.turnStarts("t1", { kind: "message" });
    expect(saved[0]!.cause).toEqual({ kind: "redelivered", at: 5 });
  });
});
