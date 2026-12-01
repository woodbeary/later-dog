import { planDoneCount, planLeftCount, type WirePlan } from "../../shared/dog-plan";

export const PLAN_BOARD_FINISHED_MS = 3 * 60 * 60_000;

export interface PlanBoardDog {
  id: string;
  name: string;
  hidden?: boolean;
  plan?: WirePlan | null;
}

export interface PlanBoardRow {
  botId: string;
  name: string;
  done: number;
  total: number;
  percent: number;
  running: string | null;
  next: string | null;
  finished: boolean;
  updatedAt: number;
}

export function planBoardRows(dogs: readonly PlanBoardDog[], now: number, keepFinishedMs = PLAN_BOARD_FINISHED_MS): PlanBoardRow[] {
  const rows = dogs.flatMap((dog): PlanBoardRow[] => {
    const plan = dog.plan;
    if (dog.hidden || !plan || !plan.items.length) return [];
    const finished = planLeftCount(plan) === 0;
    if (finished && now - plan.updatedAt > keepFinishedMs) return [];
    const done = planDoneCount(plan);
    const total = plan.items.length;
    return [{
      botId: dog.id,
      name: dog.name,
      done,
      total,
      percent: Math.round((done / total) * 100),
      running: plan.items.find((item) => item.status === "in_progress")?.text ?? null,
      next: plan.items.find((item) => item.status === "pending")?.text ?? null,
      finished,
      updatedAt: plan.updatedAt,
    }];
  });
  return rows.sort((left, right) => Number(left.finished) - Number(right.finished) || right.updatedAt - left.updatedAt);
}
