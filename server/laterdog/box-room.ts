import type { WorkKind, WorkState } from "../../shared/work-state.ts";
import { computersConnection, computersKey } from "./cloud-computers.ts";

export const ROOM_TRIES = 4;
const JUST_USED_MS = 45_000;
const VIEW_MS = 15_000;
const CLOSE_AND_SAVE_MS = 10 * 60_000;

export interface BoxService { api: string; key: string }

export function boxServiceHere(): BoxService | null {
  const connection = computersConnection();
  return connection ? { api: connection.api.replace(/\/+$/, ""), key: computersKey(connection) } : null;
}

export interface OpenScreen { dog: string; idleMs: number; crowded: boolean; lostParts: boolean }

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? value as Record<string, unknown> : {};

const lostParts = (desktop: Record<string, unknown>): boolean => typeof desktop.restarts === "number" && desktop.restarts > 0;

export const openedBroken = (answer: unknown): boolean => lostParts(record(record(answer).desktop));

export function openScreensIn(view: unknown): OpenScreen[] {
  const { shards, maxDesktops } = record(view);
  if (!Array.isArray(shards)) return [];
  return shards.flatMap((shard) => {
    const status = record(record(shard).status);
    const desktops = Array.isArray(status.desktops) ? status.desktops.map(record) : [];
    const most = record(status.box).maxDesktops ?? maxDesktops;
    const crowded = typeof most === "number" && desktops.length >= most;
    return desktops.flatMap((desktop) => typeof desktop.dog === "string" ? [{ dog: desktop.dog, idleMs: typeof desktop.idleMs === "number" ? desktop.idleMs : 0, crowded, lostParts: lostParts(desktop) }] : []);
  });
}

export const saysBoxFull = (status: number, body: unknown): boolean => status === 429 && record(record(body).error).code === "box_full";

export async function closeBoxScreen(box: BoxService, dog: string, send: typeof fetch = fetch): Promise<boolean> {
  try {
    const response = await send(`${box.api}/box/desktops/${encodeURIComponent(dog)}`, { method: "DELETE", headers: { authorization: `Bearer ${box.key}`, accept: "application/json" }, signal: AbortSignal.timeout(CLOSE_AND_SAVE_MS) });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

const RESTING: ReadonlySet<WorkKind> = new Set(["idle", "stopped"]);

export const atRest = (dog: { work?: WorkState; tasks?: Array<{ work?: WorkState }> }): boolean =>
  [dog.work, ...(dog.tasks ?? []).map((task) => task.work)].every((work) => work === undefined || RESTING.has(work.kind));

export interface BoxRoom { make(): Promise<boolean> }

export function createBoxRoom(deps: { inUse(dog: string): boolean; service?: () => BoxService | null; send?: typeof fetch }): BoxRoom {
  const send = deps.send ?? fetch;
  const closing = new Set<string>();

  const longestUnused = (screens: OpenScreen[]): OpenScreen | undefined => screens
    .filter((screen) => screen.crowded && screen.idleMs >= JUST_USED_MS && !closing.has(screen.dog) && !deps.inUse(screen.dog))
    .sort((one, other) => other.idleMs - one.idleMs)[0];

  return {
    async make() {
      let box: BoxService | null = null;
      let screens: OpenScreen[] = [];
      try {
        box = (deps.service ?? boxServiceHere)();
        if (!box) return false;
        const response = await send(`${box.api}/box`, { headers: { authorization: `Bearer ${box.key}`, accept: "application/json" }, signal: AbortSignal.timeout(VIEW_MS) });
        if (!response.ok) return false;
        screens = openScreensIn(await response.json());
      } catch {
        return false;
      }
      if (!screens.some((screen) => screen.crowded)) return true;
      const unused = longestUnused(screens);
      if (!unused) return false;
      closing.add(unused.dog);
      try {
        return await closeBoxScreen(box, unused.dog, send);
      } finally {
        closing.delete(unused.dog);
      }
    },
  };
}
