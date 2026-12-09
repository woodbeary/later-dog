import { describe, expect, it } from "vitest";
import { ControlNotes, controlNotePrompt } from "./control-note.ts";

const FROM = Date.parse("2026-12-09T08:02:00Z");
const span = { fromMs: FROM, toMs: FROM + 7 * 60_000 };

describe("a note after the person used the dog's screen", () => {
  it("says when the screen was used and asks for a fresh look", () => {
    expect(controlNotePrompt(span)).toBe(
      "later.dog computer update: the person used your screen from 2026-12-09T08:02:00Z to 2026-12-09T08:09:00Z (about 7 minutes) and has let go of it. " +
      "Things on it may have changed. Take a fresh screenshot to see where things stand, then carry on with the task without asking them to repeat anything.",
    );
    expect(controlNotePrompt({ fromMs: FROM, toMs: FROM + 5_000 })).toContain("(about 1 minute)");
  });

  it("wakes only the chats that were turned away during that hold, once each", () => {
    const notes = new ControlNotes();
    notes.refused("bot-1", FROM, "bot-1", "chat-a");
    notes.refused("bot-1", FROM, "bot-1", "chat-a");
    notes.refused("bot-1", FROM, "bot-1", "chat-b");
    notes.refused("bot-1", FROM - 1, "bot-1", "chat-old");
    notes.refused("bot-2", FROM, "bot-2", "chat-other");
    expect(notes.ended("bot-1", span)).toEqual([
      { botId: "bot-1", threadId: "chat-a", messageId: `control-note-${FROM}`, prompt: controlNotePrompt(span) },
      { botId: "bot-1", threadId: "chat-b", messageId: `control-note-${FROM}`, prompt: controlNotePrompt(span) },
    ]);
    expect(notes.ended("bot-1", span)).toEqual([]);
    notes.refused("bot-1", FROM, "bot-1", "chat-a");
    expect(notes.ended("bot-1", span)).toEqual([]);
  });

  it("leaves a dog alone when it was not turned away, or when no hold was known", () => {
    const notes = new ControlNotes();
    expect(notes.ended("bot-1", span)).toEqual([]);
    notes.refused("bot-1", null, "bot-1", "chat-a");
    expect(notes.ended("bot-1", span)).toEqual([]);
  });

  it("leaves a chat to its card when one asked for the screen", () => {
    const notes = new ControlNotes();
    notes.refused("bot-1", FROM, "bot-1", "chat-card");
    notes.refused("bot-1", FROM, "bot-1", "chat-plain");
    expect(notes.ended("bot-1", span, (threadId) => threadId === "chat-card").map((note) => note.threadId)).toEqual(["chat-plain"]);
    notes.refused("bot-1", FROM + 1, "bot-1", "chat-ended");
    notes.drop("chat-ended");
    expect(notes.ended("bot-1", { fromMs: FROM + 1, toMs: FROM + 60_000 })).toEqual([]);
  });
});
