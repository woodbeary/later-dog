import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StateBucket } from "../src/state.ts";

vi.mock("cloudflare:workers", async () => await import("./fake-containers.ts"));
vi.mock("@cloudflare/containers", async () => await import("./fake-containers.ts"));

const { FakeNamespace, FakeStorage, fakeContext, resetWorld } = await import("./fake-containers.ts");
const { CloudHomeHost, CloudHomeHostLarge } = await import("../src/host.ts");
const { HomesApi } = await import("../src/index.ts");
const { homeIdentity } = await import("../src/identity.ts");
const { composioBrokerUrl, composioRoute } = await import("../src/composio.ts");
const { hex, sha256 } = await import("../src/encoding.ts");

const OWNER = "7eaec07f-4e74-4682-81c2-d3bf10549606";
const OTHER = "test-composio-other";
const SECRET = "test-home-secret";
const SUFFIX = "-home.later.dog";
const BROKER = "https://laterdog-composio.lopez731.workers.dev";

type Host = InstanceType<typeof CloudHomeHost>;

function emptyBucket(): StateBucket {
  return {
    head: async () => null,
    get: async () => null,
    put: async () => ({}),
    delete: async () => undefined,
    list: async () => ({ objects: [], truncated: false }),
  };
}

function cloud(options: { brokerUrl?: string; install?: (accountId: string, tokenHash: string) => Promise<{ installationId: string }>; bound?: boolean } = {}) {
  const installs: Array<{ accountId: string; tokenHash: string }> = [];
  const install = options.install ?? (async (accountId: string) => ({ installationId: `home_${accountId}` }));
  const HOMES = new FakeNamespace<Host>("HOMES");
  const HOMES_LARGE = new FakeNamespace<Host>("HOMES_LARGE");
  const env = {
    HOME_SECRET: SECRET, HOME_HOST_SUFFIX: SUFFIX, ADMIN_ORIGIN: "https://accounts.later.dog", INCLUDED_API: "https://cloud.later.dog/v1",
    COMPOSIO_BROKER_URL: options.brokerUrl ?? BROKER,
    LARGE_HOME_ACCOUNTS: "", DEV_CODE: "", HOMES, HOMES_LARGE, STATE: emptyBucket(),
    COMPUTERS: { fetch: async () => Response.json({ trial: { state: "active" }, home: true }, { status: 201 }) },
    ACCOUNTS: {},
    ...(options.bound === false ? {} : {
      COMPOSIO: {
        install: async (accountId: string, tokenHash: string) => {
          installs.push({ accountId, tokenHash });
          return install(accountId, tokenHash);
        },
      },
    }),
  };
  HOMES.bind((ctx) => new CloudHomeHost(ctx as never, env as never));
  HOMES_LARGE.bind((ctx) => new CloudHomeHostLarge(ctx as never, env as never));
  const settle = async () => { for (let round = 0; round < 5; round += 1) await HOMES.settle(); };
  return { HOMES, env, settle, installs, api: new HomesApi({} as never, env as never) };
}

async function construct(world: ReturnType<typeof cloud>, storage: InstanceType<typeof FakeStorage>, machineId: string) {
  const ctx = fakeContext(world.HOMES.idFromName(machineId), storage);
  const home = new CloudHomeHost(ctx as never, world.env as never);
  await Promise.all(ctx.pending);
  return home;
}

async function openedHome(world: ReturnType<typeof cloud>, accountId = OWNER) {
  await world.api.open(accountId);
  await world.settle();
  const { machineId } = await homeIdentity(SECRET, accountId, SUFFIX);
  return world.HOMES.get(world.HOMES.idFromName(machineId));
}

beforeEach(() => resetWorld());
afterEach(() => vi.restoreAllMocks());

