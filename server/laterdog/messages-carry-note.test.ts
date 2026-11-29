import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { appendMessage, closeMessageDb, watchUnsendableWrites } from "../message-db.ts";
import { messagesCarryNoter } from "./messages-carry-note.ts";

describe("telling the home's saver whether messages.db may stay as last saved", () => {
  it("says so while the chat objects hold every chat, and notes when a message too big for them is written", () => {
    const file = join(mkdtempSync(join(tmpdir(), "laterdog-carry-note-")), "messages-carry.json");
    let clock = 10;
    const noter = messagesCarryNoter(file, () => clock);
    const read = () => JSON.parse(readFileSync(file, "utf8"));
    noter.start(true);
    expect(read()).toEqual({ objectsHoldEveryChat: true, unsendableAt: 10, unsendableSince: null });
    closeMessageDb();
    watchUnsendableWrites(() => noter.unsendable());
    clock = 20;
    appendMessage("small", { id: "s1", role: "user", kind: "text", text: "hi", at: 1 });
    expect(read().unsendableAt).toBe(10);
    clock = 30;
    appendMessage("big", { id: "b1", role: "bot", kind: "text", text: "x".repeat(24_100_000), at: 2 });
    expect(read().unsendableAt).toBe(30);
    noter.objectsHold(false);
    expect(read()).toEqual({ objectsHoldEveryChat: false, unsendableAt: 30, unsendableSince: 30 });
    watchUnsendableWrites(null);
    clock = 40;
    const next = messagesCarryNoter(file, () => clock);
    next.start(true);
    expect(read()).toEqual({ objectsHoldEveryChat: true, unsendableAt: 40, unsendableSince: 30 });
  });
});
