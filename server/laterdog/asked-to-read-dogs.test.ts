import { describe, expect, it } from "vitest";
import { askedToRead, namesDog, personLine, personWordsSince, roomRoundWords, UNASKED_CROSS_DOG_READ } from "./asked-to-read-dogs.ts";

const wow = { id: "dog-wow", name: "WoW" };
const proxy = { id: "dog-proxy", name: "nextdoor proxy" };
const linda = { id: "dog-linda", name: "Linda P (TASK tester)" };

describe("a dog reads another dog's chats only when the person asked", () => {
  it("refuses the reads the owner saw happen unasked", () => {
    expect(askedToRead(["thoughts on this  <attached-file path=\"/data/x.txt\" name=\"Pasted text.txt\" />"], [wow])).toBe(false);
    expect(askedToRead(["thoughts on this"], "all")).toBe(false);
    expect(askedToRead(["are u sure"], [proxy])).toBe(false);
    expect(askedToRead(["hi"], "all")).toBe(false);
    expect(askedToRead(["coord post results"], "all")).toBe(false);
    expect(askedToRead(["we set up all the data stuff right? like with clef/clairic?"], "all")).toBe(false);
  });

  it("lets a dog look at a dog the person named, with or without @", () => {
    expect(askedToRead(["i actually wanna proceed with @Zephyr can u see it?"], [{ id: "dog-z", name: "Zephyr" }])).toBe(true);
    expect(askedToRead(["check what wow found about the addon"], [wow])).toBe(true);
    expect(askedToRead(["ask the nextdoor proxy dog what it got"], [proxy])).toBe(true);
    expect(askedToRead(["what did Linda P say?"], [linda])).toBe(true);
    expect(askedToRead(["see what nextdoor found"], [proxy])).toBe(false);
    expect(askedToRead(["see what proxy found"], [proxy])).toBe(false);
  });

  it("lets a dog search every dog only when the person asked about their dogs", () => {
    expect(askedToRead(["what did my dogs get done today?"], "all")).toBe(true);
    expect(askedToRead(["check with the other dogs first"], "all")).toBe(true);
    expect(askedToRead(["has any dog looked at this?"], "all")).toBe(true);
    expect(askedToRead(["ask your teammates"], "all")).toBe(true);
    expect(askedToRead(["what did my dogs find?"], [wow])).toBe(true);
    expect(askedToRead(["what did @WoW find?"], "all")).toBe(false);
    expect(askedToRead(["the hotdogsite is down"], "all")).toBe(false);
  });

  it("matches a dog's name only as a whole word", () => {
    expect(namesDog("wowza that is cool", wow)).toBe(false);
    expect(namesDog("WoW, what level are we?", wow)).toBe(true);
    expect(namesDog("look at dog-wow", wow)).toBe(true);
    expect(namesDog("", wow)).toBe(false);
  });

  it("counts only the person's own words from the turn's request on", () => {
    const path = [
      { id: "old", role: "user", kind: "text", text: "earlier: look at WoW's chat" },
      { id: "reply", role: "bot", kind: "text", text: "Done. WoW found the addon." },
      { id: "ask", role: "user", kind: "text", text: "thoughts on this" },
      { id: "tool", role: "bot", kind: "activity", text: "WoW" },
      { id: "peer", role: "user", kind: "text", text: "From WoW: here is my chat", peerAsk: { botId: "dog-wow", name: "WoW" } },
      { id: "room", role: "user", kind: "text", text: "WoW asks", roomRequest: { id: "r", phase: "request" } },
      { id: "posted", role: "user", kind: "text", text: "WoW webhook", webhookPost: true },
      { id: "theirs", role: "user", kind: "text", text: "a routine someone else made names WoW", ownersRoutine: false },
      { id: "steer", role: "user", kind: "text", text: "also compare with the WoW dog", steered: true },
    ];
    expect(personWordsSince(path, "ask")).toEqual(["thoughts on this", "also compare with the WoW dog"]);
    expect(askedToRead(personWordsSince(path.slice(0, 8), "ask"), [wow])).toBe(false);
    expect(askedToRead(personWordsSince(path, "ask"), [wow])).toBe(true);
    expect(personWordsSince(path, undefined)).toEqual([]);
    expect(personWordsSince(path, "card-not-saved")).toEqual([]);
  });

  it("in a group chat, counts the person's words only for a round the person started", () => {
    const person = (id: string, text: string) => ({ id, role: "user", kind: "text", text });
    const reply = (id: string, text: string) => ({ id, role: "bot", kind: "text", text, from: { botId: "dog-a" } });
    const dogAsks = (id: string, text: string) => ({ id, role: "bot", kind: "text", text, from: { botId: "dog-a" }, roomRequest: { phase: "request" } });
    expect(roomRoundWords([person("1", "old: look at WoW"), reply("2", "ok"), person("3", "@Rook what did WoW find?"), person("4", "and the addon list"), reply("5", "Rook: on it")]))
      .toEqual(["@Rook what did WoW find?", "and the addon list"]);
    expect(roomRoundWords([person("1", "@Rook what did WoW find?"), reply("2", "Rook: on it"), dogAsks("3", "@Pane check the build")])).toEqual([]);
    expect(roomRoundWords([dogAsks("1", "@Pane look at WoW"), reply("2", "done")])).toEqual([]);
    expect(roomRoundWords([])).toEqual([]);
  });

  it("counts the owner's own routine as the owner's words", () => {
    expect(personLine({ id: "r", role: "user", kind: "text", text: "each morning, sum up what my dogs did", ownersRoutine: true })).toBe(true);
    expect(personLine({ id: "s", role: "bot", kind: "routine.run", text: "Morning summary" })).toBe(false);
  });

  it("tells the dog what to use instead", () => {
    expect(UNASKED_CROSS_DOG_READ).toContain("only when the person's message asks you to");
    expect(UNASKED_CROSS_DOG_READ).toContain("your own memory and your own past chats");
  });
});
