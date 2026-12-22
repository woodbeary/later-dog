import { boxServiceHere, type BoxService } from "./box-room.ts";
import { neverConnected } from "./unanswered-commands.ts";

export type CopyKind = "day" | "before";
export interface CopyName { kind: CopyKind; name: string }
export interface BoxCopy extends CopyName { savedAt: string; bytes: number }
export type WentBack =
  | { went: true | "at next use"; copy: CopyName; savedAt: string; before?: string }
  | { went: false; why: string; stopped?: true };
export interface GoingBack { copy: CopyName; startedAt: number }
export interface LastReturn { copy: CopyName; at: number; went: WentBack }
export interface CopiesView { copies: BoxCopy[]; going: GoingBack | null; last: LastReturn | null }
export interface Answered { status: number; body: unknown }

export const LIST_MS = 15_000;
export const GO_BACK_MS = 3 * 60 * 60_000;
export const LAST_SHOWN_MS = 10 * 60_000;

const GIVEN_AFTER_CLOSING: ReadonlySet<string> = new Set(["could not save", "could not keep the current state", "changed", "working", "unknown"]);

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? (value as Record<string, unknown>) : {});

export function copyIn(value: unknown): CopyName | null {
  const { kind, name } = record(value);
  if (typeof name !== "string") return null;
  if (kind === "day" && DAY.test(name)) return { kind, name };
  if (kind === "before" && MOMENT.test(name)) return { kind, name };
  return null;
}

export function copiesIn(body: unknown): BoxCopy[] {
  const { copies } = record(body);
  if (!Array.isArray(copies)) return [];
  return copies.flatMap((one) => {
    const copy = copyIn(one);
    const { savedAt, bytes } = record(one);
    return copy && typeof savedAt === "string" && typeof bytes === "number" ? [{ ...copy, savedAt, bytes }] : [];
  });
}

export function wentBackIn(body: unknown): WentBack | null {
  const went = record(record(body).went);
  if (went.went === false) return typeof went.why === "string" ? { went: false, why: went.why, ...(went.stopped === true ? { stopped: true as const } : {}) } : null;
  const copy = copyIn(went.copy);
  if ((went.went !== true && went.went !== "at next use") || !copy || typeof went.savedAt !== "string") return null;
  return { went: went.went, copy, savedAt: went.savedAt, ...(typeof went.before === "string" && MOMENT.test(went.before) ? { before: went.before } : {}) };
}

const turnedAway = (response: Response, body: unknown): boolean => !response.ok && typeof record(record(body).error).code === "string";

export interface BoxCopiesDeps {
  onBox(dog: string): boolean;
  working(dog: string): boolean;
  wentBack?(dog: string, went: WentBack): void;
  box?: () => BoxService | null;
  send?: typeof fetch;
  now?: () => number;
}

export function createBoxCopies(deps: BoxCopiesDeps) {
  const service = deps.box ?? boxServiceHere;
  const send = deps.send ?? fetch;
  const now = deps.now ?? Date.now;
  const going = new Map<string, GoingBack>();
  const last = new Map<string, LastReturn>();
  const runs = new Map<string, Promise<void>>();

  const view = (dog: string, copies: BoxCopy[]): CopiesView => {
    const shown = last.get(dog);
    return { copies, going: going.get(dog) ?? null, last: shown && now() - shown.at < LAST_SHOWN_MS ? shown : null };
  };

  async function ask(box: BoxService, dog: string, copy: CopyName): Promise<WentBack> {
    let nothingDone = false;
    try {
      const response = await send(`${box.api}/box/desktops/${encodeURIComponent(dog)}/go-back`, {
        method: "POST",
        headers: { authorization: `Bearer ${box.key}`, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ copy, stop: true }),
        signal: AbortSignal.timeout(GO_BACK_MS),
      });
      const body: unknown = JSON.parse(await response.text());
      const went = wentBackIn(body);
      if (went) return went.went === false && GIVEN_AFTER_CLOSING.has(went.why) ? { ...went, stopped: true } : went;
      nothingDone = turnedAway(response, body);
    } catch (error) {
      nothingDone = neverConnected(error);
    }
    return { went: false, why: nothingDone ? "box not answering" : "outcome unknown" };
  }

  return {
    async list(dog: string): Promise<Answered> {
      const box = deps.onBox(dog) ? service() : null;
      if (!box) return { status: 200, body: view(dog, []) };
      try {
        const response = await send(`${box.api}/box/desktops/${encodeURIComponent(dog)}/copies`, { headers: { authorization: `Bearer ${box.key}`, accept: "application/json" }, signal: AbortSignal.timeout(LIST_MS) });
        if (!response.ok) return { status: 502, body: { error: "The saved copies could not be read." } };
        return { status: 200, body: view(dog, copiesIn(await response.json())) };
      } catch {
        return { status: 502, body: { error: "The saved copies could not be read." } };
      }
    },

    goBack(dog: string, body: unknown): Answered {
      const copy = copyIn(record(body).copy);
      if (!copy) return { status: 400, body: { error: "Name a saved copy by its kind and name." } };
      const box = deps.onBox(dog) ? service() : null;
      if (!box) return { status: 409, body: { error: "This dog's computer keeps no saved copies.", code: "none" } };
      if (going.has(dog)) return { status: 409, body: { error: "This dog's computer is already going back.", code: "going" } };
      if (deps.working(dog)) return { status: 409, body: { error: "This dog is working. Stop it or wait for it to finish, then go back.", code: "working" } };
      const started: GoingBack = { copy, startedAt: now() };
      going.set(dog, started);
      last.delete(dog);
      runs.set(dog, ask(box, dog, copy).then((went) => {
        going.delete(dog);
        runs.delete(dog);
        last.set(dog, { copy, at: now(), went });
        deps.wentBack?.(dog, went);
      }));
      return { status: 202, body: { going: started } };
    },

    settled: (dog: string): Promise<void> => runs.get(dog) ?? Promise.resolve(),
  };
}

export type BoxCopies = ReturnType<typeof createBoxCopies>;
