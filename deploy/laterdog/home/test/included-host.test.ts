import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StateBucket } from "../src/state.ts";

vi.mock("cloudflare:workers", async () => await import("./fake-containers.ts"));
vi.mock("@cloudflare/containers", async () => await import("./fake-containers.ts"));

const { FakeNamespace, resetWorld } = await import("./fake-containers.ts");
const { CloudHomeHost, CloudHomeHostLarge } = await import("../src/host.ts");
const { HomesApi } = await import("../src/index.ts");
const { homeIdentity } = await import("../src/identity.ts");
const { INCLUDED_RENEW_MS } = await import("../src/included.ts");

const OWNER = "owner-account";
const SECRET = "test-home-secret";
const SUFFIX = "-home.later.dog";
const T0 = Date.UTC(2026, 9, 18, 12);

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

function cloud(homeAnswers = true, owners = "", ownerAnswers = true) {
  const HOMES = new FakeNamespace<Host>("HOMES");
  const HOMES_LARGE = new FakeNamespace<Host>("HOMES_LARGE");
  const claims: string[] = [];
  const asked: { claim: string; owner?: unknown }[] = [];
  const answers: number[] = [];
  const names: { claim: string; name: string }[] = [];
  const env = {
    OWNER_ACCOUNTS: owners,
    HOME_SECRET: SECRET,
    HOME_HOST_SUFFIX: SUFFIX,
    ADMIN_ORIGIN: "https://accounts.later.dog",
    INCLUDED_API: "https://cloud.later.dog/v1",
    LARGE_HOME_ACCOUNTS: "",
    HOMES,
    HOMES_LARGE,
    STATE: emptyBucket(),
    COMPUTERS: {
      fetch: async (request: Request) => {
        if (new URL(request.url).pathname === "/v1/homes/name") {
          names.push((await request.json()) as { claim: string; name: string });
          return Response.json({ named: homeAnswers });
        }
        const ask = (await request.json()) as { claim: string; owner?: unknown };
        claims.push(ask.claim);
        asked.push(ask);
        const status = answers.shift() ?? 201;
        const owner = ownerAnswers && ask.owner === true ? { owner: true } : {};
        return Response.json(status < 300 ? { trial: { state: "active" }, ...(homeAnswers ? { home: true } : {}), ...owner } : { error: { code: "busy" } }, { status });
      },
    },
    ACCOUNTS: {},
  };
  HOMES.bind((ctx) => new CloudHomeHost(ctx as never, env as never));
  HOMES_LARGE.bind((ctx) => new CloudHomeHostLarge(ctx as never, env as never));
  const settle = async () => {
    for (let round = 0; round < 5; round += 1) await HOMES.settle();
  };
  return { HOMES, env, claims, asked, answers, names, api: new HomesApi({} as never, env as never), settle };
}

async function opened(homeAnswers = true, owners = "", ownerAnswers = true) {
  const world = cloud(homeAnswers, owners, ownerAnswers);
  await world.api.open(OWNER);
  await world.settle();
  const machineId = (await homeIdentity(SECRET, OWNER, SUFFIX)).machineId;
  const home = world.HOMES.get(world.HOMES.idFromName(machineId));
  return { ...world, home };
}

