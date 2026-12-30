import { describe, expect, it } from "vitest";
import { APPROVAL_MODES } from "../../shared/approval-mode.ts";
import { DEFAULT_ROOM_TURN_TIMEOUT_MINUTES } from "../config.ts";
import {
  LONG_WORK_TURN_MINUTES, autoContinuedLine, endsSentWork, onePerTeammate, handoffRunNote, ownerAutoWork, ownersWork, roomHandoffResult, roomTurnMinutes,
  runsUnattended, stalledTurnOutcome, stoppedWorkLine, timedOutAgain, turnStallDetail,
} from "./long-work.ts";
import { STOPPED_HELPERS_NOTE, tellsToResumeHelpers } from "./resume-helpers.ts";

const owner = { sharedWorkspace: false, guestDriven: false };

describe("whose work runs long", () => {
  it("is only the owner's dogs that work without asking: Auto-review off, or full access; never a guest's or a shared workspace's", () => {
    expect(APPROVAL_MODES.filter((mode) => runsUnattended(mode, false))).toEqual(["auto", "full"]);
    expect(APPROVAL_MODES.filter((mode) => runsUnattended(mode, true))).toEqual(["full"]);
    expect(ownerAutoWork(owner, "auto", false)).toBe(true);
    expect(ownerAutoWork(owner, "auto", true)).toBe(false);
    expect(ownerAutoWork(owner, "full", true)).toBe(true);
    expect(ownerAutoWork(owner, "ask", false)).toBe(false);
    expect(ownerAutoWork(owner, "edits", false)).toBe(false);
    expect(ownerAutoWork({ ...owner, guestDriven: true }, "auto", false)).toBe(false);
    expect(ownerAutoWork({ ...owner, sharedWorkspace: true }, "full", false)).toBe(false);
    expect(ownersWork(owner)).toBe(true);
    expect(ownersWork({ sharedWorkspace: true, guestDriven: false })).toBe(false);
  });
});

describe("room and handoff turn deadline", () => {
  it("gives the owner's auto dogs four hours instead of five minutes", () => {
    expect(DEFAULT_ROOM_TURN_TIMEOUT_MINUTES).toBe(5);
    expect(LONG_WORK_TURN_MINUTES).toBe(240);
    expect(roomTurnMinutes({ configured: 5, override: undefined, longWork: true })).toBe(240);
    expect(roomTurnMinutes({ configured: 5, override: null, longWork: true })).toBe(240);
    expect(roomTurnMinutes({ configured: 600, override: undefined, longWork: true })).toBe(600);
  });
  it("keeps the configured deadline for everyone else and respects a conversation's own limit", () => {
    expect(roomTurnMinutes({ configured: 5, override: undefined, longWork: false })).toBe(5);
    expect(roomTurnMinutes({ configured: 5, override: 30, longWork: true })).toBe(30);
    expect(roomTurnMinutes({ configured: 5, override: 30, longWork: false })).toBe(30);
    expect(roomTurnMinutes({ configured: 5, override: 0, longWork: false })).toBe(5);
  });
});

