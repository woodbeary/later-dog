import { describe, expect, it } from "vitest";
import { ENGINES_PER_HOST, HEADROOM_ENGINES, PACKED_ENGINES_PER_HOST, type HostLoad, MINUTE, POOL_INSTANCE, POOL_VCPUS, type PoolHostRecord, digestOf, hostHourlyUsd, nearlyFull, observe, olderImage, parseEngineSpec, place, planScale, poolSettings } from "../src/pool-policy";

const GIB = 1024 ** 3;
const settings = poolSettings({ POOL_HOSTS_MAX: "4" });

function load(usedGib: number, warm: string[] = [], busy = 0): HostLoad {
  return { limitBytes: 8 * GIB, usedBytes: usedGib * GIB, budgetBytes: 6 * GIB, estimateBytes: 0.3 * GIB, engines: warm.length, busy, warm };
}

function host(id: string, state: PoolHostRecord["state"], hostLoad?: HostLoad, extra: Partial<PoolHostRecord> = {}): PoolHostRecord {
  return { id, state, startedAt: 0, ...(hostLoad ? { load: hostLoad } : {}), ...extra };
}

describe("placing a chat on the pool", () => {
  it("returns a chat to the host where its engine is still warm, even when another host has more room", () => {
    const hosts = [host("a", "ready", load(5, ["chat-1"])), host("b", "ready", load(1))];
    expect(place(hosts, "chat-1", "a")).toEqual({ host: "a", sticky: true, scaleOut: false, warm: true });
  });

  it("returns a chat to its last host whenever that host has room, even after its engine there closed", () => {
    const hosts = [host("a", "ready", load(5, [])), host("b", "ready", load(1))];
    expect(place(hosts, "chat-1", "a")).toEqual({ host: "a", sticky: true, scaleOut: false });
    const packedRoom = { ...load(4, Array.from({ length: ENGINES_PER_HOST }, (_, n) => `w-${n}`)), limitBytes: 12 * GIB, budgetBytes: 9 * GIB, cpuShare: 0.2 };
    expect(place([host("a", "ready", packedRoom), host("b", "ready", load(1))], "chat-1", "a")).toEqual({ host: "a", sticky: true, scaleOut: true });
  });

  it("moves a chat off its last host only when that host has no room, is draining or was skipped", () => {
    const full = [host("a", "ready", load(5.9, [])), host("b", "ready", load(1))];
    expect(place(full, "chat-1", "a")).toEqual({ host: "b", sticky: false, scaleOut: false });
    const draining = [host("a", "draining", load(1)), host("b", "ready", load(1))];
    expect(place(draining, "chat-1", "a")).toEqual({ host: "b", sticky: false, scaleOut: false });
    const skipped = [host("a", "ready", load(1)), host("b", "ready", load(2))];
    expect(place(skipped, "chat-1", "a", new Set(["a"]))).toEqual({ host: "b", sticky: false, scaleOut: false });
  });

  it("asks for a new host when every host is full, but still tries one whose idle engines it can close", () => {
    const full = [host("a", "ready", load(5.9, ["x", "y"], 1))];
    expect(place(full, "chat-1", undefined)).toEqual({ host: "a", sticky: false, scaleOut: true });
    const busy = [host("a", "ready", load(5.9, ["x"], 1))];
    expect(place(busy, "chat-1", undefined)).toEqual({ sticky: false, scaleOut: true });
  });

  it("packs a host past its usual engine count, with a request to grow first, when every engine is in use but processor and memory have room", () => {
    const busy = (engines: number, cpuShare: number, usedGib = 4) => ({ ...load(usedGib, Array.from({ length: engines }, (_, n) => `w-${n}`), engines), limitBytes: 12 * GIB, budgetBytes: 9 * GIB, cpuShare });
    expect(place([host("a", "ready", busy(ENGINES_PER_HOST, 0.2))], "chat-1", undefined)).toEqual({ host: "a", sticky: false, scaleOut: true });
    expect(place([host("a", "ready", busy(ENGINES_PER_HOST, 0.8))], "chat-1", undefined)).toEqual({ sticky: false, scaleOut: true });
    expect(place([host("a", "ready", busy(ENGINES_PER_HOST, 0.2, 8.9))], "chat-1", undefined)).toEqual({ sticky: false, scaleOut: true });
    expect(place([host("a", "ready", busy(PACKED_ENGINES_PER_HOST, 0.2))], "chat-1", undefined)).toEqual({ sticky: false, scaleOut: true });
  });

  it("never returns a chat to a draining host, even one where its engine is still warm", () => {
    const hosts = [host("a", "draining", load(1, ["chat-1"])), host("b", "ready", load(1))];
    expect(place(hosts, "chat-1", "a")).toEqual({ host: "b", sticky: false, scaleOut: false });
  });

  it("marks a host that runs an older image than the one new hosts start, and no other", () => {
    const older = { running: "r/pool@sha256:aaaaaaaaaaaa11", configured: "r/pool@sha256:bbbbbbbbbbbb22" };
    expect(olderImage(older)).toBe(true);
    expect(olderImage({ running: older.configured, configured: older.configured })).toBe(false);
    expect(olderImage({ running: "", configured: older.configured })).toBe(false);
    expect(digestOf(older.running)).toBe("aaaaaaaaaaaa");
    expect(observe(host("a", "ready", load(1)), load(1), 5, settings, true)).toMatchObject({ state: "ready", older: true });
    expect(observe(host("a", "ready", load(1), { older: true }), load(1), 5, settings, false)).not.toHaveProperty("older");
  });

  it("serves from a host on an older image until a host on the new one is ready, and only then drains it", () => {
    const olderHost = (busy: number) => host("old", "ready", load(1, ["chat-1"], busy), { older: true });
    expect(planScale([olderHost(1)], 0, settings)).toEqual({ add: 1, drain: [], remove: [] });
    expect(planScale([olderHost(1), host("new", "starting")], 0, settings)).toEqual({ add: 0, drain: [], remove: [] });
    expect(planScale([olderHost(1), host("new", "ready", load(1))], 0, settings)).toEqual({ add: 0, drain: ["old"], remove: [] });
    expect(planScale([{ ...olderHost(0), state: "draining" }, host("new", "ready", load(1))], 0, settings)).toEqual({ add: 0, drain: [], remove: ["old"] });
    expect(place([olderHost(0), host("new", "starting")], "chat-1", "old")).toEqual({ host: "old", sticky: true, scaleOut: false, warm: true });
    expect(place([olderHost(0), host("new", "ready", load(1))], "chat-1", "old")).toEqual({ host: "new", sticky: false, scaleOut: false });
  });

  it("never places on a host that is starting, draining or was skipped", () => {
    const hosts = [host("a", "starting"), host("b", "draining", load(1)), host("c", "ready", load(1))];
    expect(place(hosts, "chat-1", undefined, new Set(["c"]))).toEqual({ sticky: false, scaleOut: true });
  });
});

