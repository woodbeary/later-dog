import { describe, expect, it } from "vitest";

import type { PlanItem, PlanStatus } from "../../shared/dog-plan.ts";
import { PlanStore } from "./dog-plan.ts";
import { FinishedPlans, planDoneDetail, planJustFinished } from "./plan-finish.ts";

const plan = (...statuses: PlanStatus[]): { items: PlanItem[] } => ({ items: statuses.map((status, index) => ({ text: `step ${index + 1}`, status })) });

describe("planJustFinished", () => {
  it("fires when the last open step is checked off", () => {
    expect(planJustFinished(plan("done", "in_progress"), plan("done", "done"))).toBe(true);
    expect(planJustFinished(plan("pending", "pending", "pending"), plan("done", "done", "done"))).toBe(true);
  });

  it("stays quiet when the plan was already finished, so a re-sent finished plan does not fire again", () => {
    expect(planJustFinished(plan("done", "done"), plan("done", "done"))).toBe(false);
  });

  it("stays quiet with no earlier plan, as after a restart or for a plan written already done", () => {
    expect(planJustFinished(undefined, plan("done", "done"))).toBe(false);
    expect(planJustFinished(plan(), plan("done", "done"))).toBe(false);
  });

  it("stays quiet for a one-step plan or one with steps still open", () => {
    expect(planJustFinished(plan("pending"), plan("done"))).toBe(false);
    expect(planJustFinished(plan("pending", "pending"), plan("done", "in_progress"))).toBe(false);
    expect(planJustFinished(plan("pending", "pending"), plan())).toBe(false);
  });

  it("fires once across a sequence of store writes", () => {
    const store = new PlanStore(null);
    const writes = [plan("in_progress", "pending"), plan("done", "in_progress"), plan("done", "done"), plan("done", "done"), plan("done", "done")];
    const fired = writes.filter((next) => {
      const before = store.get("t");
      return planJustFinished(before, store.set("t", next.items));
    });
    expect(fired).toHaveLength(1);
  });
});

describe("FinishedPlans", () => {
  it("hands a held finish over once", () => {
    const held = new FinishedPlans();
    held.hold("t", 4);
    expect(held.take("t")).toBe(4);
    expect(held.take("t")).toBeUndefined();
    expect(held.take("other")).toBeUndefined();
  });

  it("words the notification body by step count", () => {
    expect(planDoneDetail(6)).toBe("All 6 steps done");
  });
});
