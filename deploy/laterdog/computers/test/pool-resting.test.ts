import { expect, it, vi } from "vitest";
import { type AgentStatus, loadFrom } from "../src/pool-host";
import { HEADROOM_ENGINES, MINUTE, observe, place, planScale, poolSettings, type PoolHostRecord } from "../src/pool-policy";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

const GIB = 1024 ** 3;
const settings = poolSettings({ POOL_HOSTS_MAX: "4" });

function status(working: number, resting: number): AgentStatus {
  const engine = (chat: string, rests: boolean) => ({ chat, attached: true, resting: rests, memoryBytes: 0.8 * GIB });
  return {
    host: { limitBytes: 12 * GIB, usedBytes: (working + resting) * 0.8 * GIB, budgetBytes: 9 * GIB, estimateBytes: 0.3 * GIB },
    agent: { residentBytes: 0, uptimeMs: 0 },
    engines: [
      ...Array.from({ length: working }, (_, index) => engine(`work-${index}`, false)),
      ...Array.from({ length: resting }, (_, index) => engine(`rest-${index}`, true)),
    ],
    evictions: [],
  };
}

function ready(report: AgentStatus, at = 0): PoolHostRecord {
  return observe({ id: "a", state: "ready", startedAt: 0 }, loadFrom(report), at, settings);
}

it("never adds a machine for engines a home holds at rest: they count as room, not load", () => {
  const full = status(2, 10);
  const load = loadFrom(full);
  expect(load).toMatchObject({ engines: 2, busy: 2 });
  expect(load.warm).toHaveLength(12);
  expect(load.usedBytes).toBeCloseTo(1.6 * GIB);
  const later = observe(ready(full), loadFrom(full), 3 * MINUTE, settings);
  expect(planScale([later], 3 * MINUTE, settings).add).toBe(0);
  expect(place([later], "new-chat", undefined)).toEqual({ host: "a", sticky: false, scaleOut: false });
  expect(place([later], "rest-3", "a")).toMatchObject({ host: "a", warm: true });
});

it("still adds a machine when the engines are working", () => {
  const busy = status(HEADROOM_ENGINES + 2, 0);
  expect(planScale([ready(busy)], 0, settings).add).toBe(1);
  const heavy = status(9, 0);
  let host = ready(heavy, 0);
  host = observe(host, loadFrom(heavy), 2 * MINUTE, settings);
  expect(planScale([host], 2 * MINUTE, settings).add).toBe(1);
});

it("reads an agent that does not report resting as holding every engine", () => {
  const old = status(3, 0);
  old.engines = old.engines.map((engine) => ({ chat: engine.chat, attached: engine.attached, memoryBytes: engine.memoryBytes }));
  expect(loadFrom(old)).toMatchObject({ engines: 3, busy: 3 });
});
