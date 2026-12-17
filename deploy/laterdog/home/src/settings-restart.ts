import { restartCutsWork, type HomeActivity } from "./activity.ts";
import { hex, sha256 } from "./encoding.ts";

export const PERSON_QUIET_MS = 30 * 60_000;
export const ROUTINE_CLEARANCE_MS = 10 * 60_000;
const READS = new Set(["GET", "HEAD", "OPTIONS"]);

export async function settingsFingerprint(settings: Record<string, string> = {}): Promise<string> {
  const ordered = Object.keys(settings).sort().map((name) => [name, settings[name]]);
  return hex(await sha256(JSON.stringify(ordered)));
}

export function personActs(request: Request): boolean {
  return !READS.has(request.method.toUpperCase());
}

export function settingsWaiting(startedWith: string | undefined, current: string, lastPersonAt: number, now: number): boolean {
  return startedWith !== current && now - lastPersonAt >= PERSON_QUIET_MS;
}

export function clearToRestart(activity: HomeActivity | null, now: number): boolean {
  if (!activity || restartCutsWork(activity)) return false;
  return activity.nextAt === null || activity.nextAt - now > ROUTINE_CLEARANCE_MS;
}