describe("scaling the pool", () => {
  it("keeps at least one host while the pool has any", () => {
    expect(planScale([host("a", "draining", load(0))], 0, settings)).toEqual({ add: 1, drain: [], remove: ["a"] });
    expect(planScale([host("a", "ready", load(0))], 0, settings).add).toBe(0);
  });

  it("adds a host only after every host has been above 80% for two minutes, up to the maximum", () => {
    let a = observe(host("a", "ready"), load(7), 0, settings);
    expect(planScale([a], MINUTE, settings).add).toBe(0);
    a = observe(a, load(7), 2 * MINUTE, settings);
    expect(planScale([a], 2 * MINUTE, settings).add).toBe(1);
    const fourHigh = ["a", "b", "c", "d"].map((id) => ({ ...a, id }));
    expect(planScale(fourHigh, 2 * MINUTE, settings).add).toBe(0);
    expect(planScale([a, host("b", "starting")], 2 * MINUTE, settings).add).toBe(0);
  });

  it("drains one quiet host below 30% for fifteen minutes, removes it once it has no busy engine, and never drains the last", () => {
    const quiet = (id: string, warm: string[]) => observe(host(id, "ready", undefined, { startedAt: id === "a" ? 0 : 1 }), load(1, warm), 0, settings);
    const pair = [quiet("a", ["x"]), quiet("b", [])];
    expect(planScale(pair, 14 * MINUTE, settings).drain).toEqual([]);
    expect(planScale(pair, 15 * MINUTE, settings).drain).toEqual(["b"]);
    expect(planScale([pair[0]!], 15 * MINUTE, settings).drain).toEqual([]);
    expect(planScale([{ ...pair[1]!, state: "draining", load: load(1, ["y"], 1) }], 0, settings).remove).toEqual([]);
  });

  it("marks a starting host ready when its agent first answers", () => {
    const ready = observe(host("a", "starting", undefined, { startedAt: 1000 }), load(0.5), 13_000, settings);
    expect(ready).toMatchObject({ state: "ready", readyAt: 13_000, checkedAt: 13_000 });
  });
});

