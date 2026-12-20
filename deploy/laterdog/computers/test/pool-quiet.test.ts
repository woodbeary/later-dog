import { describe, expect, it, vi } from "vitest";
import { type AgentStatus, loadFrom } from "../src/pool-host";
import { type HostLoad, MINUTE, type PoolHostRecord, observe, planScale, poolSettings } from "../src/pool-policy";
import { QUIET_MS, holdsNothing, markQuiet, quietHosts } from "../src/pool-quiet";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

const GIB = 1024 ** 3;
const settings = poolSettings({ POOL_HOSTS_MAX: "4" });
const nobody = () => 0;

function load(warm: string[] = [], busy = 0): HostLoad {
  return { limitBytes: 12 * GIB, usedBytes: 0.5 * GIB, budgetBytes: 9 * GIB, estimateBytes: 0.3 * GIB, engines: warm.length, busy, warm };
}

function seen(hostLoad: HostLoad, at: number, before?: PoolHostRecord): PoolHostRecord {
  const host = before ?? { id: "a", state: "ready" as const, startedAt: 0 };
  return markQuiet(observe(host, hostLoad, at, settings), before?.emptySince, at);
}

describe("a pool host with nothing on it", () => {
  it("stops after fifteen minutes with no engine, counted from the first check that found it empty", () => {
    expect(QUIET_MS).toBe(15 * MINUTE);
    let host = seen(load(), 0);
    expect(host.emptySince).toBe(0);
    host = seen(load(), 14 * MINUTE, host);
    expect(quietHosts([host], 14 * MINUTE, nobody)).toEqual([]);
    host = seen(load(), 15 * MINUTE, host);
    expect(quietHosts([host], 15 * MINUTE, nobody)).toEqual(["a"]);
  });

  it("starts counting again whenever an engine was on it", () => {
    let host = seen(load(), 0);
    host = seen(load(["chat-1"]), 10 * MINUTE, host);
    expect(host.emptySince).toBeUndefined();
    host = seen(load(), 12 * MINUTE, host);
    expect(quietHosts([host], 26 * MINUTE, nobody)).toEqual([]);
    expect(quietHosts([host], 27 * MINUTE, nobody)).toEqual(["a"]);
  });

  it("never stops while an engine is in a turn, however long", () => {
    let host = seen(load(["chat-1"], 1), 0);
    for (let at = 0; at <= 8 * 60 * MINUTE; at += 30_000) host = seen(load(["chat-1"], 1), at, host);
    expect(holdsNothing(host)).toBe(false);
    expect(quietHosts([host], 8 * 60 * MINUTE, nobody)).toEqual([]);
  });

  it("never stops while a home holds an engine on it at rest", () => {
    const resting: AgentStatus = {
      host: { limitBytes: 12 * GIB, usedBytes: 1 * GIB, budgetBytes: 9 * GIB, estimateBytes: 0.3 * GIB },
      agent: { residentBytes: 0, uptimeMs: 0 },
      engines: [{ chat: "rest-1", attached: true, resting: true, memoryBytes: 0.8 * GIB }],
      evictions: [],
    };
    const held = loadFrom(resting);
    expect(held.engines).toBe(0);
    const host = seen(held, 0);
    expect(quietHosts([host], 60 * MINUTE, nobody)).toEqual([]);
  });

  it("never stops while a chat is on its way to it, or while it is still starting or already draining", () => {
    const empty = seen(load(), 0);
    expect(quietHosts([empty], QUIET_MS, (id) => (id === "a" ? 1 : 0))).toEqual([]);
    expect(quietHosts([{ ...empty, state: "starting" }], QUIET_MS, nobody)).toEqual([]);
    expect(quietHosts([{ ...empty, state: "draining" }], QUIET_MS, nobody)).toEqual([]);
    expect(quietHosts([{ id: "b", state: "ready", startedAt: 0 }], QUIET_MS, nobody)).toEqual([]);
  });

  it("leaves an empty pool empty until a chat asks for a host, and still replaces a host that only drains", () => {
    expect(planScale([], 0, settings).add).toBe(0);
    expect(planScale([{ id: "a", state: "draining", startedAt: 0, load: load() }], 0, settings)).toEqual({ add: 1, drain: [], remove: ["a"] });
  });
});
