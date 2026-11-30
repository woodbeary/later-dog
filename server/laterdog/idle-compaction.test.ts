import { describe, expect, it, vi } from "vitest";
import { IDLE_COMPACT_AGAIN_MS, IDLE_COMPACT_WAITING, IdleCompactions, compactIdleChat, idleCompactionLine, idleCompactionSettings, nearlyFull } from "./idle-compaction.ts";

const settings = { off: false, afterMs: 60_000, full: 0.8, tickMs: 1_000 };

function rig(facts: Record<string, number> = {}) {
  let now = 0;
  const busy = new Set<string>();
  const order: string[] = [];
  const releases: Array<() => void> = [];
  const deps = {
    facts: vi.fn(async (_botId: string, threadId: string) => ({ tokens: facts[threadId] ?? 240_000, fullAt: 252_000 })),
    free: vi.fn((_botId: string, threadId: string) => !busy.has(threadId)),
    compact: vi.fn((_botId: string, threadId: string) => new Promise<void>((resolve) => { order.push(threadId); releases.push(resolve); })),
    settings,
    now: () => now,
  };
  const idle = new IdleCompactions(deps);
  return { idle, deps, busy, order, releases, later: (ms: number) => { now += ms; } };
}

describe("compacting a chat while it is idle", () => {
  it("compacts a nearly full chat only after it has been idle a while", async () => {
    const { idle, deps, later } = rig();
    idle.ended("dog", "chat");
    await idle.tick();
    expect(deps.compact).not.toHaveBeenCalled();
    later(59_000);
    await idle.tick();
    expect(deps.compact).not.toHaveBeenCalled();
    later(1_000);
    void idle.tick();
    await vi.waitFor(() => expect(deps.compact).toHaveBeenCalledWith("dog", "chat"));
  });

  it("never compacts a chat whose turn started again, and waits while it is busy", async () => {
    const { idle, deps, busy, later, releases } = rig();
    idle.ended("dog", "chat");
    idle.started("chat");
    later(120_000);
    await idle.tick();
    expect(deps.compact).not.toHaveBeenCalled();
    idle.ended("dog", "chat");
    busy.add("chat");
    later(60_000);
    await idle.tick();
    expect(deps.compact).not.toHaveBeenCalled();
    busy.delete("chat");
    later(60_000);
    const ran = idle.tick();
    await vi.waitFor(() => expect(deps.compact).toHaveBeenCalledTimes(1));
    releases[0]!();
    await expect(ran).resolves.toBe("chat");
  });

  it("runs one at a time across all chats", async () => {
    const { idle, order, releases, later } = rig();
    idle.ended("dog", "a");
    idle.ended("dog", "b");
    later(60_000);
    const first = idle.tick();
    await vi.waitFor(() => expect(order).toEqual(["a"]));
    expect(idle.running).toBe("a");
    await idle.tick();
    expect(order).toEqual(["a"]);
    releases[0]!();
    await first;
    const second = idle.tick();
    await vi.waitFor(() => expect(order).toEqual(["a", "b"]));
    releases[1]!();
    await second;
    expect(idle.running).toBeNull();
  });

  it("leaves chats with room to spare alone, and does not compact the same chat again within the hour", async () => {
    const { idle, deps, later, releases } = rig({ roomy: 120_000 });
    idle.ended("dog", "roomy");
    idle.ended("dog", "full");
    later(60_000);
    const ran = idle.tick();
    await vi.waitFor(() => expect(deps.compact).toHaveBeenCalledTimes(1));
    releases[0]!();
    await ran;
    expect(deps.compact).toHaveBeenCalledWith("dog", "full");
    expect(idle.waiting()).toEqual([]);
    idle.ended("dog", "full");
    later(60_000);
    await idle.tick();
    expect(deps.compact).toHaveBeenCalledTimes(1);
    later(IDLE_COMPACT_AGAIN_MS);
    idle.ended("dog", "full");
    later(60_000);
    void idle.tick();
    await vi.waitFor(() => expect(deps.compact).toHaveBeenCalledTimes(2));
  });

  it("keeps a bounded list and gives up the slot when a compaction never settles", async () => {
    const { idle } = rig();
    for (let i = 0; i < IDLE_COMPACT_WAITING + 20; i += 1) idle.ended("dog", `c${i}`);
    expect(idle.waiting()).toHaveLength(IDLE_COMPACT_WAITING);
    let now = 0;
    const stuck = new IdleCompactions({ facts: async () => ({ tokens: 250_000, fullAt: 252_000 }), free: () => true, compact: () => new Promise<void>(() => {}),
      settings, now: () => now, limitMs: 20 });
    stuck.ended("dog", "x");
    now = 60_000;
    await expect(stuck.tick()).resolves.toBe("x");
    expect(stuck.running).toBeNull();
  });

  it("can be switched off and tuned from the environment", async () => {
    expect(idleCompactionSettings({})).toEqual({ off: false, afterMs: 4 * 60_000, full: 0.8, tickMs: 30_000 });
    expect(idleCompactionSettings({ LATERDOG_IDLE_COMPACTION: "off", LATERDOG_IDLE_COMPACT_AFTER_MS: "5", LATERDOG_IDLE_COMPACT_FULL: "0.5", LATERDOG_IDLE_COMPACT_TICK_MS: "2000" }))
      .toEqual({ off: true, afterMs: 1_000, full: 0.5, tickMs: 2_000 });
    const compact = vi.fn(async () => {});
    const off = new IdleCompactions({ facts: async () => ({ tokens: 250_000, fullAt: 252_000 }), free: () => true, compact, settings: { ...settings, off: true }, now: () => 1e9 });
    off.ended("dog", "x");
    await off.tick();
    expect(compact).not.toHaveBeenCalled();
  });

  it("judges fullness against where the engine would compact", () => {
    expect(nearlyFull({ tokens: 247_839, fullAt: 252_000 })).toBe(true);
    expect(nearlyFull({ tokens: 150_000, fullAt: 252_000 })).toBe(false);
    expect(nearlyFull({ tokens: 40_000, fullAt: 45_000 })).toBe(false);
    expect(nearlyFull({ fullAt: 252_000 })).toBe(false);
    expect(nearlyFull(undefined)).toBe(false);
  });

  it("asks the chat's own engine to compact and reports what it did", async () => {
    const signal = new AbortController().signal;
    let t = 0;
    const engine = { compactIdle: vi.fn(async () => { t += 3_000; return { kind: "compacted" as const, preTokens: 247_839, postTokens: 12_209 }; }) };
    const done = await compactIdleChat(engine, "dfdcdd02-c9ca", signal, () => t);
    expect(engine.compactIdle).toHaveBeenCalledWith("dfdcdd02-c9ca", signal);
    expect(done).toEqual({ outcome: { kind: "compacted", preTokens: 247_839, postTokens: 12_209 }, ms: 3_000 });
    expect(idleCompactionLine("dfdcdd02-c9ca", done.outcome, done.ms)).toBe("[idle-compaction] dfdcdd02 compacted while idle: 248K -> 12K tokens in 3 s");
    expect((await compactIdleChat({}, "x", signal)).outcome.kind).toBe("skipped");
    expect((await compactIdleChat({ compactIdle: async () => { throw new Error("gone"); } }, "x", signal)).outcome).toEqual({ kind: "failed", why: "gone" });
  });
});
