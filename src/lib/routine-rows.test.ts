import { describe, expect, it } from "vitest";
import type { Message } from "@/state/store";
import { shownToPerson } from "./quiet-lines";
import { lastShownRow, transcriptRowShown } from "./room-activity";

const reply: Message = { id: "b1", role: "bot", kind: "text", at: 1, text: "All four Macs are fine." };
const typed: Message = { id: "u1", role: "user", kind: "text", at: 2, text: "thanks" };
const sent: Message = { id: "u2", role: "user", kind: "text", at: 3, text: "Run the fleet health check.", fromRoutine: true };
const older: Message = { id: "u3", role: "user", kind: "text", at: 4, text: "Run the fleet health check.", ownersRoutine: true };
const webhook: Message = { id: "u4", role: "user", kind: "text", at: 5, text: "A form came in.", ownersRoutine: false };

describe("instructions a routine sends", () => {
  it("are not drawn as your own messages", () => {
    const all = [reply, typed, sent, older, webhook];
    expect(all.filter(shownToPerson).map((message) => message.id)).toEqual(["b1", "u1", "u4"]);
    expect(all.filter((message) => transcriptRowShown(message, true)).map((message) => message.id)).toEqual(["b1", "u1", "u4"]);
  });

  it("are not quoted as yours in the chat list", () => {
    expect(lastShownRow([reply, sent, older], false)?.id).toBe("b1");
  });
});
