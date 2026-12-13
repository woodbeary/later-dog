export const HANDOFF_IDLE_MS = 20 * 60_000;
export const HANDOFF_HARD_CAP_MS = 4 * 60 * 60_000;
export const HANDOFF_CEILING_MS = 12 * 60 * 60_000;

export const HANDOFF_ENDS = ["person", "api", "interrupted", "deleted", "idle", "capped", "origin", "limit", "team-limit", "restart", "problem", "timeout", "ceiling", "home"] as const;
export type HandoffEnd = (typeof HANDOFF_ENDS)[number];

export const TIME_ENDS: readonly HandoffEnd[] = ["idle", "capped"];

export function endedForTime(end: HandoffEnd | undefined): boolean {
  return end !== undefined && TIME_ENDS.includes(end);
}

export interface HandoffBudgetLimits {
  idleMs: number;
  hardCapMs: number;
  minRunwayMs: number;
  ceilingMs?: number;
}

type EndLimits = Pick<HandoffBudgetLimits, "idleMs" | "hardCapMs" | "ceilingMs">;

export function unattendedCapMs(limits: Pick<HandoffBudgetLimits, "hardCapMs" | "ceilingMs">): number {
  return Math.max(limits.ceilingMs ?? HANDOFF_CEILING_MS, limits.hardCapMs);
}

export interface HandoffActivity {
  at?: number;
  waiting?: boolean;
}

export interface BudgetRoot {
  id: string;
  createdAt: number;
  firstCreatedAt?: number;
  lastProgressAt?: number;
}

export function isHandoffEnd(value: unknown): value is HandoffEnd {
  return typeof value === "string" && (HANDOFF_ENDS as readonly string[]).includes(value);
}

export function plainDuration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes >= 90) {
    const hours = Math.round(minutes / 6) / 10;
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  if (minutes >= 60) return "1 hour";
  if (minutes < 1) return "under a minute";
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

export function endWords(end: HandoffEnd, limits: EndLimits, unstarted = false): string {
  switch (end) {
    case "person": return unstarted ? "The person stopped this before it started." : "The person stopped this work.";
    case "api": return unstarted ? "A local tool on this Mac stopped this before it started." : "A local tool on this Mac stopped this work.";
    case "interrupted": return unstarted ? "Interrupted before it started." : "Interrupted before it finished.";
    case "deleted": return "The conversation that asked for this was deleted.";
    case "idle": return `Nothing moved for ${plainDuration(limits.idleMs)}, so later.dog stopped waiting.`;
    case "capped": return `Ran out of time after ${plainDuration(limits.hardCapMs)}.`;
    case "origin": return "The request that started this ended before it could begin.";
    case "limit": return "The room goal reached its time limit, so later.dog stopped this.";
    case "team-limit": return "Not started: the team reached its limit for one task.";
    case "restart": return "later.dog restarted while this was running, so it was not picked up again.";
    case "problem": return "Something changed, so this could not go on.";
    case "timeout": return "Its turn timed out twice, so later.dog stopped it.";
    case "home": return "Its dog had stopped working on it, so later.dog settled it with what the dog last said.";
    case "ceiling": return `Stopped after ${plainDuration(unattendedCapMs(limits))}, the longest one team task runs on its own. Ask again to carry on.`;
  }
}

export function continueOffer(end: HandoffEnd, limits: EndLimits): string {
  const words = end === "capped"
    ? `Ran out of time after ${plainDuration(limits.hardCapMs)}.`
    : `Nothing moved for ${plainDuration(limits.idleMs)}.`;
  return `${words} Continue?`;
}

export function teammateEndLabel(name: string, status: string, end: HandoffEnd | undefined): string {
  if (status === "completed") return `${name} replied`;
  if (end === undefined) return status === "cancelled" ? `${name} stopped` : `${name} couldn't finish`;
  if (end === "person") return `${name} stopped`;
  if (end === "api") return `${name} was stopped by a local tool`;
  if (endedForTime(end) || end === "timeout" || end === "ceiling") return `${name} ran out of time`;
  if (end === "origin") return `${name} never got started`;
  if (end === "team-limit") return `${name} not started: the team reached its limit`;
  if (end === "limit") return `${name} ran out of time`;
  if (end === "interrupted") return `${name} was interrupted`;
  return `${name} couldn't finish`;
}

export class HandoffBudget {
  private readonly lastAlive = new Map<string, number>();
  private readonly limits: HandoffBudgetLimits;
  private readonly now: () => number;

  constructor(limits: HandoffBudgetLimits, now: () => number) {
    this.limits = limits;
    this.now = now;
  }

  note(rootId: string, at: number): void {
    this.lastAlive.set(rootId, Math.max(this.lastAlive.get(rootId) ?? 0, at));
  }

  forget(rootId: string): void {
    this.lastAlive.delete(rootId);
  }

  runningProgressAt(activity: HandoffActivity | undefined, startedAt: number): number {
    if (!activity || activity.waiting) return this.now();
    return Math.max(activity.at ?? 0, startedAt);
  }

  idleFor(root: BudgetRoot): number {
    const last = Math.max(root.lastProgressAt ?? root.createdAt, this.lastAlive.get(root.id) ?? 0);
    return Math.max(0, this.now() - last);
  }

  idle(root: BudgetRoot): boolean {
    return this.idleFor(root) > this.limits.idleMs;
  }

  private capMs(long: boolean): number {
    return long ? unattendedCapMs(this.limits) : this.limits.hardCapMs;
  }

  hardCapAt(root: BudgetRoot, long = false): number {
    return (long ? root.firstCreatedAt ?? root.createdAt : root.createdAt) + this.capMs(long);
  }

  remaining(root: BudgetRoot, long = false): number {
    return this.hardCapAt(root, long) - this.now();
  }

  pastHardCap(root: BudgetRoot, long = false): boolean {
    return this.now() >= this.hardCapAt(root, long);
  }

  hasRunway(root: BudgetRoot, long = false): boolean {
    return this.remaining(root, long) >= this.limits.minRunwayMs;
  }

  refusal(root: BudgetRoot, long = false): string {
    const left = plainDuration(Math.max(this.remaining(root, long), 0));
    return `Time is nearly up for this team task: ${left} left of ${plainDuration(this.capMs(long))}, so no new teammate work can start. Finish with what you have and tell the person plainly that time ran out.`;
  }
}
