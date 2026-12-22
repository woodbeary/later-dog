import { lstatSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../atomic.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "../routes/table.ts";
import { ROOM_TRIES, saysBoxFull, type BoxRoom } from "./box-room.ts";
import { ComputersConfigError, computersConnection, computersKey } from "./cloud-computers.ts";
import { refusedBeforeRunning } from "./computer-runs.ts";
import { neverConnected } from "./unanswered-commands.ts";
import type { RemoteExec } from "./page-tools.ts";

const DOG = /^[\w-]{1,64}$/;
const FILE_LIMIT = 256 * 1024;
const RUN_TIMEOUT_MS = 330_000;
const RESULT_LIMIT = 8 * 1024 * 1024;

export interface BoxPlaces {
  screens: Set<string>;
  work: Set<string>;
}

const dogsIn = (value: unknown): string[] => Array.isArray(value) ? value.filter((dog): dog is string => typeof dog === "string" && DOG.test(dog)) : [];

export function readBoxPlaces(file: string): BoxPlaces {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > FILE_LIMIT) return { screens: new Set(), work: new Set() };
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; dogs?: unknown; work?: unknown };
    const screens = new Set(dogsIn(parsed.dogs));
    const work = parsed.version === 2 ? new Set(dogsIn(parsed.work).filter((dog) => screens.has(dog))) : new Set(screens);
    return { screens, work };
  } catch {
    return { screens: new Set(), work: new Set() };
  }
}

export const readBoxScreens = (file: string): Set<string> => readBoxPlaces(file).screens;

function writeBoxPlaces(file: string, places: BoxPlaces): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${JSON.stringify({ version: 2, dogs: [...places.screens].sort(), work: [...places.work].sort() })}\n`, { mode: 0o600 });
}

export function setBoxScreen(file: string, dog: string, on: boolean): Set<string> {
  const places = readBoxPlaces(file);
  if (on) places.screens.add(dog);
  else { places.screens.delete(dog); places.work.delete(dog); }
  writeBoxPlaces(file, places);
  return places.screens;
}

export function setBoxWork(file: string, dog: string, on: boolean): BoxPlaces {
  const places = readBoxPlaces(file);
  if (on) { places.screens.add(dog); places.work.add(dog); } else places.work.delete(dog);
  writeBoxPlaces(file, places);
  return places;
}

export const screensOnBox = (file: string, dog: string): boolean => DOG.test(dog) && readBoxPlaces(file).screens.has(dog);
export const workOnBoxIn = (file: string, dog: string): boolean => DOG.test(dog) && readBoxPlaces(file).work.has(dog);

let boxScreensFile: string | undefined;
let boxPlacesSeen: { stamp: string; places: BoxPlaces } | undefined;

export function useBoxScreens(file: string | undefined): void {
  boxScreensFile = file;
  boxPlacesSeen = undefined;
}

function currentPlaces(): BoxPlaces | undefined {
  if (!boxScreensFile) return undefined;
  let stamp = "none";
  try { const stat = statSync(boxScreensFile); stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`; } catch {}
  if (boxPlacesSeen?.stamp !== stamp) boxPlacesSeen = { stamp, places: stamp === "none" ? { screens: new Set(), work: new Set() } : readBoxPlaces(boxScreensFile) };
  return boxPlacesSeen.places;
}

export function screenOnBox(dog: string): boolean {
  return DOG.test(dog) && Boolean(currentPlaces()?.screens.has(dog));
}

export function workOnBox(dog: string): boolean {
  return DOG.test(dog) && Boolean(currentPlaces()?.work.has(dog));
}

export function boxScreenExec(dog: string, send: typeof fetch = fetch, room?: BoxRoom): RemoteExec {
  if (!DOG.test(dog)) throw new Error("invalid dog id");
  return async (command, signal) => {
    const connection = computersConnection();
    if (!connection) return { ok: false, exitCode: null, stdout: "", stderr: "later.dog's own cloud computers are not set up on this installation", refused: true };
    let response: Response;
    let body: Record<string, unknown>;
    let roomTries = ROOM_TRIES;
    do {
      try {
        response = await send(`${connection.api}/box/desktops/${encodeURIComponent(dog)}/run`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${computersKey(connection)}` },
          body: JSON.stringify({ command, timeoutMs: 300_000 }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(RUN_TIMEOUT_MS)]),
        });
      } catch (error) {
        if (signal.aborted) throw error;
        return { ok: false, exitCode: null, stdout: "", stderr: "The personal box did not answer.", ...(neverConnected(error) || error instanceof ComputersConfigError ? { refused: true } : {}) };
      }
      const text = (await response.text()).slice(0, RESULT_LIMIT);
      body = {};
      try { body = JSON.parse(text) as Record<string, unknown>; } catch {}
    } while (saysBoxFull(response.status, body) && roomTries-- > 0 && !signal.aborted && await room?.make() && !signal.aborted);
    if (!response.ok) {
      const { message, code } = (body.error && typeof body.error === "object" ? body.error : {}) as { message?: unknown; code?: unknown };
      const refused = refusedBeforeRunning(response.status, typeof code === "string" ? code : undefined);
      return { ok: false, exitCode: null, stdout: "", stderr: typeof message === "string" ? message : `The personal box answered ${response.status}.`, ...(refused ? { refused: true } : {}) };
    }
    return {
      ok: body.ok === true,
      exitCode: typeof body.exitCode === "number" ? body.exitCode : null,
      stdout: typeof body.stdout === "string" ? body.stdout : "",
      stderr: typeof body.stderr === "string" ? body.stderr : "",
    };
  };
}

export function createBoxScreenRoutes(deps: { file: string; allowed(auth: RequestAuth): boolean; dogExists(id: string): boolean }): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const match = /^\/api\/laterdog\/box-screens(?:\/([\w-]{1,64}))?$/.exec(path);
    if (!match) return PASS;
    if (!deps.allowed(auth)) return json(res, 403, { error: "Only the owner can choose where dogs' screens run." });
    res.setHeader("cache-control", "no-store");
    const dog = match[1];
    if (!dog) {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      const places = readBoxPlaces(deps.file);
      return json(res, 200, { dogs: [...places.screens], work: [...places.work] });
    }
    if (!deps.dogExists(dog)) return json(res, 404, { error: "No such dog." });
    const answer = () => { const places = readBoxPlaces(deps.file); return { dog, box: places.screens.has(dog), work: places.work.has(dog) }; };
    if (method === "GET") return json(res, 200, answer());
    if (method !== "PUT") return json(res, 405, { error: "method not allowed" });
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return json(res, 415, { error: "content-type must be application/json" });
    const body = await readBody(req, 1024).catch(() => null) as { box?: unknown; work?: unknown } | null;
    if (typeof body?.box !== "boolean") return json(res, 400, { error: "box must be true or false" });
    if (body.work !== undefined && typeof body.work !== "boolean") return json(res, 400, { error: "work must be true or false" });
    if (body.work === true && !body.box) return json(res, 400, { error: "A dog's commands and engine can be on the box only while its browser is too." });
    setBoxScreen(deps.file, dog, body.box);
    if (body.box && body.work !== undefined) setBoxWork(deps.file, dog, body.work);
    return json(res, 200, answer());
  };
}
