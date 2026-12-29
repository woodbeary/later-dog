import { describe, expect, it } from "vitest";

import { PeerJoinWaits, type PeerJoin, type PeerJoinFacts } from "./peer-join-waits.ts";

function facts(over: Partial<{ generation: string; queued: boolean; joining: boolean; state: PeerJoin }> = {}): PeerJoinFacts {
  const now = { generation: "turn-1", queued: true, joining: false, state: "join" as PeerJoin, ...over };
  return { generation: () => now.generation, queued: () => now.queued, joining: () => now.joining, state: () => now.state };
}

describe("a teammate's request that waits to join a dog's turn", () => {
  it("waits only when it arrives while the turn starts, waits on the person or holds an earlier question", () => {
    const waits = new PeerJoinWaits();
    expect(waits.waitToJoin("starting", "chat", "turn-1", "starting")).toBe(true);
    expect(waits.waitToJoin("on-person", "chat", "turn-1", "on-person")).toBe(true);
    expect(waits.waitToJoin("held", "chat", "turn-1", "held")).toBe(true);
    for (const state of ["account-wait", "busy", "free", "join"] as const) {
      expect(waits.waitToJoin(state, "chat", "turn-1", state)).toBe(false);
      expect(waits.waiting(state)).toBe(false);
    }
    expect(waits.waitToJoin("no-turn", "chat", undefined, "starting")).toBe(false);
  });

  it("goes on waiting while its turn waits for an account to recharge, and joins once the turn runs again", () => {
    const waits = new PeerJoinWaits();
    waits.waitToJoin("second", "chat", "turn-1", "starting");
    expect(waits.due(facts({ state: "account-wait" }))).toEqual([]);
    expect(waits.due(facts({ state: "starting" }))).toEqual([]);
    expect(waits.waiting("second")).toBe(true);
    expect(waits.due(facts({ state: "join" }))).toEqual([{ requestId: "second", state: "join" }]);
    expect(waits.waiting("second")).toBe(false);
  });

  it("goes on waiting behind an earlier question, and joins once that one is answered", () => {
    const waits = new PeerJoinWaits();
    waits.waitToJoin("second", "chat", "turn-1", "held");
    expect(waits.due(facts({ state: "held" }))).toEqual([]);
    expect(waits.waiting("second")).toBe(true);
    expect(waits.due(facts({ state: "join" }))).toEqual([{ requestId: "second", state: "join" }]);
  });

  it("follows its request when the request runs again on another account or after a recharge", () => {
    const waits = new PeerJoinWaits();
    waits.waitToJoin("second", "chat", "turn-1", "starting");
    expect(waits.followTurn("chat", "turn-2", true)).toEqual([]);
    expect(waits.due(facts({ generation: "turn-2", state: "starting" }))).toEqual([]);
    expect(waits.followTurn("chat", "turn-3", true)).toEqual([]);
    expect(waits.due(facts({ generation: "turn-3", state: "join" }))).toEqual([{ requestId: "second", state: "join" }]);
  });

  it("lets go when another request takes the chat, so it runs as its own turn", () => {
    const waits = new PeerJoinWaits();
    waits.waitToJoin("second", "chat", "turn-1", "starting");
    expect(waits.followTurn("chat", "turn-2", false)).toEqual(["second"]);
    expect(waits.waiting("second")).toBe(false);
    expect(waits.due(facts({ generation: "turn-2" }))).toEqual([]);
  });

  it("lets go when the chat's turn changed without it, or the request already started or ended", () => {
    const moved = new PeerJoinWaits();
    moved.waitToJoin("second", "chat", "turn-1", "starting");
    expect(moved.due(facts({ generation: "turn-9" }))).toEqual([]);
    expect(moved.waiting("second")).toBe(false);
    const started = new PeerJoinWaits();
    started.waitToJoin("second", "chat", "turn-1", "starting");
    expect(started.due(facts({ queued: false }))).toEqual([]);
    expect(started.waiting("second")).toBe(false);
  });

  it("hands back a turn that ended or became busy, without joining it", () => {
    const waits = new PeerJoinWaits();
    waits.waitToJoin("free", "chat", "turn-1", "starting");
    expect(waits.due(facts({ state: "free" }))).toEqual([{ requestId: "free", state: "free" }]);
    waits.waitToJoin("busy", "chat", "turn-1", "on-person");
    expect(waits.due(facts({ state: "busy" }))).toEqual([{ requestId: "busy", state: "busy" }]);
  });

  it("leaves a request that is joining right now in place", () => {
    const waits = new PeerJoinWaits();
    waits.waitToJoin("second", "chat", "turn-1", "starting");
    expect(waits.due(facts({ joining: true }))).toEqual([]);
    expect(waits.waiting("second")).toBe(true);
  });

  it("leaves other chats' waits alone when a turn starts", () => {
    const waits = new PeerJoinWaits();
    waits.waitToJoin("here", "chat", "turn-1", "starting");
    waits.waitToJoin("there", "other", "turn-7", "starting");
    expect(waits.followTurn("chat", "turn-2", false)).toEqual(["here"]);
    expect(waits.waiting("there")).toBe(true);
  });
});
