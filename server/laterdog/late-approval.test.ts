import { describe, expect, it, vi } from "vitest";
import type { OptionCardData } from "../../shared/wire.ts";
import type { Message } from "../store.ts";
import { callDigest, cardDetail } from "./approval-digest.ts";
import { answerLate, CARRIED_NOTE, carriesAcrossRestart, carryOpenApprovals, LATE_ALLOW_MS, LateDecisions, lateDecisionPrompt, type LateHost } from "./late-approval.ts";

const bash = (command: string) => callDigest("Bash", { command })!;

const card = (extra: Partial<OptionCardData> = {}): OptionCardData => ({
  title: "Approval needed", subtitle: "rm -rf build", options: ["Allow", "Deny"], requestId: "r1", requestType: "permission", tool: "Bash", callDigest: bash("rm -rf build"), ...extra,
});

function host(found: OptionCardData | undefined, start: LateHost["start"] = async () => undefined) {
  const patches: Array<Partial<Message>> = [];
  const decided: unknown[] = [];
  const failed: string[] = [];
  const started: string[] = [];
  const h: LateHost = {
    card: () => (found ? { id: "m1", card: found } : undefined),
    dog: () => ({ botId: "b1", name: "Olive" }),
    source: () => "u1",
    patch: (_threadId, _messageId, patch) => patches.push(patch),
    start: async (botId, threadId, prompt, requestMessageId) => {
      started.push(`${botId} ${threadId} ${requestMessageId}\n${prompt}`);
      return await start(botId, threadId, prompt, requestMessageId);
    },
    decided: (row) => decided.push(row),
    failed: (_threadId, line) => failed.push(line),
  };
  return { h, patches, decided, failed, started };
}

