import { describe, expect, it } from "vitest";
import type { Message } from "@/state/store";
import { formatTranscriptMarkdown } from "./export-transcript";
import { shownToPerson } from "./quiet-lines";
import { lastShownRow, transcriptRowShown } from "./room-activity";
import { transcriptLookups } from "./transcript-derivations";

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

  it("are never offered as another version of what you typed, since a chat cannot draw them to come back", () => {
    const mine: Message = { ...typed, parentId: "root" };
    const hidden: Message = { ...sent, parentId: "root" };
    expect(transcriptLookups([hidden, mine], [mine]).editVersions(mine)).toBeUndefined();
  });

  it("are left out of a copied or downloaded conversation", () => {
    const markdown = formatTranscriptMarkdown({ title: "Fleet", messages: [typed, sent, older, reply], botName: "Fleet" });
    expect(markdown).toContain("thanks");
    expect(markdown).toContain("All four Macs are fine.");
    expect(markdown).not.toContain("fleet health check");
  });

  it("are not quoted as yours in the chat list", () => {
    expect(lastShownRow([reply, sent, older], false)?.id).toBe("b1");
  });
});
