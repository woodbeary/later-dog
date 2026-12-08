import { describe, expect, it } from "vitest";

import type { WireMessage } from "../../shared/wire.ts";
import { createHelperPulse, helperPulsePrompt, lastHeardAt, PULSE_GAP_MS, PULSE_LONG_MS, PULSE_SILENT_MS, PULSE_STALL_MS, type PulseHelper } from "./helper-pulse.ts";

const MINUTE = 60_000;
const START = Date.parse("2026-12-07T20:00:00Z");

function harness(options: { helpers?: PulseHelper[]; heardAt?: number; ready?: boolean; fail?: boolean } = {}) {
  let now = START;
  const state = { helpers: options.helpers ?? [], heardAt: options.heardAt, ready: options.ready ?? true, fail: options.fail ?? false };
  const delivered: Array<{ at: number; prompt: string }> = [];
  const pulse = createHelperPulse({
    chats: () => [{ botId: "heloc", threadId: "chat" }],
    helpers: () => state.helpers,
    heardAt: () => state.heardAt,
    ready: () => state.ready,
    deliver: async (_botId, _threadId, prompt) => {
      if (state.fail) throw new Error("busy");
      delivered.push({ at: now, prompt });
    },
    now: () => now,
  });
  const at = async (minutes: number) => {
    now = START + minutes * MINUTE;
    const pulsed = pulse.sweep();
    await new Promise((resolve) => setImmediate(resolve));
    return pulsed.map((entry) => entry.reason.kind);
  };
  return { state, delivered, at, setNow: (minutes: number) => { now = START + minutes * MINUTE; } };
}

const pull = (lastMinute: number, startMinute = 0): PulseHelper => ({ id: "pull", label: "Pull the loans", startedAt: START + startMinute * MINUTE, lastActivityAt: START + lastMinute * MINUTE });

describe("the helper check-in pulse", () => {
  it("uses the agreed thresholds", () => {
    expect([PULSE_STALL_MS, PULSE_SILENT_MS, PULSE_LONG_MS, PULSE_GAP_MS].map((ms) => ms / MINUTE)).toEqual([10, 20, 20, 20]);
  });

  it("checks in once when a helper has made no progress for 10 minutes, and not again for the same stall", async () => {
    const { delivered, at } = harness({ helpers: [pull(0)], heardAt: START });
    expect(await at(9)).toEqual([]);
    expect(await at(10)).toEqual(["stalled"]);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.prompt).toContain('your helper "Pull the loans" has done nothing for 10 minutes');
    for (const minute of [11, 31, 52, 90]) expect(await at(minute)).toEqual([]);
    expect(delivered).toHaveLength(1);
  });

  it("checks in once when a helper has run 20 minutes and the person has heard nothing for 20", async () => {
    const { state, delivered, at } = harness({ helpers: [pull(0)], heardAt: START });
    for (const minute of [5, 10, 15, 19]) {
      state.helpers = [pull(minute)];
      expect(await at(minute)).toEqual([]);
    }
    state.helpers = [pull(20)];
    expect(await at(20)).toEqual(["quiet"]);
    expect(delivered[0]!.prompt).toContain("has been working for 20 minutes and the person has not heard from you for 20");
    state.helpers = [pull(41)];
    expect(await at(41)).toEqual([]);
  });

  it("does not check in when the dog spoke recently", async () => {
    const { state, delivered, at } = harness({ helpers: [pull(0)], heardAt: START + 15 * MINUTE });
    state.helpers = [pull(24)];
    expect(await at(25)).toEqual([]);
    state.heardAt = START + 25 * MINUTE;
    state.helpers = [pull(30)];
    expect(await at(30)).toEqual([]);
    state.heardAt = START + 1 * MINUTE;
    state.helpers = [pull(0)];
    expect(await at(12)).toEqual(["stalled"]);
    expect(delivered).toHaveLength(1);
    const late = harness({ helpers: [pull(0)], heardAt: START + 11 * MINUTE });
    expect(await late.at(12)).toEqual([]);
  });

  it("never checks in while a turn runs, and checks in once the turn is over", async () => {
    const { state, delivered, at } = harness({ helpers: [pull(0)], heardAt: START, ready: false });
    expect(await at(10)).toEqual([]);
    expect(await at(14)).toEqual([]);
    expect(delivered).toHaveLength(0);
    state.ready = true;
    expect(await at(15)).toEqual(["stalled"]);
    expect(delivered).toHaveLength(1);
  });

  it("checks in at most once per chat in 20 minutes", async () => {
    const { state, delivered, at } = harness({ helpers: [pull(0)], heardAt: START });
    expect(await at(10)).toEqual(["stalled"]);
    state.helpers = [pull(11)];
    expect(await at(21)).toEqual([]);
    expect(await at(29)).toEqual([]);
    expect(await at(30)).toEqual(["stalled"]);
    expect(delivered.map((entry) => (entry.at - START) / MINUTE)).toEqual([10, 30]);
  });

  it("stops once no helper is running", async () => {
    const { state, delivered, at } = harness({ helpers: [pull(0)], heardAt: START });
    state.helpers = [];
    for (const minute of [10, 20, 40, 60]) expect(await at(minute)).toEqual([]);
    expect(delivered).toHaveLength(0);
    state.helpers = [pull(60, 60)];
    expect(await at(69)).toEqual([]);
    expect(await at(70)).toEqual(["stalled"]);
  });

  it("tries again after the 20 minutes when a check-in could not be delivered", async () => {
    const { state, delivered, at } = harness({ helpers: [pull(0)], heardAt: START, fail: true });
    expect(await at(10)).toEqual(["stalled"]);
    state.fail = false;
    expect(await at(11)).toEqual([]);
    expect(await at(30)).toEqual(["stalled"]);
    expect(delivered).toHaveLength(1);
  });

  it("asks the dog to check the tool and the work's own log and answer in one short line", () => {
    const prompt = helperPulsePrompt({ kind: "stalled", key: "k", helper: pull(0), quietMs: 12 * MINUTE });
    expect(prompt).toMatch(/^\[later\.dog note, not typed by the person: /);
    expect(prompt).toContain("Call check_helpers and look where the work writes its progress");
    expect(prompt).toContain("tell the person in one short line where things stand or what is stuck, saying what you checked");
    expect(prompt).toContain("If it has stalled and you can fix it, do.");
  });

  it("counts the person as having heard from the dog only at its last written line or file", () => {
    const path = [
      { id: "1", role: "user", kind: "text", text: "well?", at: 1 },
      { id: "2", role: "bot", kind: "text", text: "Still pulling.", at: 2 },
      { id: "3", role: "bot", kind: "activity", tool: { name: "Read", ok: true }, at: 3 },
      { id: "4", role: "bot", kind: "text", text: " ", at: 4 },
    ] as WireMessage[];
    expect(lastHeardAt(path)).toBe(2);
    expect(lastHeardAt([...path, { id: "5", role: "bot", kind: "text", text: "", attachments: [{ name: "a.csv" }], at: 5 } as unknown as WireMessage])).toBe(5);
    expect(lastHeardAt([])).toBeUndefined();
  });
});
