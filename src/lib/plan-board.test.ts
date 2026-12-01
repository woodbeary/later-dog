import { describe, expect, it } from "vitest";

import type { PlanStatus } from "../../shared/dog-plan";
import { PLAN_BOARD_FINISHED_MS, planBoardRows, type PlanBoardDog } from "./plan-board";

const NOW = 1_800_000_000_000;

const dog = (id: string, statuses: PlanStatus[], updatedAt = NOW - 60_000, extra: Partial<PlanBoardDog> = {}): PlanBoardDog => ({
  id,
  name: id,
  plan: { items: statuses.map((status, index) => ({ text: `${id} step ${index + 1}`, status })), updatedAt },
  ...extra,
});

describe("planBoardRows", () => {
  it("reads done, running, next and a percent from a dog's plan", () => {
    expect(planBoardRows([dog("scout", ["done", "done", "in_progress", "pending", "pending", "pending"])], NOW)).toEqual([{
      botId: "scout",
      name: "scout",
      done: 2,
      total: 6,
      percent: 33,
      running: "scout step 3",
      next: "scout step 4",
      finished: false,
      updatedAt: NOW - 60_000,
    }]);
  });

  it("leaves out dogs with no plan, an empty plan, or that are hidden", () => {
    const rows = planBoardRows([
      { id: "none", name: "none" },
      { id: "null", name: "null", plan: null },
      dog("empty", []),
      dog("hidden", ["pending", "pending"], NOW, { hidden: true }),
    ], NOW);
    expect(rows).toEqual([]);
  });

  it("keeps a finished plan for a few hours, then lets it go", () => {
    const fresh = dog("fresh", ["done", "done"], NOW - 60_000);
    const old = dog("old", ["done", "done"], NOW - PLAN_BOARD_FINISHED_MS - 1);
    const rows = planBoardRows([fresh, old], NOW);
    expect(rows.map((row) => row.botId)).toEqual(["fresh"]);
    expect(rows[0]).toMatchObject({ finished: true, percent: 100, running: null, next: null });
  });

  it("keeps an unfinished plan however old it is", () => {
    expect(planBoardRows([dog("slow", ["done", "pending"], NOW - 10 * PLAN_BOARD_FINISHED_MS)], NOW)).toHaveLength(1);
  });

  it("lists unfinished plans first, most recently moved first", () => {
    const rows = planBoardRows([
      dog("finished", ["done", "done"], NOW - 1_000),
      dog("older", ["in_progress", "pending"], NOW - 50_000),
      dog("newer", ["done", "in_progress"], NOW - 5_000),
    ], NOW);
    expect(rows.map((row) => row.botId)).toEqual(["newer", "older", "finished"]);
  });
});
