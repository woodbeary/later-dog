import { describe, expect, it } from "vitest";

import type { Message } from "../store.ts";
import { isNews } from "./read-state.ts";

const message = (over: Partial<Message>): Message => ({ id: "m1", at: 1, role: "bot", kind: "text", text: "The report is ready", ...over });

describe("what turns a chat unread", () => {
  it.each([
    ["words", message({})],
    ["a file with no words", message({ text: "", attachments: [{ kind: "file", path: "/tmp/notes.pdf", mime: "application/pdf", name: "notes.pdf" }] })],
    ["a question card", message({ kind: "options", text: undefined, card: { title: "Which day?" } as Message["card"] })],
    ["a connect card", message({ kind: "connector", text: "Connect your calendar" })],
    ["a secret card", message({ kind: "secret", text: "A key is needed" })],
  ])("counts %s", (_label, sent) => {
    expect(isNews(sent)).toBe(true);
  });

  it.each([
    ["what the person wrote", message({ role: "user" })],
    ["blank words", message({ text: "  " })],
    ["a tool row", message({ kind: "activity", text: undefined, tool: { name: "Bash", ok: true } })],
    ["a tidied history", message({ kind: "compaction", text: "Summary" })],
    ["a request to another dog", message({ roomRequest: { id: "r1", phase: "request" } as Message["roomRequest"] })],
    ["words to another dog", message({ peerPost: {} as Message["peerPost"] })],
    ["an answer to another dog kept folded", message({ answeringDogs: ["dog-2"] as Message["answeringDogs"] })],
    ["the first tasks card", message({ kind: "options", text: undefined, card: { title: "Pick one", firstTasks: true } as unknown as Message["card"] })],
  ])("leaves %s read", (_label, sent) => {
    expect(isNews(sent)).toBe(false);
  });
});