describe("a card left open by a restart", () => {
  it("is carried only when it is an unanswered permission card", () => {
    expect(carriesAcrossRestart(card())).toBe(true);
    expect(carriesAcrossRestart(card({ answered: "allow" }))).toBe(false);
    expect(carriesAcrossRestart(card({ expired: true }))).toBe(false);
    expect(carriesAcrossRestart(card({ dismissed: true }))).toBe(false);
    expect(carriesAcrossRestart(card({ requestType: "question" }))).toBe(false);
    expect(carriesAcrossRestart(card({ requestId: undefined }))).toBe(false);
  });

  it("stays answerable at boot with a note, while cards of chats without a dog are left to expire", () => {
    const decisions = new LateDecisions();
    const patched: Array<[string, Partial<Message>]> = [];
    const cards = [
      { threadId: "t1", message: { id: "m1", role: "bot", kind: "options", at: 1, card: card() } as Message },
      { threadId: "room", message: { id: "m2", role: "bot", kind: "options", at: 1, card: card({ requestId: "r2" }) } as Message },
    ];
    const count = carryOpenApprovals({ cards: () => cards, owns: (threadId) => threadId === "t1", patch: (threadId, _id, patch) => patched.push([threadId, patch]) }, decisions);
    expect(count).toBe(1);
    expect(patched).toEqual([["t1", { card: { ...card(), held: CARRIED_NOTE, heldCode: undefined } }]]);
    expect(patched[0]![1].card?.options).toEqual(["Allow", "Deny"]);
    expect(decisions.carries("t1", "r1")).toBe(true);
    expect(decisions.carries("room", "r2")).toBe(false);
  });

  it("wakes the dog with the person's Allow and lets the same step through once without a second card", async () => {
    const decisions = new LateDecisions();
    decisions.carry("t1", "r1");
    const { h, patches, decided, started } = host(card());
    expect(answerLate(h, decisions, "t1", "r1", "allow")).toBe("allowed-once");
    await vi.waitFor(() => expect(started).toHaveLength(1));
    expect(started[0]).toContain("b1 t1 u1");
    expect(started[0]).toContain("They allowed it.");
    expect(started[0]).toContain("rm -rf build");
    expect(patches[0]?.card).toMatchObject({ answered: "allow", held: undefined });
    expect(decided).toEqual([{ threadId: "t1", requestId: "r1", botId: "b1", botName: "Olive", tool: "Bash", summary: "rm -rf build", allowed: true }]);
    expect(decisions.takeAllow("t1", "Bash", bash("rm -rf other"))).toBe(false);
    expect(decisions.takeAllow("t1", "Write", bash("rm -rf build"))).toBe(false);
    expect(decisions.takeAllow("t1", "Bash", bash("rm -rf build"))).toBe(true);
    expect(decisions.takeAllow("t1", "Bash", bash("rm -rf build"))).toBe(false);
    expect(answerLate(h, decisions, "t1", "r1", "allow")).toBeNull();
  });

  it("never lets a yes reach a different command that reads the same at the start", () => {
    const start = "x".repeat(900);
    const shown = `${start}; keep the files`;
    const other = `${start}; remove the files`;
    const decisions = new LateDecisions();
    decisions.carry("t1", "r1");
    answerLate(host(card({ subtitle: cardDetail(shown), callDigest: bash(shown) })).h, decisions, "t1", "r1", "allow");
    expect(decisions.takeAllow("t1", "Bash", bash(other))).toBe(false);
    expect(decisions.takeAllow("t1", "Bash", bash(shown))).toBe(true);
    expect(cardDetail(shown)).not.toBe(cardDetail(other));
    expect(cardDetail(shown).endsWith("; keep the files")).toBe(true);
  });

  it("grants nothing for a card that never held the whole call", () => {
    const decisions = new LateDecisions();
    decisions.carry("t1", "r1");
    answerLate(host(card({ callDigest: undefined })).h, decisions, "t1", "r1", "allow");
    expect(decisions.takeAllow("t1", "Bash", undefined)).toBe(false);
    expect(decisions.takeAllow("t1", "Bash", bash("rm -rf build"))).toBe(false);
  });

  it("wakes the dog with a Deny and grants nothing", async () => {
    const decisions = new LateDecisions();
    decisions.carry("t1", "r1");
    const { h, started, patches } = host(card());
    expect(answerLate(h, decisions, "t1", "r1", "deny")).toBe("rejected");
    await vi.waitFor(() => expect(started).toHaveLength(1));
    expect(started[0]).toContain("They did not allow it.");
    expect(patches[0]?.card?.answered).toBe("deny");
    expect(decisions.takeAllow("t1", "Bash", bash("rm -rf build"))).toBe(false);
  });

  it("leaves cards from this run, questions and unknown requests to the usual path", () => {
    const decisions = new LateDecisions();
    expect(answerLate(host(card()).h, decisions, "t1", "r1", "allow")).toBeNull();
    decisions.carry("t1", "r1");
    expect(answerLate(host(card()).h, decisions, "t1", "r1", "answer")).toBeNull();
    expect(answerLate(host(undefined).h, decisions, "t1", "r1", "allow")).toBeNull();
  });

  it("says so in the chat when the dog cannot start again", async () => {
    const decisions = new LateDecisions();
    decisions.carry("t1", "r1");
    const { h, failed } = host(card(), async () => { throw new Error("the dog is busy."); });
    answerLate(h, decisions, "t1", "r1", "allow");
    await vi.waitFor(() => expect(failed).toEqual(["Olive could not carry on after your answer: the dog is busy. Send a message to carry on."]));
  });

  it("forgets an Allow after half an hour", () => {
    let now = 0;
    const decisions = new LateDecisions(() => now);
    decisions.carry("t1", "r1");
    answerLate(host(card()).h, decisions, "t1", "r1", "allow");
    now = LATE_ALLOW_MS + 1;
    expect(decisions.takeAllow("t1", "Bash", bash("rm -rf build"))).toBe(false);
  });

  it("tells the dog the note comes from later.dog and what the card said", () => {
    const prompt = lateDecisionPrompt({ title: "Approval needed", subtitle: "rm -rf build", tool: "Bash" }, true);
    expect(prompt).toContain("not typed by the person");
    expect(prompt).toContain("Approval needed\nrm -rf build");
  });
});
