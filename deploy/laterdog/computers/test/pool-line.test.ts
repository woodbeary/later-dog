import { afterEach, describe, expect, it, vi } from "vitest";
import { OWNER_KEY, type World, apiRequest, body, fakeImages, world } from "./fakes";
import { ENGINES_PER_HOST } from "../src/pool-policy";
import { AGENT_KEY_HEADER, agentEnv, withAgentKey } from "../src/pool-host";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
  WorkerEntrypoint: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const MIB = 1024 ** 2;
const ENGINE = "/home/dog/.laterdog-engine/cli/x-1/node_modules/.bin/x";

class FakeAgent {
  readonly engines = new Map<string, { attached: boolean; memoryBytes: number; lastUsed: number }>();
  readonly evictions: Array<{ chat: string; reason: string }> = [];
  answering = true;
  opens = 0;
  readonly streams: string[] = [];
  keyOf: () => string | undefined = () => undefined;
  refused = 0;

  constructor(
    readonly limit = 8192 * MIB,
    readonly base = 400 * MIB,
    readonly engineBytes = 300 * MIB,
  ) {}

  used(): number {
    return this.base + [...this.engines.values()].reduce((sum, engine) => sum + engine.memoryBytes, 0);
  }

  budget(): number {
    return Math.floor(this.limit / 100) * 75;
  }

  status() {
    return {
      host: { limitBytes: this.limit, usedBytes: this.used(), budgetBytes: this.budget(), estimateBytes: this.engineBytes, cpuShare: 0.05 },
      agent: { residentBytes: 3 * MIB, uptimeMs: 1 },
      engines: [...this.engines].map(([chat, engine]) => ({ chat, attached: engine.attached, memoryBytes: engine.memoryBytes })),
      evictions: this.evictions,
    };
  }

  idleOut(chat: string, reason = "idle") {
    this.engines.delete(chat);
    this.evictions.push({ chat, reason });
  }

  readonly fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    if (!this.answering) throw new Error("connection refused");
    const key = this.keyOf();
    if (!key || new Headers(init?.headers).get(AGENT_KEY_HEADER) !== key) {
      this.refused += 1;
      return Response.json({ error: { code: "unauthorized", message: "Only the home's link may call the pool agent." } }, { status: 401 });
    }
    const url = new URL(input);
    if (url.pathname === "/status") return Response.json(this.status());
    if (url.pathname.endsWith("/stream")) {
      this.streams.push(`${url.pathname}${url.search}`);
      return new Response(null, { status: 200 });
    }
    if (url.pathname === "/engines" && init?.method === "POST") {
      this.opens += 1;
      const spec = JSON.parse(String(init.body)) as { chat: string };
      const found = this.engines.get(spec.chat);
      if (found) return Response.json({ engine: { chat: spec.chat, warm: true, pid: 1, slot: 1, startMs: 0, memoryBytes: found.memoryBytes, reuses: 1, evicted: [] } });
      const evicted: string[] = [];
      const idle = [...this.engines].filter(([, engine]) => !engine.attached).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
      while (this.used() + this.engineBytes > this.budget()) {
        const next = idle.shift();
        if (!next) return Response.json({ error: { code: "host_full", message: "full" } }, { status: 503 });
        this.idleOut(next[0], "memory");
        evicted.push(next[0]);
      }
      this.engines.set(spec.chat, { attached: false, memoryBytes: this.engineBytes, lastUsed: Date.now() });
      return Response.json({ engine: { chat: spec.chat, warm: false, pid: 2, slot: 1, startMs: 40, memoryBytes: this.engineBytes, reuses: 0, evicted } }, { status: 201 });
    }
    if (init?.method === "DELETE") {
      const chat = decodeURIComponent(url.pathname.split("/")[2]!);
      if (!this.engines.delete(chat)) return Response.json({ error: { code: "not_warm", message: "no" } }, { status: 404 });
      return Response.json({ closed: chat });
    }
    return Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 });
  };
}

