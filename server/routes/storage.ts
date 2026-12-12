import type { HomeSpaceAnswer, HomeSpaceCleanAnswer, HomeSpaceState } from "../../shared/home-space.ts";
import { fromLocalTools, type RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const CLEAN_ANSWER_MS = 45_000;

type CleanRun = { freedBytes: number } | null;

export interface StorageRouteDeps {
  storage(): object;
  space(): HomeSpaceState | null;
  clean(): CleanRun | Promise<CleanRun>;
  measure(): boolean;
  answerWithinMs?: number;
}

export interface OneAtATime<T> {
  run(): Promise<T>;
  running(): boolean;
}

export function ownerSeesSpace(auth: RequestAuth): boolean {
  return auth.scopes.includes("admin") && !fromLocalTools(auth);
}

export function oneAtATime<T>(work: () => T | Promise<T>): OneAtATime<T> {
  let current: Promise<T> | null = null;
  return {
    run() {
      if (current) return current;
      const started = Promise.resolve().then(work).finally(() => { if (current === started) current = null; });
      current = started;
      return started;
    },
    running: () => current !== null,
  };
}

const NOT_YET = Symbol("not yet");

async function within<T>(work: Promise<T>, ms: number): Promise<T | typeof NOT_YET> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof NOT_YET>((resolve) => { timer = setTimeout(() => resolve(NOT_YET), ms); });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

export function createStorageRoutes(deps: StorageRouteDeps): RouteHandler {
  const cleaner = oneAtATime(() => deps.clean());
  const spaceAnswer = (auth: RequestAuth): HomeSpaceAnswer => ({ space: ownerSeesSpace(auth) ? deps.space() : null, cleaning: cleaner.running() });
  return async ({ res, path, method, auth, json }) => {
    if (method === "GET" && path === "/api/storage") return json(res, 200, { ...deps.storage(), ...spaceAnswer(auth) });
    if (method === "GET" && path === "/api/storage/space") return json(res, 200, spaceAnswer(auth));
    if (method === "POST" && path === "/api/storage/clean") {
      let outcome: CleanRun | typeof NOT_YET;
      try {
        outcome = await within(cleaner.run(), deps.answerWithinMs ?? CLEAN_ANSWER_MS);
      } catch (error) {
        return json(res, 500, { error: `Freeing space didn't finish: ${error instanceof Error ? error.message : String(error)}` });
      }
      const answer: HomeSpaceCleanAnswer = { run: outcome === NOT_YET ? null : outcome, running: cleaner.running() };
      return json(res, 200, { ...answer, storage: { ...deps.storage(), ...spaceAnswer(auth) } });
    }
    if (method === "POST" && path === "/api/storage/measure") return json(res, 200, { started: deps.measure() });
    return PASS;
  };
}
