import { describe, expect, it } from "vitest";

import { updatesByChat } from "./parked-updates.ts";

type Entry = { botId: string; threadId: string; messageId: string; prompt: string };

const update = (botId: string, threadId: string, messageId: string, prompt: string): [string, Entry] =>
  [`${threadId}:${messageId}`, { botId, threadId, messageId, prompt }];

describe("card results that waited while the dog was busy", () => {
  it("wakes the dog once per chat with every waiting result, oldest first", () => {
    const parked = new Map([
      update("heloc", "chat-1", "form-a", "later.dog secure form update: the person filled in \"Rocket login\"."),
      update("heloc", "chat-1", "form-b", "later.dog secure form update: the person filled in \"Rocket login\" again."),
      update("heloc", "chat-1", "screen", "later.dog computer update: the person handed the screen back."),
    ]);
    const chats = updatesByChat(parked);
    expect(chats).toHaveLength(1);
    expect(chats[0]!.keys).toEqual(["chat-1:form-a", "chat-1:form-b", "chat-1:screen"]);
    expect(chats[0]!.entry).toEqual({
      botId: "heloc",
      threadId: "chat-1",
      messageId: "form-a",
      prompt: [
        "later.dog secure form update: the person filled in \"Rocket login\".",
        "later.dog secure form update: the person filled in \"Rocket login\" again.",
        "later.dog computer update: the person handed the screen back.",
      ].join("\n\n"),
    });
  });

  it("keeps chats and dogs apart and leaves a lone result as it was", () => {
    const lone = update("heloc", "chat-2", "form-c", "later.dog device sign-in update: the person says they approved the sign-in.");
    const parked = new Map([
      update("heloc", "chat-1", "form-a", "first"),
      lone,
      update("interpreter", "group-1", "form-d", "for interpreter"),
      update("heloc", "group-1", "form-e", "for heloc"),
      update("heloc", "chat-1", "form-b", "second"),
    ]);
    const chats = updatesByChat(parked);
    expect(chats.map((chat) => chat.keys)).toEqual([["chat-1:form-a", "chat-1:form-b"], ["chat-2:form-c"], ["group-1:form-d"], ["group-1:form-e"]]);
    expect(chats[0]!.entry.prompt).toBe("first\n\nsecond");
    expect(chats[1]!.entry).toBe(lone[1]);
  });

  it("has nothing to wake when nothing waited", () => {
    expect(updatesByChat(new Map<string, Entry>())).toEqual([]);
  });
});
