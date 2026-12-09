import { describe, expect, it } from "vitest";
import type { Message } from "@/state/store";
import { groupTranscript } from "./activity-runs";
import { turnFolds } from "./fold-line";
import { isLeftRunning, turnNotes } from "./left-running";
import { quietTranscriptItemShown } from "./quiet-lines";
import { stepRows } from "./work-panel-model";
import type { NativeRun } from "../../shared/native-runs";

const SENTENCE = "Claude Code has stopped, but some programs it started could not be confirmed closed and may still be running.";
let at = 1_000;
const row = (id: string, fields: Partial<Message>): Message => ({ id, role: "bot", kind: "text", at: (at += 1_000), ...fields });
const left = (id: string, turnId: string) => row(id, { kind: "activity", turnId, tool: { name: "Left programs running", ok: true, detail: SENTENCE, leftRunning: { engine: "Claude Code" } } });
const turn: Message[] = [
  row("u1", { role: "user", text: "Start the dev server and check the page" }),
  row("a1", { kind: "activity", turnId: "t1", tool: { name: "Bash", ok: true } }),
  row("a2", { kind: "activity", turnId: "t1", tool: { name: "Bash", ok: true } }),
  left("l1", "t1"),
  row("b1", { turnId: "t1", text: "The page loads.", turnTerminal: true }),
];
const shownInChat = (messages: Message[]) =>
  groupTranscript(messages).filter((item) => quietTranscriptItemShown(item, false)).flatMap((item) => item.kind === "message" ? [item.message.id] : []);

describe("programs an engine left running", () => {
  it("leave the chat: the row is not drawn, and an older home's notice still is", () => {
    expect(shownInChat(turn)).toEqual(["u1", "b1"]);
    const older = row("n1", { kind: "activity", tool: { name: `notice: ${SENTENCE}`, ok: true } });
    expect(isLeftRunning(older)).toBe(false);
    expect(shownInChat([...turn, older])).toContain("n1");
  });

  it("do not count as a thing the dog tried in the turn's line", () => {
    expect(turnFolds(turn, []).get("b1")).toMatchObject({ sentence: "Tried 2 things" });
  });

  it("are a step of their own turn one tap down, named by the home, with the sentence as its page", () => {
    expect(turnNotes(turn, "t1")).toEqual([{ id: "l1", title: "Left programs running", text: SENTENCE, at: turn[3]!.at }]);
    expect(turnNotes(turn, "t2")).toEqual([]);
    expect(turnNotes(turn, undefined)).toEqual([]);
    const run = { id: "r1", botId: "b", threadId: "th", turnId: "t1", provider: "claudeAgent", revision: 1, startedAt: turn[0]!.at, endedAt: turn[4]!.at, state: "done", observation: "ended", actors: [{ id: "parent", kind: "parent", label: "Dog", state: "done", startedAt: turn[0]!.at }], activityCount: 2, failureCount: 0, limitations: [], nativeActivity: true } as unknown as NativeRun;
    const activities = [
      { id: "s1", actorId: "parent", kind: "tool" as const, label: "Bash", state: "done" as const, startedAt: turn[1]!.at, subject: "Start the dev server" },
      { id: "s2", actorId: "parent", kind: "tool" as const, label: "Bash", state: "done" as const, startedAt: turn[2]!.at, subject: "Check the page" },
    ];
    const { rows } = stepRows(run, activities, turn[4]!.at, null, turnNotes(turn, "t1"));
    expect(rows.map((step) => [step.id, step.label, step.glyph, step.failed])).toEqual([
      ["l1", "Left programs running", "play", false],
      ["s2", "Checked the page", "play", false],
      ["s1", "Started the dev server", "play", false],
    ]);
  });
});
