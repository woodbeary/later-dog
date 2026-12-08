import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bindDiagnostics, flushDiagnostics, readDiagnostics } from "./diagnostics-journal.ts";
import { nudgeAsk, nudgeFacts, noteNudge, type NudgeSend } from "./nudge-diagnostics.ts";

const made: string[] = [];
afterEach(() => {
  bindDiagnostics(null);
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const minute = 60_000;
const said = (role: "bot" | "user", text: string, at: number): NudgeSend["messages"][number] => ({ role, kind: "text", text, at });

describe("nudgeAsk", () => {
  it("hears a short ask for news", () => {
    for (const text of ["well?", "Well?", "so?", "and?", "??", "status", "Any update?", "any news", "how's it going?", "How’s it going?", "where are we at?", "you there?", "still working?", "are you stuck?", "hello?", "Well? Did the battle tested run finish?"]) {
      expect(nudgeAsk(text), text).toBe("status");
    }
  });

  it("hears a short ask to carry on", () => {
    for (const text of ["continue", "Continue.", "keep going", "ok continue", "please continue", "carry on", "go on", "continue with your work on the battle tested thing"]) {
      expect(nudgeAsk(text), text).toBe("continue");
    }
  });

  it("leaves real messages, greetings and long notes alone", () => {
    for (const text of ["", "hello", "hey", "hi there", "so what do you think about the new layout?", "and then add a test for it", "continued fraction", "go online and check", "well done", "Please look at the heloc dog and tell me why it stopped when I asked it to keep going on the battle tested work"]) {
      expect(nudgeAsk(text), text).toBeNull();
    }
  });
});

describe("nudgeFacts", () => {
  it("measures the quiet since the dog last spoke and since the person last asked", () => {
    const now = 100 * minute;
    const facts = nudgeFacts([said("user", "run the battle tested checks", 10 * minute), said("bot", "On it.", 11 * minute), { role: "bot", kind: "activity", at: 60 * minute }], now);
    expect(facts).toEqual({ quietMs: 89 * minute, sinceAskMs: 90 * minute, dogAsked: false });
  });

  it("knows when the dog had asked a question the person is answering", () => {
    expect(nudgeFacts([said("user", "fix it", 0), said("bot", "Shall I carry on with the next part?", minute)], 2 * minute).dogAsked).toBe(true);
    expect(nudgeFacts([said("bot", "Shall I carry on?", 0), said("user", "one sec", minute)], 2 * minute).dogAsked).toBe(false);
  });

  it("has nothing to measure in a chat with no messages", () => {
    expect(nudgeFacts([], 5)).toEqual({ quietMs: null, sinceAskMs: null, dogAsked: false });
  });
});

describe("noteNudge", () => {
  it("writes one nudge entry a person can count by dog", async () => {
    const dir = mkdtempSync(join(tmpdir(), "laterdog-nudge-"));
    made.push(dir);
    bindDiagnostics(dir);
    const messages = [said("user", "run the battle tested checks", 0), said("bot", "Started the checks.", minute)];
    expect(noteNudge({ botId: "heloc", threadId: "t1", text: "well?", messages, turnRunning: false, helpersRunning: 2, now: 21 * minute })).toBe("status");
    expect(noteNudge({ botId: "heloc", threadId: "t1", text: "thanks, looks good", messages, turnRunning: false, helpersRunning: 0, now: 22 * minute })).toBeNull();
    expect(noteNudge({ botId: "heloc", threadId: "t2", text: "well?", messages: [], turnRunning: false, helpersRunning: 0, now: 0 })).toBeNull();
    await flushDiagnostics(dir);
    const entries = await readDiagnostics(dir, { since: 0, limit: 10, kind: "nudge" });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      source: "home",
      kind: "nudge",
      botId: "heloc",
      threadId: "t1",
      fields: { ask: "status", words: "well?", quietMs: 20 * minute, sinceAskMs: 21 * minute, dogAsked: false, turnRunning: false, helpersRunning: 2 },
    });
  });

  it("names the room for a nudge sent to a group chat", async () => {
    const dir = mkdtempSync(join(tmpdir(), "laterdog-nudge-"));
    made.push(dir);
    bindDiagnostics(dir);
    noteNudge({ groupId: "crew", threadId: "room-1", text: "any update?", messages: [said("user", "ship it", 0)], turnRunning: true, helpersRunning: 0, now: minute });
    await flushDiagnostics(dir);
    const [entry] = await readDiagnostics(dir, { since: 0, limit: 10, kind: "nudge" });
    expect(entry?.botId).toBeUndefined();
    expect(entry?.fields).toMatchObject({ ask: "status", groupId: "crew", turnRunning: true, quietMs: null });
  });
});
