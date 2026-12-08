import type { DatabaseSync } from "node:sqlite";
import type { NativeActivity, NativeActorState, NativeRun } from "../../shared/native-runs.ts";

export const STEPS_GAP_ID = "steps-gap";

export interface StoredStep { id: string; sequence: number; open: number; startedAt: number | null; bytes: number }

export interface StepLimits { activities: number; firstActivities: number; detailBytes: number }

const ended = (state: NativeActorState): boolean => state === "done" || state === "failed" || state === "stopped";

export function keepSteps(steps: readonly StoredStep[], limits: StepLimits): { kept: StoredStep[]; dropped: StoredStep[] } {
  const ordered = [...steps].sort((a, b) => a.sequence - b.sequence);
  const open = ordered.filter(step => step.open);
  const settled = ordered.filter(step => !step.open);
  const first = settled.slice(0, limits.firstActivities);
  const rest = settled.slice(limits.firstActivities).reverse();
  const keep = new Set<string>();
  let bytes = 0;
  for (const step of [...open, ...first, ...rest]) {
    bytes += step.bytes;
    if (keep.size < limits.activities && bytes <= limits.detailBytes) keep.add(step.id);
  }
  return { kept: ordered.filter(step => keep.has(step.id)), dropped: ordered.filter(step => !keep.has(step.id)) };
}

export function stepsGapText(left: number): string {
  return left === 1 ? "1 step in between was not kept" : `${left} steps in between were not kept`;
}

export function stepsGap(earlier: NativeActivity | undefined, dropped: readonly StoredStep[], left: number): NativeActivity {
  const startedAt = earlier?.startedAt ?? dropped.reduce((first, step) => Math.min(first, step.startedAt ?? Infinity), Infinity);
  const count = Math.max(left, dropped.length);
  return { id: STEPS_GAP_ID, actorId: "parent", kind: "notice", label: "Steps left out", text: stepsGapText(count), state: "done", startedAt: Number.isFinite(startedAt) ? startedAt : 0, truncated: true };
}

export function closeOpenSteps(database: DatabaseSync, run: Pick<NativeRun, "id" | "actors">, at: number): void {
  const finished = run.actors.filter(actor => ended(actor.state)).map(actor => actor.id);
  if (!finished.length) return;
  database.prepare(`UPDATE native_run_items SET json = json_set(json, '$.state', 'stopped', '$.endedAt', coalesce(json_extract(json, '$.endedAt'), ?))
    WHERE run_id = ? AND json_extract(json, '$.state') IN ('running', 'waiting') AND json_extract(json, '$.actorId') IN (SELECT value FROM json_each(?))`)
    .run(at, run.id, JSON.stringify(finished));
}