describe("engine requests", () => {
  const engine = "/home/dog/.laterdog-engine/cli/x-1/node_modules/.bin/x";

  it("accepts an engine installed in the image with string env", () => {
    expect(parseEngineSpec({ chat: "dog_1.t2", command: [engine, "--print"], env: { TOKEN: "t" } })).toEqual({ ok: true, value: { chat: "dog_1.t2", command: [engine, "--print"], env: { TOKEN: "t" } } });
  });

  it("refuses other programs, path escapes, odd chat ids and lower-case env names", () => {
    for (const body of [
      { chat: "c", command: ["/bin/sh"] },
      { chat: "c", command: ["/home/dog/.laterdog-engine/cli/../../../bin/sh"] },
      { chat: "a/b", command: [engine] },
      { chat: "c", command: [engine], env: { path: "/" } },
      { chat: "c", command: [] },
    ]) {
      expect(parseEngineSpec(body).ok, JSON.stringify(body)).toBe(false);
    }
  });
});

describe("cost", () => {
  it("prices a standard-4 host from the documented memory, disk and active-CPU rates", () => {
    expect(hostHourlyUsd(0)).toBeCloseTo(0.11304, 4);
    expect(hostHourlyUsd(0.2)).toBeCloseTo(0.17064, 4);
  });

  it("gives every engine on a full host at least a third of a processor, since a burst of engine starts is bound by processor time", () => {
    expect(POOL_VCPUS / ENGINES_PER_HOST).toBeGreaterThanOrEqual(1 / 3);
    expect(POOL_INSTANCE).toBe("standard-4");
  });

  it("spreads a burst: a host at its engine cap takes no new chat while another host has room", () => {
    const many = Array.from({ length: ENGINES_PER_HOST }, (_, i) => `c${i}`);
    const hosts = [host("a", "ready", load(1, many, ENGINES_PER_HOST)), host("b", "ready", load(4))];
    expect(place(hosts, "new", undefined)).toEqual({ host: "b", sticky: false, scaleOut: false });
  });

  it("adds a host as soon as every ready host is near its engine cap, without waiting two minutes", () => {
    const busy = Array.from({ length: HEADROOM_ENGINES }, (_, i) => `c${i}`);
    const hosts = [host("a", "ready", load(2, busy))];
    expect(nearlyFull(hosts)).toBe(true);
    expect(planScale(hosts, 0, settings).add).toBe(1);
    expect(planScale([host("a", "ready", load(2, ["c0"]))], 0, settings).add).toBe(0);
  });
});

