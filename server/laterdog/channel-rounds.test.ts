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

function resumed(path: WireMessage[], round: ChannelRound, overrides: Partial<ChannelRoundHost> = {}) {
  const rows: Array<Omit<WireMessage, "id" | "at">> = [];
  const resumes: ChannelResume[] = [];
  const settled: string[] = [];
  const rounds = { ...createChannelRounds({ read: () => [], write: () => {} }), settle: (id: string) => { settled.push(id); } };
  resumeChannelRounds({
    members: () => [{ botId: "scout", name: "Scout", color: "blue" }, { botId: "rex", name: "Rex", color: "green" }],
    path: () => path,
    owner: () => true,
    routine: () => false,
    told: () => false,
    runsAgain: () => false,
    carriesOnAfterLimit: () => false,
    append: (_threadId, message) => { rows.push(message); return { ...message, id: `row-${rows.length}`, at: NOW }; },
    resume: (input) => { resumes.push(input); },
    now: () => NOW,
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
    rounds.replied("a", "scout", ["pip"]);
    rounds.speaking("a", "rex");
    stopping = true;
    rounds.markPlanned();
    rounds.replied("a", "rex");
    rounds.close("a");

    const next = createChannelRounds(fileChannelRounds(path));
    expect(next.cutByPlannedStop("t")).toBe(true);
    expect(next.takeLeftovers()).toEqual([{ id: "a", groupId: "room", threadId: "t", messageId: "m", botIds: ["rex", "pip"], speaking: { botId: "rex", since: 5 }, planned: true }]);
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
});

describe("picking a channel message up after a restart", () => {
  it("tells the dog whose reply was cut to check first, and lets the next dog just reply", () => {
    const { rows, resumes, settled } = resumed([ask(), said("scout", { text: "Looking now." })], cut());
    expect(rows).toEqual(["recovery: later.dog restarted while Scout was working on this, so Scout is picking it up again."]);
    expect(resumes).toEqual([expect.objectContaining({ groupId: "room", threadId: "room-thread", botIds: ["scout", "rex"], tries: 1 })]);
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
    expect(resumed([ask()], cut({ planned: false, tries: 1 })).rows[0]).toMatch(/restarted again before Scout/);
    for (const plan of [resumed([ask()], cut(), { owner: () => false }), resumed([ask()], cut({ planned: false, tries: 1 }))]) {
      expect(plan.resumes).toEqual([]);
    }
  });

  it("says why when the round cannot start", () => {
    const { rows } = resumed([ask()], cut(), { resume: () => { throw new Error("no such room task"); } });
    expect(rows.at(-1)).toMatch(/could not pick it up again: no such room task/);
  });

  it("leaves a calendar call, a routine and a thread already told about without another line", () => {
    const calendar = resumed([ask({ sendId: "calendar_standup_1" })], cut(), { owner: () => false });
    const routine = resumed([ask({ fromRoutine: true })], cut());
    const told = resumed([ask()], cut(), { told: () => true });
    for (const plan of [calendar, routine, told]) {
      expect(plan).toEqual({ rows: [], resumes: [], settled: ["round"] });
    }
  });
});