let now = T0;
beforeEach(() => {
  resetWorld();
  now = T0;
  vi.spyOn(Date, "now").mockImplementation(() => now);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("a home's included later.dog key", () => {
  it("tells the computers service its address once, under the key it was granted", async () => {
    const { home, claims, names } = await opened();
    const machineId = (await homeIdentity(SECRET, OWNER, SUFFIX)).machineId;
    expect(names).toEqual([{ claim: claims[0], name: `${machineId}${SUFFIX}` }]);
    now = T0 + 6 * 60 * 60_000;
    await home.maintain();
    expect(names).toHaveLength(1);
  });

  it("does not name a home the computers service has not made a home's grant", async () => {
    const { home, names } = await opened(false);
    now = T0 + 6 * 60 * 60_000;
    await home.maintain();
    expect(names).toEqual([]);
  });

  it("renews the same key before its grant runs out, so the running home keeps working without a restart", async () => {
    const { home, claims, HOMES, settle } = await opened();
    expect(claims).toHaveLength(1);
    const key = home.envVars.LATERDOG_INCLUDED_KEY;
    expect(key).toMatch(/^ldt_[A-Za-z0-9_-]{43}$/);
    const starts = HOMES.machine((await homeIdentity(SECRET, OWNER, SUFFIX)).machineId).starts;

    now = T0 + INCLUDED_RENEW_MS - 1;
    await home.maintain();
    expect(claims).toHaveLength(1);

    now = T0 + INCLUDED_RENEW_MS;
    await home.maintain();
    await settle();
    expect(claims).toEqual([claims[0], claims[0]]);
    expect(home.envVars.LATERDOG_INCLUDED_KEY).toBe(key);
    expect(HOMES.machine((await homeIdentity(SECRET, OWNER, SUFFIX)).machineId).starts).toBe(starts);
  });

  it("asks again with the same key until the computers service has made it a home's grant", async () => {
    const { home, claims } = await opened(false);
    const key = home.envVars.LATERDOG_INCLUDED_KEY;
    const asked = claims.length;
    now = T0 + 6 * 60 * 60_000;
    await home.maintain();
    expect(claims.length).toBe(asked + 1);
    expect(new Set(claims)).toEqual(new Set([claims[0]]));
    expect(home.envVars.LATERDOG_INCLUDED_KEY).toBe(key);
  });

  it("tries the renewal again later when the computers service does not answer", async () => {
    const { home, claims, answers } = await opened();
    const key = home.envVars.LATERDOG_INCLUDED_KEY;
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    now = T0 + INCLUDED_RENEW_MS;
    answers.push(503);
    await home.maintain();
    await home.maintain();
    expect(claims).toEqual([claims[0], claims[0], claims[0]]);
    expect(home.envVars.LATERDOG_INCLUDED_KEY).toBe(key);

    now += 1;
    await home.maintain();
    expect(claims).toHaveLength(3);
  });

  it("asks for the owner's allowance for an account on the owner list, once", async () => {
    const { home, asked } = await opened(true, ` ${OWNER} , not-an-account`);
    expect(asked).toEqual([{ claim: asked[0]!.claim, owner: true }]);
    now = T0 + 6 * 60 * 60_000;
    await home.maintain();
    expect(asked).toHaveLength(1);
  });

  it("asks again with the same key when the account leaves the owner list or comes back, without restarting the home", async () => {
    const { home, asked, env, HOMES } = await opened(true, OWNER);
    const key = home.envVars.LATERDOG_INCLUDED_KEY;
    const machine = HOMES.machine((await homeIdentity(SECRET, OWNER, SUFFIX)).machineId);
    const starts = machine.starts;

    env.OWNER_ACCOUNTS = "";
    now = T0 + 60_000;
    await home.maintain();
    await home.maintain();
    expect(asked.slice(1)).toEqual([{ claim: asked[0]!.claim }]);

    env.OWNER_ACCOUNTS = OWNER;
    now += 60_000;
    await home.maintain();
    await home.maintain();
    expect(asked.slice(2)).toEqual([{ claim: asked[0]!.claim, owner: true }]);
    expect(home.envVars.LATERDOG_INCLUDED_KEY).toBe(key);
    expect(machine.starts).toBe(starts);
  });

  it("never asks for the owner's allowance for anyone else's home", async () => {
    const { asked } = await opened(true, "b26c934e-da5d-426a-ade3-0dc5fcf761a8");
    expect(asked).toEqual([{ claim: asked[0]!.claim }]);
  });

  it("asks again until the computers service grants the owner's allowance, and says so", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { home, asked } = await opened(true, OWNER, false);
    const before = asked.length;
    now = T0 + 60_000;
    await home.maintain();
    expect(asked).toHaveLength(before + 1);
    expect(asked.every((ask) => ask.owner === true && ask.claim === asked[0]!.claim)).toBe(true);
    expect(errors.mock.calls.flat().join("\n")).toContain("granted without the owner's allowance, asked as it");
  });
});
