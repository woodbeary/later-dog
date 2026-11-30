import { describe, expect, it } from "vitest";

import type { DogRest } from "../laterdog/dog-rest.ts";
import type { BotRecord } from "../store.ts";
import { createDogRestRoute, DELETE_DOG_PATH, DELETE_NEEDS_FULL_ACCESS, RESTORE_DOG_PATH } from "./dog-rest.ts";
import { PASS } from "./table.ts";

const dog = (id: string, name: string) => ({ id, name }) as BotRecord;

function harness(full = true, owns = true) {
  const dogs = new Map([["main", dog("main", "Main")], ["caller", dog("caller", "Caller")], ["ledger", dog("ledger", "Ledger")]]);
  const rests: DogRest[] = [];
  const handler = createDogRestRoute({
    ownsThread: () => owns,
    fullAccess: () => full,
    rests: () => rests,
    restore: (botId) => {
      const index = rests.findIndex((rest) => rest.botId === botId);
      if (index === -1) return null;
      const [rest] = rests.splice(index, 1);
      return { name: rest!.name };
    },
    dog: (id) => dogs.get(id) ?? null,
    mainBotId: () => "main",
    rest: async (target, by) => { rests.push({ botId: target.id, name: target.name, at: 1, by, hiddenBefore: false, routines: [], webhooks: [] }); },
  });
  const call = async (method: string, path: string, body: unknown = {}) => {
    let answer: { status: number; body: unknown } | null = null;
    const result = await handler({ req: {} as never, res: {} as never, url: new URL(`http://x${path}`), path, method, sender: dogs.get("caller")!, threadId: "t", capability: {},
      json: ((_res: unknown, status: number, out: unknown) => { answer = { status, body: out }; }) as never, readBody: async () => body });
    return result === PASS ? PASS : answer;
  };
  return { call, rests };
}

describe("a dog deleting and restoring another dog", () => {
  it("rests another dog with Full access, lists and restores it by name, and refuses the main dog, itself and a second delete", async () => {
    const { call, rests } = harness();
    expect(await call("POST", DELETE_DOG_PATH, { targetId: "ledger" })).toEqual({ status: 200, body: { ok: true, name: "Ledger", restorable: true } });
    expect(await call("POST", DELETE_DOG_PATH, { targetId: "ledger" })).toMatchObject({ status: 409 });
    expect(await call("POST", DELETE_DOG_PATH, { targetId: "main" })).toMatchObject({ status: 409 });
    expect(await call("POST", DELETE_DOG_PATH, { targetId: "caller" })).toMatchObject({ status: 409 });
    expect(await call("POST", DELETE_DOG_PATH, { targetId: "nobody" })).toMatchObject({ status: 404 });
    expect(await call("POST", RESTORE_DOG_PATH, {})).toEqual({ status: 200, body: { deleted: [{ id: "ledger", name: "Ledger", at: 1 }] } });
    expect(await call("POST", RESTORE_DOG_PATH, { targetId: "ledger" })).toEqual({ status: 200, body: { ok: true, name: "Ledger" } });
    expect(rests).toEqual([]);
    expect(await call("POST", RESTORE_DOG_PATH, { targetId: "ledger" })).toMatchObject({ status: 404 });
    expect(await call("GET", DELETE_DOG_PATH)).toBe(PASS);
  });

  it("needs Full access to delete and the caller's own conversation for both", async () => {
    expect(await harness(false).call("POST", DELETE_DOG_PATH, { targetId: "ledger" })).toEqual({ status: 403, body: { error: DELETE_NEEDS_FULL_ACCESS } });
    expect(await harness(true, false).call("POST", RESTORE_DOG_PATH, {})).toMatchObject({ status: 403 });
  });
});
