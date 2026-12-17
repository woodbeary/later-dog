import { restartCutsWork, type HomeActivity } from "./activity.ts";
import type { DeskBrain } from "./desk-answer.ts";
import type { DroppedSend, QueuedSend } from "./desk.ts";
import type { MachineStart } from "./machine-host.ts";
import { clearToRestart } from "./settings-restart.ts";

export const SAVE_STATUS_PATH = "/run/laterdog-save-status.json";
export const SAVE_FRESH_MS = 3 * 60_000;

export interface HandoverReport {
  holding: boolean;
  running: boolean;
  quiet: boolean;
  frontDoor: boolean;
  activity: HomeActivity | null;
}

export interface PortableHome {
  outbox: QueuedSend[];
  dropped: DroppedSend[];
  ownerKeys: Record<string, number>;
  deskDevices: Record<string, number>;
  brain: DeskBrain | null;
  readyAt: number | null;
}

export interface RunningMachine {
  image: string;
  labels: Record<string, string>;
}

export type MoveHeld = "person-here" | "busy" | "routine-soon" | "no-activity" | "unsaved" | "work-waiting" | "front-door" | "no-answer";

export function personAway(activity: HomeActivity | null): boolean {
  return activity?.present === false;
}

export function moveHeld(activity: HomeActivity | null, now: number): MoveHeld | null {
  if (!activity) return "no-activity";
  if (restartCutsWork(activity)) return "busy";
  if (!personAway(activity)) return "person-here";
  return clearToRestart(activity, now) ? null : "routine-soon";
}

export function cleanSave(input: unknown, now: number): boolean {
  if (!input || typeof input !== "object") return false;
  const { version, state, updatedAt, unsaved, deferred } = input as Record<string, unknown>;
  if (version !== 1 || state !== "saved" || typeof updatedAt !== "number") return false;
  if (now - updatedAt > SAVE_FRESH_MS || updatedAt > now + SAVE_FRESH_MS) return false;
  if (typeof deferred === "number" && deferred > 0) return false;
  const count = (unsaved as { count?: unknown } | undefined)?.count;
  return count === undefined || count === 0;
}

export function machineDrift(running: RunningMachine | null, wanted: MachineStart): "image" | "size" | null {
  if (!running?.image) return null;
  if (running.image !== wanted.image) return "image";
  return (running.labels.size ?? "") === (wanted.labels.size ?? "") ? null : "size";
}

export function formerToReach(reports: readonly (HandoverReport | null)[], running: boolean): number {
  const holder = reports.findIndex((report) => report?.holding);
  if (holder >= 0) return !running || reports[holder]?.running ? holder : -1;
  return reports.indexOf(null);
}

export function takeOverHeld(reports: readonly (HandoverReport | null)[], now: number): MoveHeld | null {
  const report = reports.find((candidate) => candidate?.holding);
  if (!report) return reports.includes(null) ? "no-answer" : null;
  if (report.frontDoor) return "front-door";
  if (!report.running) return null;
  if (!report.quiet) return "work-waiting";
  return moveHeld(report.activity, now);
}

export function mergedById<T extends { id: string; at: number }>(mine: readonly T[], carried: readonly T[]): T[] {
  const known = new Set(mine.map((entry) => entry.id));
  return [...mine, ...carried.filter((entry) => !known.has(entry.id))].sort((a, b) => a.at - b.at);
}

export function mergedTimes(mine: Record<string, number>, carried: Record<string, number>, kept: number): Record<string, number> {
  const merged = { ...carried };
  for (const [key, at] of Object.entries(mine)) merged[key] = Math.max(at, merged[key] ?? 0);
  return Object.fromEntries(Object.entries(merged).sort((a, b) => b[1] - a[1]).slice(0, kept));
}
