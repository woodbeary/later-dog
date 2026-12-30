import { describe, expect, it } from "vitest";
import type { RuntimeEvent } from "../contracts.ts";
import { BetweenSteps, standingNote } from "./between-steps.ts";

const step = (type: "item.started" | "item.completed", itemId: string, threadId = "t") =>
  ({ type, itemType: "tool", itemId, threadId }) as unknown as RuntimeEvent;
const turn = (type: "turn.started" | "turn.completed") => ({ type, threadId: "t" }) as unknown as RuntimeEvent;

describe("between two steps of a turn", () => {
  it("is when a tool finishes and no other is still open", () => {
    const steps = new BetweenSteps();
    expect([step("item.started", "a"), step("item.started", "b"), step("item.completed", "a"), step("item.completed", "b")]
      .map((event) => steps.finished(event))).toEqual([false, false, false, true]);
  });

  it("forgets tools a finished turn left open, and ignores a result it never saw start", () => {
    const steps = new BetweenSteps();
    steps.finished(step("item.started", "a"));
    steps.finished(turn("turn.completed"));
    expect(steps.finished(step("item.completed", "a"))).toBe(false);
    steps.finished(step("item.started", "b"));
    expect(steps.finished(step("item.completed", "b"))).toBe(true);
  });

  it("cuts a turn once, and never the same account twice for one request", () => {
    const steps = new BetweenSteps();
    expect(steps.cut("t", "g1", "a", "m1")).toBe(true);
    expect(steps.cut("t", "g1", "a", "m1")).toBe(false);
    expect(steps.isCut("t", "g1")).toBe(true);
    expect(steps.take("t", "g1")).toBe(true);
    expect(steps.take("t", "g1")).toBe(false);
    expect(steps.cut("t", "g2", "a", "m1")).toBe(false);
    expect(steps.cut("t", "g2", "b", "m1")).toBe(true);
    expect(steps.cut("t", "g3", "a", "m1")).toBe(true);
  });
});

it("asks for new usage readings at most once per window, and hands every caller the same wait", () => {
  const steps = new BetweenSteps();
  let asked = 0;
  const waits = [0, 1_000, 119_999, 120_000].map((now) => steps.readings(now, 120_000, async () => ++asked));
  expect(asked).toBe(2);
  expect(waits[1]).toBe(waits[0]);
  expect(waits[2]).toBe(waits[0]);
  expect(waits[3]).not.toBe(waits[0]);
});

describe("the note of where things stand", () => {
  it("lists what is done, running and next, and keeps a long list short", () => {
    const done = Array.from({ length: 7 }, (_, index) => ({ text: `step ${index + 1}`, status: "done" as const }));
    expect(standingNote([...done, { text: "now", status: "in_progress" }, { text: "later", status: "pending" }])).toBe(
      "\n\nWhere your plan list stood when the account changed:\nDone: step 3; step 4; step 5; step 6; step 7 (and 2 more)\nDoing now: now\nNot started: later");
  });

  it.each([[undefined], [[]], [[{ text: "all done", status: "done" as const }]]])("says nothing without work left: %j", (items) => {
    expect(standingNote(items)).toBe("");
  });
});
