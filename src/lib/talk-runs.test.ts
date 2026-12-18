import { describe, expect, it } from "vitest";
import { ACORN, askedOf, BIRCH, CEDAR, chatItems, DUNE, heardFrom, hiddenStep, said, talkOf } from "./talk-fixture";
import { foldTalk, settledParts, TALK_STARTS_AT, talkCount, talkDogs, talkNames } from "./talk-runs";

const kinds = (items: ReturnType<typeof chatItems>) => items.map((item) => (item.kind === "talk" ? `talk(${item.parts.map((part) => part.kind).join(",")})` : item.kind));

describe("a run of messages between dogs in the chat", () => {
  it("is one item once three lines or team blocks stand in a row, and keeps every message", () => {
    const messages = [heardFrom(ACORN, 1), askedOf(BIRCH, 2, "completed"), heardFrom(CEDAR, 3), heardFrom(ACORN, 4)];
    expect(kinds(chatItems(messages))).toEqual(["talk(exchange,team,exchange,exchange)"]);
    const talk = talkOf(messages);
    expect(talk.messages.map((message) => message.id)).toEqual(messages.map((message) => message.id));
    expect(talkCount(talk.parts)).toBe(4);
    expect(talkDogs(talk.parts).map((dog) => dog.name)).toEqual(["Acorn", "Birch", "Cedar"]);
  });

  it("leaves fewer than that as they were", () => {
    const messages = [heardFrom(ACORN, 1), askedOf(BIRCH, 2, "completed")].slice(0, TALK_STARTS_AT - 1);
    expect(kinds(chatItems(messages))).toEqual(["exchange", "team"]);
  });

  it("ends at anything the person can see, and starts again after it", () => {
    const messages = [heardFrom(ACORN, 1), heardFrom(BIRCH, 2), said("reply", 3), heardFrom(CEDAR, 4), heardFrom(DUNE, 5), heardFrom(ACORN, 6)];
    expect(kinds(chatItems(messages))).toEqual(["exchange", "exchange", "message", "talk(exchange,exchange,exchange)"]);
  });

  it("runs on across a step the chat does not show, and keeps that step", () => {
    const messages = [heardFrom(ACORN, 1), hiddenStep("step", 2), heardFrom(BIRCH, 3), heardFrom(CEDAR, 4)];
    const items = chatItems(messages);
    expect(items[0]!.kind).toBe("talk");
    expect(items.flatMap((item) => (item.kind === "message" ? [item.message.id] : item.kind === "run" ? item.messages.map((message) => message.id) : []))).toContain("step");
  });

  it("never takes in a send that failed", () => {
    const [first, second, third] = chatItems([heardFrom(ACORN, 1), heardFrom(BIRCH, 2)]).concat(chatItems([heardFrom(CEDAR, 3)]));
    if (second?.kind !== "exchange") throw new Error("expected a message line");
    const failed = { ...second, rows: second.rows.map((row) => ({ ...row, action: "failed" as const })) };
    expect(foldTalk([first!, failed, third!] as never).map((item) => item.kind)).toEqual(["exchange", "exchange", "exchange"]);
  });
});

describe("how much of a run stands as one line", () => {
  it("is all of it when every ask in it is done", () => {
    const messages = [askedOf(ACORN, 1, "completed"), heardFrom(BIRCH, 2), askedOf(CEDAR, 3, "completed")];
    expect(settledParts(talkOf(messages), messages, false)).toHaveLength(3);
  });

  it("stops before the first ask that is still working, waits its turn, needs the person or failed", () => {
    for (const status of ["running", "queued", "needs-you", "failed"] as const) {
      const messages = [heardFrom(ACORN, 1), heardFrom(BIRCH, 2), heardFrom(CEDAR, 3), askedOf(DUNE, 4, status), heardFrom(ACORN, 5)];
      expect(settledParts(talkOf(messages), messages, true).map((part) => part.kind), status).toEqual(["exchange", "exchange", "exchange"]);
    }
  });

  it("is none of it when fewer than three stand before that ask", () => {
    const messages = [heardFrom(ACORN, 1), askedOf(BIRCH, 2, "running"), heardFrom(CEDAR, 3)];
    expect(settledParts(talkOf(messages), messages, true)).toEqual([]);
  });
});

describe("the names on a run's line", () => {
  it("lists up to three dogs, then two and how many more", () => {
    expect(talkNames(["Acorn"])).toBe("Acorn");
    expect(talkNames(["Acorn", "Birch", "Cedar"])).toBe("Acorn, Birch, Cedar");
    expect(talkNames(["Acorn", "Birch", "Cedar", "Dune", "Elm"])).toBe("Acorn, Birch +3");
  });
});
