import type { HomeActivity } from "./activity.ts";
import { hex, sha256 } from "./encoding.ts";

export const ROUTINE_CLEARANCE_MS = 10 * 60_000;

export async function settingsFingerprint(settings: Record<string, string> = {}): Promise<string> {
  const ordered = Object.keys(settings).sort().map((name) => [name, settings[name]]);
  return hex(await sha256(JSON.stringify(ordered)));
}

export function restartsIntoNewSettings(startedWith: string | undefined, current: string, activity: HomeActivity | null, now: number): boolean {
  if (startedWith === current) return false;
  if (!activity || activity.busy) return false;
  return activity.nextAt === null || activity.nextAt - now > ROUTINE_CLEARANCE_MS;
}
