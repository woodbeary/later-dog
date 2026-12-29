import { describe, expect, it } from "vitest";

import { addressedTo, OwedReplies, replyAfter, teammateName } from "./owed-replies.ts";

const said = (id: string, role: string, text: string, turnId = "turn-1", extra: { kind?: string; peerAsk?: boolean } = {}) => ({ id, role, text, turnId, kind: "text", ...extra });

const owing = (...requests: [requestId: string, from: string][]) => {
  const replies = new OwedReplies();
  const got: [string, string, boolean][] = [];
  for (const [requestId, from] of requests) replies.add({ requestId, threadId: "thread", from, answer: (text, addressed) => got.push([requestId, text, addressed]) });
  return { replies, got };
};

describe("a message addressed to the dog that asked", () => {
  it("is the answer without the address", () => {
    expect(addressedTo("@nextdoor biz here are the files", "nextdoor biz")).toBe("here are the files");
    expect(addressedTo("**@Nextdoor Biz**: **3 files** are ready", "nextdoor biz")).toBe("**3 files** are ready");
    expect(addressedTo("@biz,\nThe list is on a branch", "biz")).toBe("The list is on a branch");
    expect(addressedTo("**@biz:** done", "biz")).toBe("done");
    expect(addressedTo("@biz - here it is", "biz")).toBe("here it is");
  });

  it("keeps the dashes the answer itself starts with", () => {
    expect(addressedTo("@biz\n\n- one\n- two", "biz")).toBe("- one\n- two");
    expect(addressedTo("@biz -3.2% week over week", "biz")).toBe("-3.2% week over week");
    expect(addressedTo("@biz --force is what it needs", "biz")).toBe("--force is what it needs");
  });

  it("is not a mention further in, a longer name, or a bare address", () => {
    expect(addressedTo("I will tell @biz later", "biz")).toBeUndefined();
    expect(addressedTo("@bizarre results", "biz")).toBeUndefined();
    expect(addressedTo("@biz-ops passed", "biz")).toBeUndefined();
    expect(addressedTo("@biz", "biz")).toBeUndefined();
  });

  it("goes by the name the dog was shown", () => {
    expect(teammateName("Ops]\n[x")).toBe("Ops x");
    expect(teammateName(" ] ")).toBe("A teammate");
    expect(addressedTo("@C++ (dev) done", "C++ (dev)")).toBe("done");
  });
});

describe("what a dog said after reading a question", () => {
  const messages = [said("m1", "bot", "Pulling the loans"), said("m2", "bot", "Here are the listings"), said("m3", "bot", "Ran a command", "turn-1", { kind: "activity" })];

  it("is its last words of that turn", () => {
    expect(replyAfter(messages, "m1", "turn-1")).toBe("Here are the listings");
  });

  it("is nothing when it has said nothing since, or in another turn", () => {
    expect(replyAfter(messages, "m2", "turn-1")).toBeUndefined();
    expect(replyAfter(messages, "m1", "turn-2")).toBeUndefined();
    expect(replyAfter(messages, "gone", "turn-1")).toBeUndefined();
  });

  it("is not taken once the person has written, but a teammate writing is no bar", () => {
    expect(replyAfter([...messages, said("m4", "user", "how far are you?"), said("m5", "bot", "Half way")], "m1", "turn-1")).toBeUndefined();
    expect(replyAfter([...messages, said("m4", "user", "and the files?", "turn-1", { peerAsk: true })], "m1", "turn-1")).toBe("Here are the listings");
  });
});

