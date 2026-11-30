import { describe, expect, it } from "vitest";
import { SharedNeeds, sharedCredentialText } from "./shared-needs.ts";

const painter = { botId: "dog-a", threadId: "chat-a", ref: "card-a", dogName: "Painter" };
const open = () => true;

describe("one card per need across dogs", () => {
  it("points a second chat at the open card and never at its own", () => {
    const needs = new SharedNeeds();
    needs.opened("openai", painter);
    expect(needs.cardFor("openai", "chat-b", open)).toEqual(painter);
    expect(needs.cardFor("openai", "chat-a", open)).toBeNull();
    expect(needs.cardFor("xai", "chat-b", open)).toBeNull();
  });

  it("forgets a card that is no longer open, so the next dog gets its own", () => {
    const needs = new SharedNeeds();
    needs.opened("openai", painter);
    expect(needs.cardFor("openai", "chat-b", () => false)).toBeNull();
    expect(needs.cardFor("openai", "chat-b", open)).toBeNull();
  });

  it("hands back every waiting dog once, when that card is answered", () => {
    const needs = new SharedNeeds();
    needs.opened("openai", painter);
    expect(needs.wait("openai", { botId: "dog-b", threadId: "chat-b", ref: "line-b" })).toBe(true);
    expect(needs.wait("openai", { botId: "dog-b", threadId: "chat-b", ref: "line-b2" })).toBe(true);
    expect(needs.wait("openai", { botId: "dog-c", threadId: "chat-c", ref: "line-c" })).toBe(true);
    expect(needs.wait("openai", { botId: "dog-a", threadId: "chat-a", ref: "line-a" })).toBe(false);
    expect(needs.settled("openai", "chat-a", "other-card")).toEqual([]);
    expect(needs.settled("openai", "chat-a", "card-a")).toEqual([
      { botId: "dog-b", threadId: "chat-b", ref: "line-b2" },
      { botId: "dog-c", threadId: "chat-c", ref: "line-c" },
    ]);
    expect(needs.settled("openai", "chat-a", "card-a")).toEqual([]);
  });

  it("keeps the waiting dogs when the same dog replaces its card with a newer one", () => {
    const needs = new SharedNeeds();
    needs.opened("openai", painter);
    needs.wait("openai", { botId: "dog-b", threadId: "chat-b", ref: "line-b" });
    needs.opened("openai", { ...painter, ref: "card-a2" });
    expect(needs.settled("openai", "chat-a", "card-a2")).toEqual([{ botId: "dog-b", threadId: "chat-b", ref: "line-b" }]);
  });

  it("tells the dog plainly that the person was not asked again", () => {
    expect(sharedCredentialText("OpenAI API key", "Painter")).toBe(
      "OpenAI API key is already asked for on a card in Painter's chat, so the person was not asked again. Carry on with work that does not need it, or end this turn; later.dog wakes you here when it is saved or declined. Never ask for it in chat.",
    );
  });
});
