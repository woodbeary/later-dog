import { describe, expect, it } from "vitest";
import type { EngineWarmOutcome } from "../contracts.ts";
import { createWarmOnIntent } from "./warm-on-intent.ts";

function harness(answer: () => Promise<EngineWarmOutcome> | null = () => Promise.resolve("started")) {
  let clock = 1_000_000;
  const asked: string[] = [];
  const intent = createWarmOnIntent({ now: () => clock, warm: (botId, threadId) => { asked.push(`${botId}/${threadId}`); return answer(); } },
    { repeatMs: 45_000, startsPerMinute: 3, atOnce: 2 });
  return { intent, asked, advance: (ms: number) => { clock += ms; } };
}

describe("starting a chat's engine when the person starts typing", () => {
  it("asks the engine once per chat while the person keeps typing, then again after a quiet while", async () => {
    const { intent, asked, advance } = harness();
    expect(await intent.intent("jo", "dog", "t1")).toBe("started");
    advance(10_000);
    expect(await intent.intent("jo", "dog", "t1")).toBe("repeat");
    advance(40_000);
    expect(await intent.intent("jo", "dog", "t1")).toBe("started");
    expect(asked).toEqual(["dog/t1", "dog/t1"]);
  });

  it("caps engine starts per person each minute and at once, and never counts a chat that was already warm", async () => {
    const { intent, asked, advance } = harness();
    for (const chat of ["t1", "t2", "t3"]) expect(await intent.intent("jo", "dog", chat)).toBe("started");
    expect(await intent.intent("jo", "dog", "t4")).toBe("capped");
    expect(await intent.intent("sam", "dog", "t4")).toBe("started");
    advance(61_000);
    expect(await intent.intent("jo", "dog", "t4")).toBe("started");
    expect(asked).toHaveLength(5);

    const releases: Array<(outcome: EngineWarmOutcome) => void> = [];
    const slow = harness(() => new Promise((resolve) => { releases.push(resolve); }));
    const one = slow.intent.intent("jo", "dog", "a");
    const two = slow.intent.intent("jo", "dog", "b");
    expect(await slow.intent.intent("jo", "dog", "c")).toBe("capped");
    for (const release of releases) release("started");
    expect(await Promise.all([one, two])).toEqual(["started", "started"]);

    const warm = harness(() => Promise.resolve("warm"));
    for (const chat of ["a", "b", "c", "d", "e"]) expect(await warm.intent.intent("jo", "dog", chat)).toBe("warm");
    expect(warm.intent.counts()).toMatchObject({ warm: 5, capped: 0 });
  });

  it("says when the chat's engine cannot start ahead and counts a failed start against the cap", async () => {
    const none = harness(() => null);
    expect(await none.intent.intent("jo", "dog", "t1")).toBe("unsupported");
    const failing = harness(() => Promise.reject(new Error("no pool")));
    for (const chat of ["a", "b", "c"]) expect(await failing.intent.intent("jo", "dog", chat)).toBe("failed");
    expect(await failing.intent.intent("jo", "dog", "d")).toBe("capped");
  });

  it("starts bringing the chat's saved files back on every fresh intent, even when the engine has nothing to start ahead", async () => {
    let clock = 1_000_000;
    const prepared: string[] = [];
    const intent = createWarmOnIntent({ now: () => clock, warm: () => Promise.resolve("unknown"), prepare: (botId, threadId) => { prepared.push(`${botId}/${threadId}`); } },
      { repeatMs: 45_000, startsPerMinute: 1, atOnce: 1 });
    expect(await intent.intent("jo", "dog", "t1")).toBe("unknown");
    expect(await intent.intent("jo", "dog", "t1")).toBe("repeat");
    clock += 46_000;
    expect(await intent.intent("jo", "dog", "t1")).toBe("unknown");
    expect(prepared).toEqual(["dog/t1", "dog/t1"]);
  });
});