describe("connected apps for a Cloud home", () => {
  it("installs a new home with the broker and hands its server the broker and its own token", async () => {
    const world = cloud();
    const home = await openedHome(world);
    const route = (await composioRoute(SECRET, OWNER, BROKER))!;
    expect(route.token).toMatch(/^[0-9a-f]{64}$/);
    expect(world.installs).toEqual([{ accountId: OWNER, tokenHash: hex(await sha256(route.token)) }]);
    expect(home.envVars.LATERDOG_COMPOSIO_BROKER_URL).toBe(BROKER);
    expect(home.envVars.LATERDOG_COMPOSIO_BROKER_TOKEN).toBe(route.token);
    expect(Object.values(home.envVars)).not.toContain(SECRET);
  });

  it("gives each account its own token, the same one every time", async () => {
    const owner = await composioRoute(SECRET, OWNER, BROKER);
    expect(await composioRoute(SECRET, OWNER, BROKER)).toEqual(owner);
    expect((await composioRoute(SECRET, OTHER, BROKER))!.token).not.toBe(owner!.token);
    expect((await composioRoute("another-secret", OWNER, BROKER))!.token).not.toBe(owner!.token);
  });

  it("installs an existing home once and keeps its token across restarts", async () => {
    const world = cloud();
    const identity = await homeIdentity(SECRET, OWNER, SUFFIX);
    const storage = new FakeStorage();
    await storage.put("home", { ...identity, createdAt: 1, stateToken: "s".repeat(43), emailToken: "e".repeat(43), googleToken: "g".repeat(43), readyAt: 2 });
    const first = await construct(world, storage, identity.machineId);
    const second = await construct(world, storage, identity.machineId);
    expect(world.installs).toHaveLength(1);
    expect(second.envVars.LATERDOG_COMPOSIO_BROKER_TOKEN).toBe(first.envVars.LATERDOG_COMPOSIO_BROKER_TOKEN);
    expect(second.envVars.LATERDOG_COMPOSIO_BROKER_TOKEN).toMatch(/^[0-9a-f]{64}$/);
  });

  it("leaves connected apps off, and tries again at the next start, when the broker refuses", async () => {
    let refuse = true;
    const world = cloud({
      install: async (accountId) => {
        if (refuse) throw new Error("broker down");
        return { installationId: `home_${accountId}` };
      },
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const identity = await homeIdentity(SECRET, OWNER, SUFFIX);
    const storage = new FakeStorage();
    await storage.put("home", { ...identity, createdAt: 1, stateToken: "s".repeat(43), emailToken: "e".repeat(43), googleToken: "g".repeat(43), readyAt: 2 });
    const refused = await construct(world, storage, identity.machineId);
    expect(refused.envVars.LATERDOG_COMPOSIO_BROKER_URL).toBeUndefined();
    expect(refused.envVars.LATERDOG_COMPOSIO_BROKER_TOKEN).toBeUndefined();
    refuse = false;
    const later = await construct(world, storage, identity.machineId);
    expect(world.installs).toHaveLength(2);
    expect(later.envVars.LATERDOG_COMPOSIO_BROKER_URL).toBe(BROKER);
  });

  it("installs again when the home secret changes", async () => {
    const world = cloud();
    const identity = await homeIdentity(SECRET, OWNER, SUFFIX);
    const storage = new FakeStorage();
    await storage.put("home", { ...identity, createdAt: 1, stateToken: "s".repeat(43), emailToken: "e".repeat(43), googleToken: "g".repeat(43), readyAt: 2 });
    await construct(world, storage, identity.machineId);
    world.env.HOME_SECRET = "rotated-home-secret";
    const rotated = await construct(world, storage, identity.machineId);
    expect(world.installs).toHaveLength(2);
    expect(rotated.envVars.LATERDOG_COMPOSIO_BROKER_TOKEN).toBe((await composioRoute("rotated-home-secret", OWNER, BROKER))!.token);
  });

  it("gives no connected apps without a broker address or binding", async () => {
    const unbound = cloud({ bound: false });
    const withoutBinding = await openedHome(unbound);
    expect(withoutBinding.envVars.LATERDOG_COMPOSIO_BROKER_URL).toBeUndefined();
    resetWorld();
    const unaddressed = cloud({ brokerUrl: "" });
    const withoutAddress = await openedHome(unaddressed);
    expect(unaddressed.installs).toEqual([]);
    expect(withoutAddress.envVars.LATERDOG_COMPOSIO_BROKER_TOKEN).toBeUndefined();
  });

  it("accepts only a plain HTTPS broker address", () => {
    expect(composioBrokerUrl(`${BROKER}/`)).toBe(BROKER);
    expect(composioBrokerUrl("http://laterdog-composio.lopez731.workers.dev")).toBeNull();
    expect(composioBrokerUrl("https://user:pass@broker.test")).toBeNull();
    expect(composioBrokerUrl("https://broker.test/?token=x")).toBeNull();
    expect(composioBrokerUrl("not a url")).toBeNull();
    expect(composioBrokerUrl(undefined)).toBeNull();
  });
});