describe("owed replies", () => {
  it("delivers an addressed message once, to the dog it names", () => {
    const { replies, got } = owing(["q1", "biz"], ["q2", "ops"]);
    replies.said("thread", "Checking my own work");
    replies.said("other", "@biz not this chat");
    replies.said("thread", "@ops the build passed");
    replies.said("thread", "@ops and again");
    expect(got).toEqual([["q2", "the build passed", true]]);
  });

  it("goes to the longer of two names that start alike", () => {
    const { replies, got } = owing(["q1", "Biz"], ["q2", "Biz 2"]);
    replies.said("thread", "@Biz 2 the export is ready");
    expect(got).toEqual([["q2", "the export is ready", true]]);
  });

  it("answers the oldest of two questions from one dog first", () => {
    const { replies, got } = owing(["q1", "biz"], ["q2", "biz"]);
    replies.said("thread", "@biz first");
    replies.said("thread", "@biz second");
    expect(got.map(([id]) => id)).toEqual(["q1", "q2"]);
  });

  it("takes nothing unaddressed until the question has been read", () => {
    const { replies, got } = owing(["q1", "biz"]);
    replies.replied("thread", undefined, () => "written before it was read");
    expect(got).toEqual([]);
  });

  it("takes the words after the read when the turn goes on", () => {
    const { replies, got } = owing(["q1", "biz"]);
    replies.read("q1", "m1", 100);
    replies.read("q1", "m9", 900);
    replies.replied("thread", 50, (after) => (after === "m1" ? "Here they are" : undefined));
    replies.replied("thread", undefined, () => "something later");
    expect(got).toEqual([["q1", "Here they are", false]]);
  });

  it("waits while a helper started since the read still has to report", () => {
    const { replies, got } = owing(["q1", "biz"]);
    replies.read("q1", "m1", 100);
    replies.replied("thread", 101, () => "Started a helper for that");
    expect(got).toEqual([]);
    replies.replied("thread", undefined, () => "The helper found 40");
    expect(got).toEqual([["q1", "The helper found 40", false]]);
  });

  it("counts a helper started in the same millisecond as the read as older than it", () => {
    const { replies, got } = owing(["q1", "biz"]);
    replies.read("q1", "m1", 100);
    replies.replied("thread", 100, () => "Here they are");
    expect(got).toEqual([["q1", "Here they are", false]]);
  });

  it("never hands one dog words addressed to another that asked, and does not reach back past them", () => {
    const { replies, got } = owing(["q1", "biz"], ["q2", "ops"]);
    replies.read("q1", "m1", 100);
    replies.read("q2", "m1", 100);
    replies.said("thread", "@biz here");
    replies.replied("thread", undefined, () => "@biz here");
    replies.turnEnded("thread");
    replies.replied("thread", undefined, () => "@biz here");
    expect(got).toEqual([["q1", "here", true]]);
    replies.replied("thread", undefined, () => "The build passed");
    expect(got).toEqual([["q1", "here", true], ["q2", "The build passed", false]]);
  });

  it("keeps words for an answered dog with a longer name away from a shorter one", () => {
    const { replies, got } = owing(["q1", "Biz"], ["q2", "Biz 2"]);
    replies.said("thread", "@Biz 2 the export is ready");
    replies.said("thread", "@Biz 2 one more thing");
    expect(got).toEqual([["q2", "the export is ready", true]]);
  });

  it("finds a dog whose name has since changed only in its capitals", () => {
    const { replies, got } = owing(["q1", "biz"]);
    replies.drop("q1");
    replies.add({ requestId: "q2", threadId: "thread", from: "Biz", answer: (text, addressed) => got.push(["q2", text, addressed]) });
    replies.said("thread", "@Biz here");
    expect(got).toEqual([["q2", "here", true]]);
  });

  it("does not guess between two waiting dogs, or right after an addressed answer", () => {
    const { replies, got } = owing(["q1", "biz"], ["q2", "ops"]);
    replies.read("q1", "m1", 100);
    replies.read("q2", "m1", 100);
    replies.replied("thread", undefined, () => "Done");
    expect(got).toEqual([]);
    replies.said("thread", "@biz here");
    replies.replied("thread", undefined, () => "Sent biz the listings");
    expect(got).toEqual([["q1", "here", true]]);
    replies.replied("thread", undefined, () => "Ops: the build passed");
    expect(got.map(([id]) => id)).toEqual(["q1", "q2"]);
  });
});
