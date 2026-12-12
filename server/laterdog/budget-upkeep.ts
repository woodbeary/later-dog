import { areaBudgets, upkeepNeedBytes, type BudgetArea, type HomeSpace, type SpaceLevel } from "./disk-budget.ts";
import { DELETED_FOLDER_KEEP_MS } from "./deleted-chat-folders.ts";
import type { UpkeepReason } from "./space-watch.ts";

export const UPKEEP_GUARD_MS = 30 * 60_000;
export const REBUILDABLE_IDLE_MS = 24 * 60 * 60_000;
export const SLOW_STEP_EVERY_MS = 10 * 60_000;

export type StepKind = "delete" | "move";

export interface UpkeepPlan {
  reason: UpkeepReason;
  level: SpaceLevel;
  now: number;
  needBytes: number;
  guardMs: number;
  rebuildableIdleMs: number;
  deletedKeepMs: number;
  threadIds: readonly string[];
  enough(): boolean;
}

export interface UpkeepStep {
  name: string;
  area: BudgetArea;
  kind: StepKind;
  run(plan: UpkeepPlan): number | Promise<number>;
}

export interface StepResult {
  name: string;
  area: BudgetArea;
  kind: StepKind;
  freedBytes: number;
  error?: string;
}

export interface UpkeepRun {
  at: number;
  reason: UpkeepReason;
  level: SpaceLevel | null;
  levelAfter: SpaceLevel | null;
  evicted: boolean;
  needBytes: number;
  freedBytes: number;
  allowanceBefore: number | null;
  allowanceAfter: number | null;
  steps: StepResult[];
  held: boolean;
}

export interface BudgetUpkeepDeps {
  space(): HomeSpace | null;
  steps: readonly UpkeepStep[];
  areaBytes?(): Partial<Record<BudgetArea, number>> | null;
  now?(): number;
  log?(line: string): void;
}

export function shouldEvict(space: HomeSpace, reason: UpkeepReason): boolean {
  if (reason === "asked" || space.level !== "room") return true;
  return reason === "bytes" && space.allowanceLeft < space.goalBytes;
}

export function planFor(space: HomeSpace, reason: UpkeepReason, now: number, threadIds: readonly string[], enough: () => boolean): UpkeepPlan {
  const full = space.level === "full";
  return {
    reason,
    level: space.level,
    now,
    needBytes: upkeepNeedBytes(space),
    guardMs: UPKEEP_GUARD_MS,
    rebuildableIdleMs: full ? UPKEEP_GUARD_MS : REBUILDABLE_IDLE_MS,
    deletedKeepMs: full ? 0 : DELETED_FOLDER_KEEP_MS,
    threadIds,
    enough,
  };
}

export function upkeepOrder(steps: readonly UpkeepStep[], workBytes: number, use: Partial<Record<BudgetArea, number>> | null): UpkeepStep[] {
  const budgets = new Map(areaBudgets(workBytes).map((budget) => [budget.area, budget.budgetBytes]));
  const over = (step: UpkeepStep) => (use?.[step.area] ?? 0) - (budgets.get(step.area) ?? 0);
  const kindRank = (step: UpkeepStep) => (step.kind === "delete" ? 0 : 1);
  return steps
    .map((step, at) => ({ step, at }))
    .sort((left, right) => kindRank(left.step) - kindRank(right.step) || Math.max(0, over(right.step)) - Math.max(0, over(left.step)) || left.at - right.at)
    .map(({ step }) => step);
}

export function spaced(step: UpkeepStep, everyMs = SLOW_STEP_EVERY_MS): UpkeepStep {
  let ranAt = Number.NEGATIVE_INFINITY;
  return {
    ...step,
    run: (plan) => {
      if (plan.level !== "full" && plan.reason !== "asked" && plan.now - ranAt < everyMs) return 0;
      ranAt = plan.now;
      return step.run(plan);
    },
  };
}

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));
const mb = (bytes: number) => `${Math.round(bytes / 1024 ** 2)} MB`;

export async function budgetUpkeep(deps: BudgetUpkeepDeps, reason: UpkeepReason, threadIds: readonly string[] = []): Promise<UpkeepRun> {
  const now = deps.now?.() ?? Date.now();
  const before = deps.space();
  const run: UpkeepRun = {
    at: now, reason, level: before?.level ?? null, levelAfter: before?.level ?? null, evicted: false, needBytes: before ? upkeepNeedBytes(before) : 0,
    freedBytes: 0, allowanceBefore: before?.allowanceLeft ?? null, allowanceAfter: before?.allowanceLeft ?? null, steps: [], held: false,
  };
  if (!before || !shouldEvict(before, reason)) return run;
  run.evicted = true;
  const enough = reason === "asked" ? () => false : () => {
    const current = deps.space();
    return current !== null && current.allowanceLeft >= current.goalBytes;
  };
  const plan = planFor(before, reason, now, threadIds, enough);
  let use: Partial<Record<BudgetArea, number>> | null = null;
  try { use = deps.areaBytes?.() ?? null; } catch {}
  let ranAll = true;
  for (const step of upkeepOrder(deps.steps, before.workBytes, use)) {
    if (enough()) {
      ranAll = false;
      break;
    }
    try {
      const freed = await step.run(plan);
      run.steps.push({ name: step.name, area: step.area, kind: step.kind, freedBytes: Math.max(0, freed) });
    } catch (error) {
      run.steps.push({ name: step.name, area: step.area, kind: step.kind, freedBytes: 0, error: said(error) });
    }
  }
  const after = deps.space();
  run.freedBytes = run.steps.reduce((sum, step) => sum + step.freedBytes, 0);
  run.allowanceAfter = after?.allowanceLeft ?? null;
  run.levelAfter = after?.level ?? null;
  run.held = ranAll && after?.level === "full";
  const failed = run.steps.filter((step) => step.error);
  if (run.freedBytes > 0 || failed.length) {
    const freedBy = run.steps.filter((step) => step.freedBytes > 0).map((step) => `${step.name} ${mb(step.freedBytes)}`).join(", ");
    deps.log?.(`laterdog home: upkeep (${reason}) at ${before.level}: freed ${mb(run.freedBytes)}${freedBy ? ` (${freedBy})` : ""}; work space ${run.levelAfter ?? "unknown"}${failed.length ? `; ${failed.length} step(s) failed, first ${failed[0]!.name}: ${failed[0]!.error}` : ""}`);
  }
  return run;
}
