import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { OptionCardData, WireMessage } from "../../shared/wire.ts";
import { createMorningCheck, waitsForAnswer, type MorningFacts } from "./morning-check.ts";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const at = (day: number, hour: number) => new Date(2026, 2, day, hour).getTime();

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "morning-check-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const nothing: MorningFacts = { cards: [], routines: [{ routineId: "ok", name: "Fine", status: "completed" }], signedOut: [], lowDisk: null };

function harness(initial: MorningFacts = nothing) {
  const world = { now: at(2, 9), on: true, facts: initial };
  const posted: Array<{ card: OptionCardData; text: string }> = [];
  const facts = vi.fn(() => world.facts);
  const build = () => createMorningCheck({
    file: join(dir, "morning.json"),
    now: () => world.now,
    enabled: () => world.on,
    facts,
    post: (card, text) => {
      posted.push({ card, text });
      return { threadId: "main", messageId: `note-${posted.length}` };
    },
  });
  return { world, posted, facts, build, check: build() };
}

describe("morning check", () => {
  it("says nothing and looks once on a quiet day", async () => {
    const { world, posted, facts, check } = harness();
    expect(await check.tick()).toBe(false);
    world.now += HOUR;
    expect(await check.tick()).toBe(false);
    expect(posted).toEqual([]);
    expect(facts).toHaveBeenCalledTimes(1);
  });

  it("does nothing while switched off or in quiet hours", async () => {
    const { world, facts, check } = harness({ ...nothing, lowDisk: "computer" });
    world.on = false;
    expect(await check.tick()).toBe(false);
    world.on = true;
    for (const hour of [21, 23, 0, 7]) {
      world.now = at(2, hour);
      expect(await check.tick()).toBe(false);
    }
    expect(facts).not.toHaveBeenCalled();
    world.now = at(2, 8);
    expect(await check.tick()).toBe(true);
  });

  it("posts one note a day with every finding, and not for a card younger than a day", async () => {
    const { world, posted, build, check } = harness({
      cards: [{ id: "old", dog: "Scout", label: "Send the report?", at: at(1, 8) }, { id: "young", dog: "Scout", label: "Delete it?", at: at(2, 8) }],
      routines: [{ routineId: "r1", name: "Digest", status: "failed" }, { routineId: "r2", name: "Sweep", status: "completed" }],
      signedOut: [{ id: "claude", name: "Claude" }],
      lowDisk: "cloud",
    });
    expect(await check.tick()).toBe(true);
    expect(posted[0]!.card.options).toEqual(["Not now"]);
    expect(posted[0]!.card.morningNote).toBe(true);
    expect(posted[0]!.card.subtitle.split("\n")).toEqual([
      "Scout has been waiting more than a day for you: Send the report?",
      "The routine “Digest” failed last time.",
      "Claude is signed out.",
      "Your Cloud is low on disk space.",
    ]);
    world.now += HOUR;
    expect(await check.tick()).toBe(false);
    expect(await build().tick()).toBe(false);
    world.now = at(3, 9);
    expect(await check.tick()).toBe(true);
    expect(posted).toHaveLength(2);
  });

  it("keeps a finding quiet for a week after Not now and still reports a new one", async () => {
    const { world, posted, build, check } = harness({ ...nothing, routines: [{ routineId: "r1", name: "Digest", status: "failed" }] });
    await check.tick();
    expect(check.notNow("main", "note-1")).toBe(true);
    expect(check.notNow("main", "unknown")).toBe(false);
    for (let day = 3; day <= 8; day += 1) {
      world.now = at(day, 9);
      expect(await build().tick()).toBe(false);
    }
    world.facts = { ...world.facts, signedOut: [{ id: "claude", name: "Claude" }] };
    world.now = at(8, 9) + DAY;
    const after = build();
    expect(await after.tick()).toBe(true);
    expect(posted.at(-1)!.card.subtitle).toContain("Digest");
    expect(posted.at(-1)!.card.subtitle).toContain("Claude is signed out.");
  });

  it("takes a typed Not now only as the next thing said after its open note", async () => {
    const { check } = harness({ ...nothing, lowDisk: "computer" });
    await check.tick();
    const note: WireMessage = { id: "note-1", at: 1, role: "bot", kind: "options", card: { title: "Morning check", subtitle: "", options: ["Not now"] } };
    const later: WireMessage = { id: "later", at: 2, role: "bot", kind: "text", text: "Shall I also delete the folder?" };
    expect(check.answeredBy("main", "not now", [note])).toBe("note-1");
    expect(check.answeredBy("main", "Not now", [note, { ...later, kind: "activity" }])).toBe("note-1");
    expect(check.answeredBy("main", "Not now", [note, later])).toBeNull();
    expect(check.answeredBy("main", "Not now please", [note])).toBeNull();
    expect(check.answeredBy("other", "Not now", [note])).toBeNull();
    expect(check.answeredBy("main", "Not now", [{ ...note, card: { ...note.card!, dismissed: true } }])).toBeNull();
  });

  it("counts only cards still waiting for an answer", () => {
    const card = { title: "Run?", subtitle: "", options: [], requestId: "r" };
    const message = (over: Partial<WireMessage>): WireMessage => ({ id: "m", at: 1, role: "bot", kind: "options", ...over });
    expect(waitsForAnswer(message({ card }))).toBe(true);
    expect(waitsForAnswer(message({ card: { ...card, answered: "allow" } }))).toBe(false);
    expect(waitsForAnswer(message({ card: { ...card, expired: true } }))).toBe(false);
    expect(waitsForAnswer(message({ card: { title: "Morning check", subtitle: "", options: [] } }))).toBe(false);
    expect(waitsForAnswer(message({ kind: "secret", secret: { label: "Key" } as never }))).toBe(true);
    expect(waitsForAnswer(message({ kind: "secret", secret: { label: "Key", provided: true } as never }))).toBe(false);
    expect(waitsForAnswer(message({ kind: "connector", connector: { status: "required" } as never }))).toBe(true);
    expect(waitsForAnswer(message({ kind: "connector", connector: { status: "connected" } as never }))).toBe(false);
  });
});
