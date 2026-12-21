import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StateBucket } from "../src/state.ts";

vi.mock("cloudflare:workers", async () => await import("./fake-containers.ts"));
vi.mock("@cloudflare/containers", async () => await import("./fake-containers.ts"));

const { FAKE_IMAGE, FakeNamespace, resetWorld, world } = await import("./fake-containers.ts");
const { CloudHomeHost, CloudHomeHostLarge, HOME_READ_TIMEOUT_MS } = await import("../src/host.ts");
const { CloudHome } = await import("../src/cloud-home.ts");
const { HomesApi } = await import("../src/index.ts");
const { homeIdentity } = await import("../src/identity.ts");
const { ANSWER_CHECK_TIMEOUT_MS } = await import("../src/hang-watch.ts");

const OWNER = "owner-account";
const SECRET = "test-home-secret";
const SUFFIX = "-home.later.dog";
const NEXT_IMAGE = "registry.cloudflare.com/acct/laterdog-home@sha256:" + "b".repeat(64);
const MINUTE = 60_000;

type Old = InstanceType<typeof CloudHomeHost>;
type New = InstanceType<typeof CloudHome>;
type Kept = New & { keepUp(): Promise<void>; wakeForRoutine(): Promise<void>; deliverQueued(): Promise<void> };

function emptyBucket(): StateBucket {
  return {
    async head() { return null; },
    async get() { return null; },
    async put() { return {}; },
    async delete() {},
    async list() { return { objects: [], truncated: false }; },
  };
}

async function alwaysOnHome() {
  const HOMES = new FakeNamespace<Old>("HOMES");
  const HOMES_LARGE = new FakeNamespace<Old>("HOMES_LARGE");
  const CLOUD_HOMES = new FakeNamespace<New>("CLOUD_HOMES");
  const env = {
    HOME_SECRET: SECRET, HOME_HOST_SUFFIX: SUFFIX, ADMIN_ORIGIN: "https://accounts.later.dog", INCLUDED_API: "https://cloud.later.dog/v1",
    LARGE_HOME_ACCOUNTS: "", CLOUD_HOME_ACCOUNTS: OWNER, ALWAYS_ON_ACCOUNTS: OWNER, HOMES, HOMES_LARGE, CLOUD_HOMES, STATE: emptyBucket(),
    COMPUTERS: { fetch: async () => new Response("{}") }, ACCOUNTS: {},
  };
  HOMES.bind((ctx) => new CloudHomeHost(ctx as never, env as never));
  HOMES_LARGE.bind((ctx) => new CloudHomeHostLarge(ctx as never, env as never));
  CLOUD_HOMES.bind((ctx) => new CloudHome(ctx as never, env as never));
  const settle = async () => {
    for (let round = 0; round < 5; round += 1) {
      await HOMES.settle();
      await HOMES_LARGE.settle();
      await CLOUD_HOMES.settle();
    }
  };
  await new HomesApi({} as never, env as never).open(OWNER);
  await settle();
  const machineId = (await homeIdentity(SECRET, OWNER, SUFFIX)).machineId;
  const object = () => CLOUD_HOMES.get(CLOUD_HOMES.idFromName(machineId)) as unknown as Kept;
  const resetObject = () => CLOUD_HOMES.resetObject(machineId) as unknown as Kept;
  return { object, resetObject, machine: CLOUD_HOMES.machine(machineId), settle };
}

const realTimeout = setTimeout;
const STEP_MS = 1_000;
const REAL_TURNS_A_STEP = 6;

function realTurn(): Promise<void> {
  return new Promise((resolve) => { realTimeout(resolve, 1); });
}

async function awaited(work: Promise<unknown>, waitMs: number): Promise<void> {
  let done = false;
  void work.then(() => { done = true; }, () => { done = true; });
  for (let waited = 0; waited <= waitMs && !done; waited += STEP_MS) {
    for (let turn = 0; turn < REAL_TURNS_A_STEP && !done; turn += 1) {
      await vi.advanceTimersByTimeAsync(0);
      await realTurn();
    }
    if (!done) await vi.advanceTimersByTimeAsync(STEP_MS);
  }
  expect(done).toBe(true);
}

async function settled(work: Promise<unknown>, settle: () => Promise<void>, waitMs = HOME_READ_TIMEOUT_MS + ANSWER_CHECK_TIMEOUT_MS): Promise<number> {
  const before = Date.now();
  await awaited(work, waitMs);
  const took = Date.now() - before;
  await awaited(settle(), waitMs);
  return took;
}

async function minuteChecks(home: Kept, settle: () => Promise<void>, checks: number): Promise<void> {
  for (let check = 0; check < checks; check += 1) {
    const before = Date.now();
    await settled(home.keepUp(), settle);
    await vi.advanceTimersByTimeAsync(Math.max(0, MINUTE - (Date.now() - before)));
  }
}

beforeEach(() => {
  resetWorld();
  vi.useFakeTimers({ now: Date.parse("2026-12-21T19:00:00Z"), toFake: ["setTimeout", "clearTimeout", "Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a home whose server takes requests but never answers them", () => {
  it("is restarted within minutes while a new image waits for it, where reading its activity used to hold every later check", async () => {
    const { object, machine, settle } = await alwaysOnHome();
    const home = object();
    await minuteChecks(home, settle, 2);
    world.images = { home: NEXT_IMAGE };
    world.answers.set("GET /api/cloud/activity", () => Response.json({ busy: true, nextAt: null, present: false }));
    await minuteChecks(home, settle, 1);
    expect(machine.signals).toBe(0);
    expect(machine.starts).toBe(1);
    const lastAnswer = Date.now();
    machine.wedged = true;
    await minuteChecks(home, settle, 3);
    expect(machine.starts).toBe(1);
    await minuteChecks(home, settle, 3);
    expect(machine.starts).toBe(2);
    expect(Date.now() - lastAnswer).toBeLessThan(7 * MINUTE);
    expect(machine.started?.image).toBe(NEXT_IMAGE);
    expect(machine.running).toBe(true);
    expect(FAKE_IMAGE).not.toBe(NEXT_IMAGE);
  });

  it("gives one check a bounded time, so the next minute's check always runs", async () => {
    const { object, machine, settle } = await alwaysOnHome();
    const home = object();
    await minuteChecks(home, settle, 1);
    machine.wedged = true;
    expect(await settled(home.keepUp(), settle)).toBeLessThanOrEqual(2 * ANSWER_CHECK_TIMEOUT_MS);
  });

  it("is still restarted after a deploy resets its object and the running home is started again, which keeps when it last answered", async () => {
    const { object, resetObject, machine, settle } = await alwaysOnHome();
    await minuteChecks(object(), settle, 2);
    const afterDeploy = resetObject();
    await awaited(settle(), MINUTE);
    await settled(afterDeploy.wakeForRoutine(), settle);
    expect(machine.starts).toBe(1);
    machine.wedged = true;
    await minuteChecks(afterDeploy, settle, 6);
    expect(machine.starts).toBe(2);
    expect(machine.running).toBe(true);
  });

  it("does not hold the minute check behind a message it cannot deliver", async () => {
    const { object, machine, settle } = await alwaysOnHome();
    const home = object();
    await minuteChecks(home, settle, 1);
    machine.wedged = true;
    const held = home as unknown as { outbox: unknown[] };
    held.outbox = [{ id: "send-1", at: Date.now(), path: "/api/bots/b1/messages", headers: {}, body: "{}" }];
    expect(await settled(home.deliverQueued(), settle, 2 * MINUTE)).toBeLessThan(MINUTE);
  });
});
