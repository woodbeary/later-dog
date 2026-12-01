import { planLeftCount, type PlanItem } from "../../shared/dog-plan.ts";

export const PLAN_DONE_MIN_STEPS = 2;

type Steps = { items: readonly PlanItem[] };

export function planJustFinished(before: Steps | undefined, after: Steps): boolean {
  if (after.items.length < PLAN_DONE_MIN_STEPS || planLeftCount(after) > 0) return false;
  return Boolean(before && planLeftCount(before) > 0);
}

export function planDoneDetail(steps: number): string {
  return `All ${steps} steps done`;
}

export class FinishedPlans {
  private readonly held = new Map<string, number>();

  hold(threadId: string, steps: number): void {
    this.held.set(threadId, steps);
  }

  take(threadId: string): number | undefined {
    const steps = this.held.get(threadId);
    this.held.delete(threadId);
    return steps;
  }
}
