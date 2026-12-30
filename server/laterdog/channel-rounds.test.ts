import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { WireMessage } from "../../shared/wire.ts";
import {
  createChannelRounds, fileChannelRounds, resumeChannelRounds, type ChannelResume, type ChannelRound, type ChannelRoundHost,
} from "./channel-rounds.ts";

const NOW = 100_000_000;
let dir = "";
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });

const file = () => {
  dir = mkdtempSync(join(tmpdir(), "laterdog-channel-rounds-"));
  return join(dir, "channel-rounds.json");
};
const ask = (extra: Partial<WireMessage> = {}): WireMessage => ({ id: "ask", at: NOW - 60_000, role: "user", kind: "text", text: "Draft the plan.", ...extra });
const said = (botId: string, extra: Partial<WireMessage> = {}): WireMessage =>
  ({ id: `said-${botId}`, at: NOW - 20_000, role: "bot", kind: "text", text: "Here it is.", from: { botId, name: botId, color: "blue" }, ...extra });
const cut = (extra: Partial<ChannelRound> = {}): ChannelRound => ({
  id: "round", groupId: "room", threadId: "room-thread", messageId: "ask", botIds: ["scout", "rex"],
  speaking: { botId: "scout", since: NOW - 40_000 }, planned: true, ...extra,
});

const host = (path: WireMessage[]): ChannelRoundHost => ({
  members: () => [{ botId: "scout", name: "Scout", color: "blue" }, { botId: "rex", name: "Rex", color: "green" }],
  path: () => path,
  owner: () => true,
  routine: () => false,
  told: () => false,
  runsAgain: () => false,
  carriesOnAfterLimit: () => false,
  append: (_threadId, message) => ({ ...message, id: "row", at: NOW }),
  resume: () => {},
  now: () => NOW,
});

function resumed(path: WireMessage[], round: ChannelRound, overrides: Partial<ChannelRoundHost> = {}) {
  const rows: Array<Omit<WireMessage, "id" | "at">> = [];
  const resumes: ChannelResume[] = [];
  const settled: string[] = [];
  const rounds = { ...createChannelRounds({ read: () => [], write: () => {} }), settle: (id: string) => { settled.push(id); } };
  resumeChannelRounds({
    ...host(path),
    append: (_threadId, message) => { rows.push(message); return { ...message, id: `row-${rows.length}`, at: NOW }; },
    resume: (input) => { resumes.push(input); },
    ...overrides,
  }, rounds, [round]);
  return { rows: rows.map((row) => row.tool?.name), resumes, settled };
}

describe("the list of channel messages still being answered", () => {
  it("keeps the dogs that have not replied, through a stop, for the next start", () => {
    const path = file();
    let stopping = false;
    const rounds = createChannelRounds(fileChannelRounds(path), { now: () => 5, stopping: () => stopping });
    rounds.open({ id: "a", groupId: "room", threadId: "t", messageId: "m" });
    rounds.choose("a", ["scout", "rex"]);
    rounds.speaking("a", "scout");
    rounds.mentioned("a", ["pip"]);
    rounds.replied("a", "scout");
    rounds.speaking("a", "rex");
    stopping = true;
    rounds.markPlanned();
    rounds.replied("a", "rex");
    rounds.close("a");

    const next = createChannelRounds(fileChannelRounds(path));
    expect(next.cutByPlannedStop("t")).toBe(true);
    expect(next.takeLeftovers()).toEqual([{ id: "a", groupId: "room", threadId: "t", messageId: "m", botIds: ["pip", "rex"], spoke: ["scout"], speaking: { botId: "rex", since: 5 }, planned: true }]);
    expect(next.takeLeftovers()).toEqual([]);
    next.settle("a");
    expect(createChannelRounds(fileChannelRounds(path)).waiting()).toEqual([]);
  });

  it("drops a message once every dog has replied or the round is over", () => {
    const rounds = createChannelRounds(fileChannelRounds(file()));
    rounds.open({ id: "a", groupId: "room", threadId: "t", messageId: "m", botIds: ["scout"] });
    rounds.open({ id: "b", groupId: "room", threadId: "u", messageId: "n", botIds: ["rex", "scout"] });
    rounds.replied("a", "scout");
    rounds.close("b");
    expect(rounds.waiting()).toEqual([]);
  });

  it("keeps a dog named by a reply that finishes while later.dog stops", () => {
    const path = file();
    let stopping = false;
    const rounds = createChannelRounds(fileChannelRounds(path), { stopping: () => stopping });
    rounds.open({ id: "a", groupId: "room", threadId: "t", messageId: "m", botIds: ["scout"] });
    stopping = true;
    rounds.markPlanned();
    rounds.mentioned("a", ["rex"]);
    rounds.replied("a", "scout");
    expect(createChannelRounds(fileChannelRounds(path)).takeLeftovers()[0]?.botIds).toEqual(["rex", "scout"]);
  });
});