describe("timeouts are timeouts", () => {
  it("marks a timed-out or stalled room turn as a timeout so it is tried again, in words that never blame the person", () => {
    const timedOut = roomHandoffResult({ outcome: "timed_out" }, "Builder");
    expect(timedOut).toEqual({ ok: false, text: "Builder's turn ran out of time.", timedOut: true });
    expect(roomHandoffResult({ outcome: "stalled" }, "Builder")).toMatchObject({ ok: false, timedOut: true });
    expect(roomHandoffResult({ outcome: "settled", replyText: "done" }, "Builder")).toEqual({ ok: true, text: "done" });
    expect(roomHandoffResult({ outcome: "provider_failed", stopReason: "quota" }, "Builder")).toEqual({ ok: false, text: "quota" });
    expect(roomHandoffResult({}, "Builder")).toEqual({ ok: false, text: "The addressed agent could not run" });
    expect(stalledTurnOutcome("no activity")).toEqual({ ok: false, text: "no activity", timedOut: true });
    expect(timedOutAgain("Builder's turn ran out of time.")).toBe("Builder's turn ran out of time. It was tried again and ran out of time again.");
    expect(timedOutAgain("")).toBe("It was tried again and ran out of time again.");
  });
  it("never tells a timed-out dog that the person stopped it", () => {
    for (const end of ["idle", "capped", "timeout", "ceiling"] as const) {
      expect(stoppedWorkLine(end)).toBe("This work ran out of time. Automatic continuation is cancelled.");
    }
    expect(stoppedWorkLine("restart")).not.toMatch(/you stopped|user/i);
    expect(stoppedWorkLine("api")).toBe("A local tool on this Mac stopped this work. Automatic continuation is cancelled.");
    expect(stoppedWorkLine("person")).toBe("You stopped this work. Automatic continuation is cancelled.");
    expect(stoppedWorkLine(undefined)).toBe("You stopped this work. Automatic continuation is cancelled.");
  });
  it("tells a retried or restarted dog to check what is done before carrying on", () => {
    expect(handoffRunNote({})).toBe("");
    expect(handoffRunNote({ retried: true })).toContain("ran out of time");
    expect(handoffRunNote({ restarted: true, retried: true })).toContain("later.dog restarted");
    expect(handoffRunNote({ restarted: false })).toContain("later.dog restarted");
    expect(handoffRunNote({ cutMidTurn: true })).toContain("later.dog restarted");
  });
  it("names the helpers a restart stopped, and asks for the result without repeating what went out", () => {
    const note = handoffRunNote({ restarted: true, retried: true, cutHelpers: ["Count the boxes", "Read\nthe  log"] });
    expect(note).toContain('later.dog restarted while you were working on this and stopped the helpers it was using: "Count the boxes", "Read the log".');
    expect(note).toContain(STOPPED_HELPERS_NOTE);
    expect(note).toContain("Whoever asked has not received the result yet, so finish with it.");
    expect(note).toContain("Do not repeat outside actions or messages already sent with a tool.");
    expect(note).not.toMatch(/do not (reply|answer)/i);
    expect(tellsToResumeHelpers(note)).toBe(true);
    expect(handoffRunNote({ cutHelpers: ["Count the boxes"] })).toContain("Count the boxes");
    expect(handoffRunNote({ cutHelpers: [] })).toBe("");
  });
  it("says why the watchdog stopped a turn", () => {
    const turn = { threadId: "t", botId: "b", startedAt: 0, lastEventAt: 0, waitingOnHuman: false, waitingOnComputer: false, waitingOnHelpers: false };
    expect(turnStallDetail(turn, 20 * 60_000, false)).toBe("no activity for 20 minutes — the turn was stopped");
    expect(turnStallDetail({ ...turn, toolsRunning: new Map([["bash", 0]]) }, 20 * 60_000, true)).toBe("A tool kept running past its time limit, so the turn was stopped");
    expect(turnStallDetail({ ...turn, waitingOnHelpers: true }, 20 * 60_000, false)).toBe("A side job ran longer than one may, so later.dog stopped the turn. Send a message to carry on.");
  });
});

describe("plain line after an automatic continue", () => {
  it("says how long nothing moved", () => {
    expect(autoContinuedLine("idle", 20 * 60_000)).toBe("notice: Nothing moved for 20 minutes, so later.dog picked the work back up.");
  });
});

describe("a dog's turn ending without anyone stopping it", () => {
  it("leaves the work it sent to other dogs queued; only a stop with a reason ends it", () => {
    expect(endsSentWork(undefined)).toBe(false);
    expect(endsSentWork({})).toBe(false);
    expect(endsSentWork({ by: "person" })).toBe(true);
    expect(endsSentWork({ by: "idle" })).toBe(true);
    expect(endsSentWork({ endSentWork: true })).toBe(true);
  });

  it("posts one Stopped here per teammate chat, not one per request", () => {
    const running = [{ botId: "patch", threadId: "p", id: "1" }, { botId: "patch", threadId: "p", id: "2" }, { botId: "task", threadId: "t", id: "3" }];
    expect(onePerTeammate(running).map(node => node.id)).toEqual(["1", "3"]);
  });
});
