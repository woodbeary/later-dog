import { describe, expect, it } from "vitest";
import type { SteerOutcome } from "../contracts.ts";
import { steerParkedResume } from "./resume-steer.ts";

const quick = { attempts: 3, delayMs: 0 };

function turn(outcomes: SteerOutcome[], options: { readsAt?: number; running?: () => boolean } = {}) {
  const reads: Array<() => void> = [];
  let calls = 0;
  return {
    reads,
    calls: () => calls,
    steer: async (onRead: () => void) => {
      const outcome = outcomes[Math.min(calls, outcomes.length - 1)]!;
      if (calls === (options.readsAt ?? -1)) reads.push(onRead);
      calls += 1;
      return outcome;
    },
    running: options.running ?? (() => true),
  };
}

describe("a resume that reaches a dog while its turn is still running", () => {
  it("is handed into the running turn, and the parked copy goes once the engine reads it", async () => {
    const parked = new Map([["chat:card", { prompt: "the person submitted the form" }]]);
    const entry = parked.get("chat:card")!;
    const running = turn(["steered"], { readsAt: 0 });
    expect(await steerParkedResume(parked, "chat:card", entry, running, quick)).toBe("steered");
    expect(parked.has("chat:card")).toBe(true);
    running.reads[0]!();
    expect(parked.has("chat:card")).toBe(false);
  });

  it("stays parked for the turn's end when the engine never reads it", async () => {
    const parked = new Map([["chat:card", { prompt: "handed back" }]]);
    expect(await steerParkedResume(parked, "chat:card", parked.get("chat:card")!, turn(["steered"]), quick)).toBe("steered");
    expect(parked.has("chat:card")).toBe(true);
  });

  it("stays parked when the engine refuses it every time, and stops asking once the turn ends", async () => {
    const parked = new Map([["chat:card", { prompt: "handed back" }]]);
    let running = true;
    const refusing = turn(["refused"], { running: () => running });
    const outcome = steerParkedResume(parked, "chat:card", parked.get("chat:card")!, refusing, quick);
    running = false;
    expect(await outcome).toBe("refused");
    expect(refusing.calls()).toBe(1);
    expect(parked.has("chat:card")).toBe(true);
  });

  it("tries again while the turn runs, and a late read still clears it", async () => {
    const parked = new Map([["chat:card", { prompt: "connected" }]]);
    const retried = turn(["refused", "steered"], { readsAt: 1 });
    expect(await steerParkedResume(parked, "chat:card", parked.get("chat:card")!, retried, quick)).toBe("steered");
    retried.reads[0]!();
    expect(parked.size).toBe(0);
  });

  it("never clears a newer resume parked under the same card", async () => {
    const first = { prompt: "handed back" };
    const parked = new Map([["chat:card", first]]);
    const running = turn(["steered"], { readsAt: 0 });
    await steerParkedResume(parked, "chat:card", first, running, quick);
    const newer = { prompt: "skipped" };
    parked.set("chat:card", newer);
    running.reads[0]!();
    expect(parked.get("chat:card")).toBe(newer);
  });
});