describe("picking a channel message up after a restart", () => {
  it("tells the dog whose reply was cut to check first, and lets the next dog just reply", () => {
    const { rows, resumes, settled } = resumed([ask(), said("scout", { text: "Looking now." })], cut());
    expect(rows).toEqual(["recovery: later.dog restarted while Scout was working on this, so Scout is picking it up again."]);
    expect(resumes).toEqual([expect.objectContaining({ groupId: "room", threadId: "room-thread", botIds: ["scout", "rex"], carried: expect.objectContaining({ tries: { scout: 1 } }) })]);
    expect([...resumes[0]!.prompts.keys()]).toEqual(["scout"]);
    expect(resumes[0]!.prompts.get("scout")).toMatch(/Check the current state[\s\S]*Draft the plan\./);
    expect(settled).toEqual(["round"]);
  });

  it("does not ask a dog again that had already replied, or that a teammate handoff brings back", () => {
    const replied = resumed([ask(), said("scout", { turnTerminal: true })], cut());
    expect(replied.resumes).toEqual([expect.objectContaining({ botIds: ["rex"] })]);
    expect(replied.resumes[0]!.prompts.size).toBe(0);
    expect(replied.rows).toEqual([]);
    const handedOff = resumed([ask()], cut(), { runsAgain: () => true });
    expect(handedOff.resumes).toEqual([expect.objectContaining({ botIds: ["rex"] })]);
  });

  it("waits silently for a dog that had not started", () => {
    const { rows, resumes } = resumed([ask()], cut({ speaking: undefined, botIds: ["rex"] }));
    expect(rows).toEqual([]);
    expect(resumes).toEqual([expect.objectContaining({ botIds: ["rex"] })]);
  });

  it("asks the person to send again when it must not run by itself", () => {
    expect(resumed([ask()], cut(), { owner: () => false }).rows[0]).toMatch(/while Scout was replying here/);
    expect(resumed([ask({ at: 1 })], cut()).rows[0]).toMatch(/was off for a while/);
    const twice = resumed([ask()], cut({ planned: false, botIds: ["scout"], tries: { scout: 1 } }));
    expect(twice.rows).toEqual([expect.stringMatching(/restarted again before Scout/)]);
    for (const plan of [resumed([ask()], cut(), { owner: () => false }), twice]) {
      expect(plan.resumes).toEqual([]);
    }
  });

  const pickedUp = (botId: string, at: number): WireMessage =>
    ({ id: `again-${botId}-${at}`, at, role: "bot", kind: "activity", from: { botId, name: botId, color: "blue" }, tool: { name: "recovery: picking it up again.", ok: true, pickup: "restart" } });

  it("gives up only on the dog that was cut too often, says which, and still asks the dog behind it", () => {
    const rows = [ask(), pickedUp("scout", NOW - 50_000), pickedUp("scout", NOW - 40_000), pickedUp("scout", NOW - 30_000)];
    const plan = resumed(rows, cut({ tries: { scout: 3 } }));
    expect(plan.rows).toEqual([expect.stringMatching(/restarted again before Scout finished this/)]);
    expect(plan.resumes).toEqual([expect.objectContaining({ botIds: ["rex"], carried: { tries: { scout: 3 }, cut: [], spoke: ["scout"] } })]);
    expect(plan.resumes[0]!.prompts.size).toBe(0);
  });

  it("does not count the restarts that cut one dog against the next one", () => {
    const rows = [ask(), pickedUp("scout", NOW - 50_000), pickedUp("scout", NOW - 45_000), said("scout", { at: NOW - 35_000, turnTerminal: true }), pickedUp("rex", NOW - 25_000)];
    const plan = resumed(rows, cut({ botIds: ["rex", "pip"], speaking: { botId: "rex", since: NOW - 24_000 }, spoke: ["scout"], tries: { scout: 2, rex: 1 } }), {
      members: () => [{ botId: "scout", name: "Scout", color: "blue" }, { botId: "rex", name: "Rex", color: "green" }, { botId: "pip", name: "Pip", color: "red" }],
    });
    expect(plan.rows).toEqual(["recovery: later.dog restarted while Rex was working on this, so Rex is picking it up again."]);
    expect(plan.resumes).toEqual([expect.objectContaining({ botIds: ["rex", "pip"] })]);
    expect(plan.resumes[0]!.carried.tries).toEqual({ scout: 2, rex: 2 });
    const crashed = resumed([ask(), pickedUp("scout", NOW - 50_000)], cut({ planned: false, speaking: { botId: "rex", since: NOW - 20_000 }, botIds: ["rex"], tries: { scout: 1 } }));
    expect(crashed.resumes).toEqual([expect.objectContaining({ botIds: ["rex"] })]);
  });

  it("stops a crash that keeps happening before a dog starts, one dog at a time", () => {
    const waiting = cut({ planned: false, speaking: undefined });
    const first = resumed([ask()], waiting).resumes[0]!;
    expect(first.carried.tries).toEqual({ scout: 1 });
    const second = resumed([ask()], { ...waiting, tries: first.carried.tries });
    expect(second.rows).toEqual([expect.stringMatching(/restarted again before Scout/)]);
    expect(second.resumes).toEqual([expect.objectContaining({ botIds: ["rex"] })]);
    const planned = resumed([ask()], cut({ speaking: undefined, tries: { scout: 1 } })).resumes[0]!;
    expect(planned.carried.tries).toEqual({ scout: 1 });
  });

  it("says why when the round cannot start", () => {
    const { rows } = resumed([ask()], cut(), { resume: () => { throw new Error("no such room task"); } });
    expect(rows.at(-1)).toMatch(/could not pick it up again: no such room task/);
  });

  it("leaves a routine and a thread already told about without another line", () => {
    const routine = resumed([ask({ fromRoutine: true })], cut());
    const told = resumed([ask()], cut(), { told: () => true });
    for (const plan of [routine, told]) {
      expect(plan).toEqual({ rows: [], resumes: [], settled: ["round"] });
    }
  });

  it("says a scheduled call it cannot resume was cut, without asking for it to be sent again", () => {
    const call = ask({ sendId: "calendar_standup_1" });
    for (const plan of [resumed([call], cut(), { owner: () => false }), resumed([call], cut({ planned: false, botIds: ["scout"], tries: { scout: 1 } }))]) {
      expect(plan.resumes).toEqual([]);
      expect(plan.rows).toEqual([expect.stringMatching(/during this scheduled call, so Scout did not finish it\. Some of it may already be done/)]);
      expect(plan.rows[0]).not.toMatch(/Send/);
    }
  });

  it.each([
    ["had not spoken again", ["scout", "rex"], undefined],
    ["was waiting behind another dog that had started", ["rex", "scout"], "rex"],
  ] as const)("still tells a cut dog to check first after a second restart, when it %s", (_case, botIds, first) => {
    const path = file();
    const next = resumed([ask()], cut({ botIds: [...botIds] })).resumes[0]!;
    const server = createChannelRounds(fileChannelRounds(path));
    server.open({ id: "again", groupId: "room", threadId: "room-thread", messageId: "ask", botIds: next.botIds, ...next.carried });
    if (first) server.speaking("again", first);
    const [left] = createChannelRounds(fileChannelRounds(path)).takeLeftovers();
    const second = resumed([ask()], { ...left!, planned: true });
    expect(second.resumes[0]!.prompts.get("scout")).toMatch(/Check the current state/);
    expect(second.resumes[0]!.carried.cut).toContainEqual({ botId: "scout", since: NOW - 40_000 });
  });

  it("forgets that a dog was cut once it has replied", () => {
    const path = file();
    const rounds = createChannelRounds(fileChannelRounds(path));
    rounds.open({ id: "a", groupId: "room", threadId: "t", messageId: "m", botIds: ["scout", "rex"], cut: [{ botId: "scout", since: 1 }] });
    rounds.speaking("a", "scout");
    rounds.replied("a", "scout");
    expect(rounds.waiting()).toEqual([expect.objectContaining({ botIds: ["rex"], cut: [], spoke: ["scout"] })]);
  });

  it("remembers the dogs that had replied, so a later mention does not ask them again", () => {
    const before = resumed([ask()], cut({ botIds: ["rex"], speaking: { botId: "rex", since: NOW - 30_000 }, spoke: ["scout"] }));
    expect(before.resumes[0]!.carried.spoke).toEqual(["scout"]);
    const justDone = resumed([ask(), said("scout", { turnTerminal: true })], cut());
    expect(justDone.resumes[0]!.carried.spoke).toEqual(["scout"]);
  });

  it("does not run a dog for a message the person sent again and it has since answered", () => {
    const path = [ask(), ask({ id: "again", at: NOW - 30_000 }), said("scout", { at: NOW - 10_000, turnTerminal: true })];
    const waiting = { speaking: undefined, planned: false };
    expect(resumed(path, cut(waiting)).resumes).toEqual([expect.objectContaining({ botIds: ["rex"] })]);
    expect(resumed(path, cut({ ...waiting, botIds: ["scout"] }))).toEqual({ rows: [], resumes: [], settled: ["round"] });
    expect(resumed(path, cut({ ...waiting, botIds: undefined })).resumes).toEqual([]);
    expect(resumed([ask(), ask({ id: "again", at: NOW - 30_000 })], cut(waiting)).resumes).toEqual([expect.objectContaining({ botIds: ["scout", "rex"] })]);
  });

  it("lets a dog finish one resumed channel before the next one asks for it", async () => {
    let finish = () => {};
    const first = new Promise<void>((resolve) => { finish = resolve; });
    const ahead: Array<Promise<unknown>> = [];
    const rounds = createChannelRounds({ read: () => [], write: () => {} });
    resumeChannelRounds({
      ...host([ask()]),
      resume: (input) => { ahead.push(input.turnsAhead); return ahead.length === 1 ? first : undefined; },
    }, rounds, [cut({ id: "standup", botIds: ["scout"] }), cut({ id: "retro", botIds: ["scout"], speaking: undefined }), cut({ id: "other", botIds: ["rex"], speaking: undefined })]);
    const free = [false, false, false];
    ahead.forEach((turn, index) => { void turn.then(() => { free[index] = true; }); });
    await new Promise((resolve) => setImmediate(resolve));
    expect(free).toEqual([true, false, true]);
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    expect(free).toEqual([true, true, true]);
  });
});
