import type { WorkKind, WorkState } from "../../shared/work-state.ts";
import { computersConnection, computersKey } from "./cloud-computers.ts";

export const ROOM_TRIES = 4;
const JUST_USED_MS = 45_000;
const VIEW_MS = 15_000;
const CLOSE_AND_SAVE_MS = 10 * 60_000;
const SLOW_CLOSE_MS = 15_000;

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

async function openScreens(box: BoxService, send: typeof fetch): Promise<OpenScreen[] | null> {
  try {
    const response = await send(`${box.api}/box`, { headers: { authorization: `Bearer ${box.key}`, accept: "application/json" }, signal: AbortSignal.timeout(VIEW_MS) });
    return response.ok ? openScreensIn(await response.json()) : null;
  } catch {
    return null;
  }
}

export async function closeBoxScreen(box: BoxService, dog: string, send: typeof fetch = fetch, slowMs = SLOW_CLOSE_MS): Promise<boolean> {
  let status: number;
  try {
    const response = await send(`${box.api}/box/desktops/${encodeURIComponent(dog)}`, { method: "DELETE", headers: { authorization: `Bearer ${box.key}`, accept: "application/json" }, signal: AbortSignal.timeout(CLOSE_AND_SAVE_MS) });
    await response.body?.cancel();
    status = response.status;
  } catch {
    return false;
  }
  if (status !== 503) return status === 200;
  await new Promise((resolve) => setTimeout(resolve, slowMs));
  const left = await openScreens(box, send);
  return left !== null && !left.some((screen) => screen.dog === dog);
}

const RESTING: ReadonlySet<WorkKind> = new Set(["idle", "stopped"]);

export const atRest = (dog: { work?: WorkState; tasks?: Array<{ work?: WorkState }> }): boolean =>
  [dog.work, ...(dog.tasks ?? []).map((task) => task.work)].every((work) => work === undefined || RESTING.has(work.kind));

export interface BoxRoom { make(): Promise<boolean> }

export function createBoxRoom(deps: { inUse(dog: string): boolean; service?: () => BoxService | null; send?: typeof fetch; slowMs?: number }): BoxRoom {
  const send = deps.send ?? fetch;
  const closing = new Set<string>();

  const longestUnused = (screens: OpenScreen[]): OpenScreen | undefined => screens
    .filter((screen) => screen.crowded && screen.idleMs >= JUST_USED_MS && !closing.has(screen.dog) && !deps.inUse(screen.dog))
    .sort((one, other) => other.idleMs - one.idleMs)[0];

  return {
    async make() {
      let box: BoxService | null = null;
      try { box = (deps.service ?? boxServiceHere)(); } catch {}
      const screens = box && await openScreens(box, send);
      if (!box || !screens) return false;
      if (!screens.some((screen) => screen.crowded)) return true;
      const unused = longestUnused(screens);
      if (!unused) return false;
      closing.add(unused.dog);
      try {
        return await closeBoxScreen(box, unused.dog, send, deps.slowMs);
      } finally {
        closing.delete(unused.dog);
      }
    },
  };
}