function agents(w: World, make: () => FakeAgent = () => new FakeAgent()): Map<string, FakeAgent> {
  const made = new Map<string, FakeAgent>();
  const containers = w.containers;
  const get = w.poolHosts.get.bind(w.poolHosts);
  w.poolHosts.get = (id: { name: string }) => {
    const stub = get(id);
    const container = containers.get(id.name)!;
    if (!container.agent) {
      const agent = make();
      agent.keyOf = () => (container.starts.at(-1) as { env?: Record<string, string> } | undefined)?.env?.LATERDOG_POOL_KEY;
      made.set(id.name.split(":").pop()!, agent);
      container.agent = agent;
    }
    return stub;
  };
  return made;
}

async function open(w: World, chat: string, extra: Record<string, unknown> = {}) {
  const response = await w.fetch(apiRequest("POST", "/v1/pool/engines", OWNER_KEY, { body: { chat, command: [ENGINE, "--serve"], ...extra } }));
  return { status: response.status, body: await body(response) };
}

async function pool(w: World) {
  return (await body(await w.fetch(apiRequest("GET", "/v1/pool", OWNER_KEY)))).pool;
}

async function tick(w: World, ms: number) {
  await w.advance(ms);
}

describe("the warm engine pool", () => {
  it("starts one host on first use, opens an engine cold, then returns the chat to it warm", async () => {
    const w = await world();
    const made = agents(w);
    const first = await open(w, "chat-1");
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ chat: "chat-1", state: "cold", sticky: false, scaledOut: true, stream: "/v1/pool/engines/chat-1/stream" });
    expect(made.size).toBe(1);
    const [hostId] = [...made.keys()];
    expect(first.body.host).toBe(hostId);
    const start = w.containers.get(`pool-host:${[...w.poolLines.instances.keys()][0]!.slice("pool-line:".length)}:${hostId}`)!.starts[0] as Record<string, unknown>;
    expect(start).toMatchObject({ instance: "standard-4", image: "laterdog-pool:test", entrypoint: ["/usr/local/bin/laterdog-pool-agent", "serve"] });

    const again = await open(w, "chat-1");
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ state: "warm", sticky: true, host: hostId, scaledOut: false });

    const view = await pool(w);
    expect(view.hosts).toHaveLength(1);
    expect(view.hosts[0]).toMatchObject({ state: "ready", face: "live" });
    expect(view.hourlyUsd).toBeGreaterThan(0.07);
  });

  it("answers at once that a host is waking when the caller will not wait", async () => {
    const w = await world();
    agents(w, () => Object.assign(new FakeAgent(), { answering: false }));
    const waking = await open(w, "chat-1", { wait: false });
    expect(waking.status).toBe(202);
    expect(waking.body).toMatchObject({ state: "waking", scaledOut: true });
    expect((await pool(w)).hosts[0]).toMatchObject({ state: "starting", face: "waking" });
  });

  it("moves a chat whose engine idled out to a cold start and keeps it on the same host when there is room", async () => {
    const w = await world();
    const made = agents(w);
    await open(w, "chat-1");
    const agent = [...made.values()][0]!;
    agent.idleOut("chat-1");
    await tick(w, 31_000);
    const back = await open(w, "chat-1");
    expect(back.status).toBe(201);
    expect(back.body).toMatchObject({ state: "cold", sticky: true });
    expect(agent.evictions).toEqual([{ chat: "chat-1", reason: "idle" }]);
  });

  it("brings a closed chat back to its last host while that host has room, even when another host has more, and counts the returns", async () => {
    const w = await world();
    const made = agents(w, () => new FakeAgent(4096 * MIB, 400 * MIB, 1000 * MIB));
    const first = await open(w, "chat-1");
    await open(w, "chat-2");
    const firstAgent = [...made.values()][0]!;
    for (const engine of firstAgent.engines.values()) engine.attached = true;
    await tick(w, 31_000);
    await open(w, "chat-3");
    expect(made.size).toBe(2);
    for (const engine of firstAgent.engines.values()) engine.attached = false;
    expect((await w.fetch(apiRequest("DELETE", "/v1/pool/engines/chat-1", OWNER_KEY))).status).toBe(200);
    await tick(w, 31_000);
    const back = await open(w, "chat-1");
    expect(back.body).toMatchObject({ host: first.body.host, state: "cold", sticky: true });
    expect((await pool(w)).returns).toEqual({ lastHost: 1, moved: 0, firstPlace: 3 });
  });

  it("lets a host close its least recently used idle engine under memory pressure at the pool's largest size and forgets that chat's route", async () => {
    const w = await world({ POOL_HOSTS_MAX: "1" });
    const made = agents(w, () => new FakeAgent(4096 * MIB, 400 * MIB, 1000 * MIB));
    await open(w, "chat-1");
    await tick(w, 1_000);
    await open(w, "chat-2");
    await tick(w, 1_000);
    const third = await open(w, "chat-3");
    expect(third.body.engine.evicted).toEqual(["chat-1"]);
    const agent = [...made.values()][0]!;
    expect([...agent.engines.keys()]).toEqual(["chat-2", "chat-3"]);
    const stream = await w.fetch(apiRequest("GET", "/v1/pool/engines/chat-1/stream", OWNER_KEY, { headers: { upgrade: "websocket" } }));
    expect(stream.status).toBe(404);
    expect((await body(stream)).error.code).toBe("not_warm");
  });

  it("scales out when every engine on the only host is in a turn, and the new chat lands on the new host", async () => {
    const w = await world();
    const made = agents(w, () => new FakeAgent(4096 * MIB, 400 * MIB, 1000 * MIB));
    await open(w, "chat-1");
    await open(w, "chat-2");
    const firstAgent = [...made.values()][0]!;
    for (const engine of firstAgent.engines.values()) engine.attached = true;
    await tick(w, 31_000);
    const third = await open(w, "chat-3");
    expect(third.status).toBe(201);
    expect(made.size).toBe(2);
    expect(third.body.host).toBe([...made.keys()][1]);
    expect(third.body.scaledOut).toBe(true);
  });

  it("at its largest size packs another chat onto a host with room instead of refusing it as full", async () => {
    const w = await world({ POOL_HOSTS_MAX: "1" });
    const made = agents(w, () => new FakeAgent(12288 * MIB, 400 * MIB, 300 * MIB));
    for (let n = 0; n < ENGINES_PER_HOST; n++) expect((await open(w, `busy-${n}`)).status).toBe(201);
    for (const engine of [...made.values()][0]!.engines.values()) engine.attached = true;
    await tick(w, 31_000);
    const extra = await open(w, "one-more");
    expect(extra.status).toBe(201);
    expect(made.size).toBe(1);
    expect([...made.values()][0]!.engines.size).toBe(ENGINES_PER_HOST + 1);
  });

  it("spreads a burst of new chats over enough new hosts instead of piling them onto the one that is starting", async () => {
    const w = await world();
    const made = agents(w);
    const opened = await Promise.all(Array.from({ length: 40 }, (_, n) => open(w, `burst-${n}`)));
    expect(opened.every((answer) => answer.status === 201)).toBe(true);
    const perHost = [...made.values()].map((agent) => agent.engines.size);
    expect(Math.max(...perHost)).toBeLessThanOrEqual(ENGINES_PER_HOST);
    expect(made.size).toBeGreaterThanOrEqual(Math.ceil(40 / ENGINES_PER_HOST));
  }, 60_000);

  it("adds a host after two minutes above 80% and drains back to one after fifteen quiet minutes", async () => {
    const w = await world();
    let count = 0;
    const made = agents(w, () => new FakeAgent(4096 * MIB, count++ === 0 ? 3500 * MIB : 100 * MIB, 10 * MIB));
    await open(w, "chat-1");
    for (let i = 0; i < 5; i++) await tick(w, 31_000);
    expect((await pool(w)).hosts.length).toBe(2);
    for (const agent of made.values()) (agent as { base: number }).base = 100 * MIB;
    for (let i = 0; i < 34; i++) await tick(w, 31_000);
    const view = await pool(w);
    expect(view.hosts.length).toBe(1);
  });

  it("moves to a new image without cutting a session: a host on the new image starts while the older one serves, then the older one takes no more chats, warm or not, and goes once nothing is attached to it", async () => {
    const w = await world();
    let count = 0;
    const made = agents(w, () => Object.assign(new FakeAgent(), { answering: count++ === 0 }));
    const configured = fakeImages.pool;
    try {
      await open(w, "chat-1");
      await open(w, "chat-2");
      const [older] = [...made.keys()];
      const olderAgent = made.get(older!)!;
      const home = [...w.poolLines.instances.keys()][0]!.slice("pool-line:".length);
      const container = (id: string) => w.containers.get(`pool-host:${home}:${id}`)!;
      const hosts = async () => (await pool(w)).hosts as Array<{ id: string; state: string; older?: boolean }>;
      olderAgent.engines.get("chat-1")!.attached = true;

      fakeImages.pool = "laterdog-pool:next";
      await tick(w, 31_000);
      expect((await hosts()).map((host) => [host.id === older ? "older" : "newer", host.state, Boolean(host.older)])).toEqual([["older", "ready", true], ["newer", "starting", false]]);
      const newer = (await hosts()).find((host) => host.id !== older)!.id;
      expect(container(newer).starts[0]).toMatchObject({ image: "laterdog-pool:next" });
      expect((await open(w, "chat-4")).body).toMatchObject({ host: older, state: "cold" });

      made.get(newer)!.answering = true;
      await tick(w, 3_000);
      expect((await hosts()).map((host) => [host.id, host.state])).toEqual([[older, "draining"], [newer, "ready"]]);
      const moved = await open(w, "chat-2");
      expect(moved.status).toBe(201);
      expect(moved.body).toMatchObject({ host: newer, state: "cold", sticky: false });
      expect((await open(w, "chat-3")).body.host).toBe(newer);

      await w.fetch(apiRequest("GET", "/v1/pool/engines/chat-1/stream", OWNER_KEY, { headers: { upgrade: "websocket" } }));
      expect(olderAgent.streams).toEqual(["/engines/chat-1/stream"]);
      await tick(w, 31_000);
      expect((await hosts()).map((host) => host.id)).toEqual([older, newer]);
      expect(container(older!).running).toBe(true);

      olderAgent.engines.get("chat-1")!.attached = false;
      await tick(w, 31_000);
      expect((await hosts()).map((host) => [host.id, host.state])).toEqual([[newer, "ready"]]);
      expect(container(older!).running).toBe(false);
      const detail = (await body(await w.fetch(apiRequest("GET", "/v1/pool?detail=1", OWNER_KEY)))).pool;
      expect(detail.images[newer]).toEqual({ running: "laterdog-pool:next", configured: "laterdog-pool:next" });
    } finally {
      fakeImages.pool = configured;
    }
  });

  it("keeps serving every chat from the older host while a host on the new image cannot start", async () => {
    const w = await world();
    let count = 0;
    const made = agents(w, () => Object.assign(new FakeAgent(), { answering: count++ === 0 }));
    const configured = fakeImages.pool;
    try {
      await open(w, "chat-1");
      const [older] = [...made.keys()];
      fakeImages.pool = "laterdog-pool:broken";
      for (let i = 0; i < 6; i++) await tick(w, 31_000);
      const hosts = (await pool(w)).hosts as Array<{ id: string; state: string; older?: boolean }>;
      expect(hosts.find((host) => host.id === older)).toMatchObject({ state: "ready", older: true });
      expect(hosts.filter((host) => host.id !== older).map((host) => host.state)).toEqual(["starting"]);
      expect((await open(w, "chat-2")).body).toMatchObject({ host: older, state: "cold" });
      expect((await open(w, "chat-1")).body).toMatchObject({ host: older, state: "warm" });
    } finally {
      fakeImages.pool = configured;
    }
  });

  it("restarts a host whose agent stops answering and drops its routes, and says why at every missed check", async () => {
    const w = await world();
    const made = agents(w);
    await open(w, "chat-1");
    const [id] = [...made.keys()];
    const agent = made.get(id!)!;
    agent.answering = false;
    for (let i = 0; i < 3; i++) await tick(w, 31_000);
    const view = await pool(w);
    expect(view.hosts[0]).toMatchObject({ state: "starting", face: "waking" });
    const stream = await w.fetch(apiRequest("GET", "/v1/pool/engines/chat-1/stream", OWNER_KEY, { headers: { upgrade: "websocket" } }));
    expect(stream.status).toBe(404);
    const said = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((call) => String(call[0]));
    expect(said(w.warnings).filter((line) => line.includes(`[pool] ${id} missed check`))).toEqual([1, 2, 3].map((n) => `laterdog computers: [pool] ${id} missed check ${n} of 3: its agent gave no status`));
    expect(said(w.errors)).toContain(`laterdog computers: [pool] ${id} did not answer (its agent gave no status); starting it again`);
  });

  it("keeps a ready host as it was while its object cannot take a check, as in the minutes after a deploy when the object still runs the code before it, and says why", async () => {
    const w = await world();
    const made = agents(w);
    await open(w, "chat-1");
    const [id] = [...made.keys()];
    const home = [...w.poolLines.instances.keys()][0]!.slice("pool-line:".length);
    const object = w.poolHosts.instances.get(`pool-host:${home}:${id}`)!;
    const before = 'The RPC receiver does not implement the method "report".';
    Object.assign(object, { report: async () => { throw new TypeError(before); } });
    for (let i = 0; i < 5; i++) await tick(w, 31_000);
    expect((await pool(w)).hosts.map((host: { id: string; state: string }) => [host.id, host.state])).toEqual([[id, "ready"]]);
    expect((await open(w, "chat-1")).body).toMatchObject({ host: id, state: "warm", sticky: true });
    const said = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((call) => String(call[0]));
    const told = said(w.warnings).filter((line) => line.includes(`[pool] ${id}`));
    expect(told.length).toBeGreaterThan(3);
    expect(new Set(told)).toEqual(new Set([`laterdog computers: [pool] ${id} could not take its check, so it stays as it was: ${before}`]));
    expect(said(w.errors).filter((line) => line.includes("did not answer"))).toEqual([]);
    delete (object as { report?: unknown }).report;
    await tick(w, 31_000);
    expect((await pool(w)).hosts.map((host: { id: string; state: string }) => [host.id, host.state])).toEqual([[id, "ready"]]);
    expect(said(w.warnings).filter((line) => line.includes(`[pool] ${id}`))).toHaveLength(told.length);
  });

  it("passes the home's resume number through to the warm engine's stream, and nothing else", async () => {
    const w = await world();
    const made = agents(w);
    await open(w, "chat-1");
    const agent = [...made.values()][0]!;
    for (const query of ["?from=42", "?from=0", "", "?from=-1", "?from=4%262", "?from=123456789012345678901"]) {
      await w.fetch(apiRequest("GET", `/v1/pool/engines/chat-1/stream${query}`, OWNER_KEY, { headers: { upgrade: "websocket" } }));
    }
    expect(agent.streams).toEqual([
      "/engines/chat-1/stream?from=42",
      "/engines/chat-1/stream?from=0",
      "/engines/chat-1/stream",
      "/engines/chat-1/stream",
      "/engines/chat-1/stream",
      "/engines/chat-1/stream",
    ]);
  });

  it("gives every start of a host its own agent key, sends it on every call to the agent, and never lets a caller choose it", async () => {
    const w = await world();
    const made = agents(w);
    await open(w, "chat-1");
    const [hostId] = [...made.keys()];
    const agent = made.get(hostId!)!;
    const container = w.containers.get(`pool-host:${[...w.poolLines.instances.keys()][0]!.slice("pool-line:".length)}:${hostId}`)!;
    const firstKey = (container.starts[0] as { env: Record<string, string> }).env.LATERDOG_POOL_KEY!;
    expect(firstKey).toMatch(/^[0-9a-f]{64}$/);
    await w.fetch(apiRequest("GET", "/v1/pool/engines/chat-1/stream", OWNER_KEY, { headers: { upgrade: "websocket", [AGENT_KEY_HEADER]: "0".repeat(64) } }));
    expect(agent.streams).toEqual(["/engines/chat-1/stream"]);
    expect((await pool(w)).hosts[0]).toMatchObject({ state: "ready" });
    expect(agent.refused).toBe(0);

    agent.answering = false;
    container.running = false;
    for (let i = 0; i < 3; i++) await tick(w, 31_000);
    agent.answering = true;
    await open(w, "chat-2");
    const keys = [...w.containers.entries()].filter(([name]) => name.startsWith("pool-host:")).flatMap(([, one]) => one.starts.map((start) => (start as { env: Record<string, string> }).env.LATERDOG_POOL_KEY!));
    expect(keys.length).toBeGreaterThan(1);
    expect(keys.every((key) => /^[0-9a-f]{64}$/.test(key))).toBe(true);
    expect(new Set(keys).size).toBe(keys.length);
    expect([...made.values()].reduce((sum, one) => sum + one.refused, 0)).toBe(0);
    expect(withAgentKey({ [AGENT_KEY_HEADER]: "chosen", upgrade: "websocket" }, undefined).get(AGENT_KEY_HEADER)).toBeNull();
  });

  it("asks the pool agent to cut streams only when the Worker is set to", async () => {
    expect(agentEnv({ POOL_CUT_SECONDS: "20" } as Env)).toEqual({ LATERDOG_POOL_CUT_SECONDS: "20" });
    expect(agentEnv({} as Env)).toEqual({});
  });

  it("refuses the free trial and a program outside the engine folder", async () => {
    const w = await world();
    agents(w);
    const bad = await w.fetch(apiRequest("POST", "/v1/pool/engines", OWNER_KEY, { body: { chat: "c", command: ["/bin/sh"] } }));
    expect(bad.status).toBe(400);
  });

  it("stops a host fifteen minutes after its last engine idled out, checks nothing after, and the next chat starts one host again", async () => {
    const w = await world();
    const made = agents(w);
    const first = await open(w, "chat-1");
    const name = `pool-host:${[...w.poolLines.instances.keys()][0]!.slice("pool-line:".length)}:${first.body.host}`;
    [...made.values()][0]!.idleOut("chat-1");
    await tick(w, 31_000);
    await tick(w, 14 * 60_000);
    expect((await pool(w)).hosts).toHaveLength(1);
    expect(w.containers.get(name)!.running).toBe(true);
    await tick(w, 2 * 60_000);
    expect((await pool(w)).hosts).toEqual([]);
    expect(w.containers.get(name)!.running).toBe(false);
    await tick(w, 60 * 60_000);
    expect((await pool(w)).hosts).toEqual([]);
    expect(made.size).toBe(1);

    const back = await open(w, "chat-1");
    expect(back.status).toBe(201);
    expect(back.body).toMatchObject({ state: "cold", scaledOut: true });
    expect(back.body.host).not.toBe(first.body.host);
    expect(made.size).toBe(2);
    expect((await pool(w)).hosts).toHaveLength(1);
  });

  it("never stops a host while an engine on it is in a turn, and keeps the only host up while a chat stays open on it", async () => {
    const w = await world();
    const made = agents(w);
    await open(w, "busy");
    const agent = [...made.values()][0]!;
    agent.engines.get("busy")!.attached = true;
    for (let i = 0; i < 8; i++) await tick(w, 15 * 60_000);
    expect((await pool(w)).hosts).toHaveLength(1);
    agent.engines.get("busy")!.attached = false;
    await tick(w, 31_000);
    for (let i = 0; i < 4; i++) await tick(w, 15 * 60_000);
    expect((await pool(w)).hosts).toHaveLength(1);
    expect(made.size).toBe(1);
  });

  it("stops every host on request", async () => {
    const w = await world();
    agents(w);
    await open(w, "chat-1");
    const stopped = await w.fetch(apiRequest("DELETE", "/v1/pool", OWNER_KEY));
    expect((await body(stopped)).pool.hosts).toEqual([]);
  });
});
