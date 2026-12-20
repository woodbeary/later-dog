import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StateBucket } from "../src/state.ts";

vi.mock("cloudflare:workers", async () => await import("./fake-containers.ts"));
vi.mock("@cloudflare/containers", async () => await import("./fake-containers.ts"));

const { FakeNamespace, resetWorld, world } = await import("./fake-containers.ts");
const { CloudHomeHost, CloudHomeHostLarge, PERSON_SLEEP_AFTER } = await import("../src/host.ts");
const { CloudHome } = await import("../src/cloud-home.ts");
const { default: worker, HomesApi } = await import("../src/index.ts");
const { homeIdentity } = await import("../src/identity.ts");
const { sleepSeconds } = await import("../src/machine-host.ts");
const { WAKE_EARLY_MS } = await import("../src/activity.ts");
const { WAKE_HEADER } = await import("../src/waking.ts");

const CUSTOMER = "customer-account";
const OWNER = "owner-account";
const SECRET = "test-home-secret";
const SUFFIX = "-home.later.dog";
const SESSION = { accept: "application/json", authorization: `Bearer laterdog_sess_${"c".repeat(43)}` };
const IDLE_MS = sleepSeconds(PERSON_SLEEP_AFTER) * 1000;
const MINUTE = 60_000;

type Old = InstanceType<typeof CloudHomeHost>;
type New = InstanceType<typeof CloudHome> & { alarm(): Promise<void>; scheduled(callback: string): number[] };

let now = Date.parse("2026-12-20T03:00:00Z");

function bucket(): StateBucket {
  const objects = new Map<string, ArrayBuffer>();
  return {
    async head(key) { return objects.has(key) ? {} : null; },
    async get(key) {
      const value = objects.get(key);
      return value ? { body: new Response(value).body as ReadableStream, httpEtag: '"etag"' } : null;
    },
    async put(key, value) { objects.set(key, value); return {}; },
    async delete(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key); },
    async list({ prefix }) { return { objects: [...objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })), truncated: false }; },
  };
}

function dogs(state: { busy?: boolean; nextAt?: number | null }) {
  world.answers.set("GET /api/cloud/activity", () => Response.json({ busy: state.busy ?? false, nextAt: state.nextAt ?? null }));
}

async function homeFor(accountId: string) {
  const HOMES = new FakeNamespace<Old>("HOMES");
  const HOMES_LARGE = new FakeNamespace<Old>("HOMES_LARGE");
  const CLOUD_HOMES = new FakeNamespace<New>("CLOUD_HOMES");
  const env = {
    HOME_SECRET: SECRET, HOME_HOST_SUFFIX: SUFFIX, ADMIN_ORIGIN: "https://accounts.later.dog", INCLUDED_API: "https://cloud.later.dog/v1",
    LARGE_HOME_ACCOUNTS: "", CLOUD_HOME_ACCOUNTS: `${CUSTOMER},${OWNER}`, ALWAYS_ON_ACCOUNTS: OWNER, OWNER_ACCOUNTS: OWNER,
    HOMES, HOMES_LARGE, CLOUD_HOMES, STATE: bucket(), COMPUTERS: { fetch: async () => new Response("{}") }, ACCOUNTS: {},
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
  const machineId = (await homeIdentity(SECRET, accountId, SUFFIX)).machineId;
  await new HomesApi({} as never, env as never).open(accountId);
  await settle();
  const visit = (path = "/api/bots") => worker.fetch(new Request(`https://${machineId}${SUFFIX}${path}`, { headers: SESSION }), env as never);
  const read = async (path = "/api/bots") => {
    const response = await visit(path);
    const answer = { status: response.status, wake: response.headers.get(WAKE_HEADER), text: await response.text() };
    await settle();
    return answer;
  };
  const home = CLOUD_HOMES.get(CLOUD_HOMES.idFromName(machineId));
  const machine = CLOUD_HOMES.machine(machineId);
  const later = async (ms: number) => {
    now += ms;
    await home.alarm();
    await settle();
  };
  const exits = async () => {
    machine.exit?.();
    await settle();
  };
  return { home, machine, visit, read, later, exits, settle };
}

beforeEach(() => {
  resetWorld();
  vi.spyOn(Date, "now").mockImplementation(() => now);
});

afterEach(() => vi.restoreAllMocks());

describe("a customer's home with nothing to do", () => {
  it("asks its computer to stop once 30 minutes pass with no request, no running turn and no open app", async () => {
    dogs({});
    const h = await homeFor(CUSTOMER);
    expect(h.machine.running).toBe(true);
    expect((await h.read()).text).toBe("home CLOUD_HOMES /api/bots");
    await h.later(IDLE_MS - MINUTE);
    expect(h.machine.signals).toBe(0);
    await h.later(2 * MINUTE);
    expect(h.machine.signals).toBe(1);
  });

  it("is asked to stop, not ended, so it saves its dogs on the way down as it does before any restart", async () => {
    dogs({});
    const h = await homeFor(CUSTOMER);
    await h.later(IDLE_MS + MINUTE);
    expect(h.machine.signals).toBe(1);
    expect(h.machine.running).toBe(true);
    await h.exits();
    expect(h.machine.running).toBe(false);
  });

  it("starts again on the next request after it slept, and serves once it is up", async () => {
    dogs({});
    const h = await homeFor(CUSTOMER);
    await h.later(IDLE_MS + MINUTE);
    await h.exits();
    expect(await h.read()).toMatchObject({ status: 503, wake: "waking" });
    await h.settle();
    expect(h.machine.running).toBe(true);
    expect(h.machine.starts).toBe(2);
    expect(await h.read()).toMatchObject({ status: 200, text: "home CLOUD_HOMES /api/bots" });
  });

  it("sleeps until a minute before a dog's next routine, then wakes for it", async () => {
    const routineAt = now + 3 * 60 * MINUTE;
    dogs({ nextAt: routineAt });
    const h = await homeFor(CUSTOMER);
    await h.later(IDLE_MS + MINUTE);
    expect(h.machine.signals).toBe(1);
    expect(h.home.scheduled("wakeForRoutine")).toEqual([routineAt - WAKE_EARLY_MS]);
    await h.exits();
    now = routineAt - WAKE_EARLY_MS;
    await h.home.alarm();
    await h.settle();
    expect(h.machine.running).toBe(true);
    expect(h.machine.starts).toBe(2);
  });
});

describe("a customer's home in use", () => {
  it("stays up while a dog's turn runs, however long it takes", async () => {
    const working = { busy: true };
    dogs(working);
    const h = await homeFor(CUSTOMER);
    await h.later(IDLE_MS + MINUTE);
    await h.later(5 * IDLE_MS);
    expect(h.machine.signals).toBe(0);
    working.busy = false;
    await h.later(IDLE_MS + MINUTE);
    expect(h.machine.signals).toBe(1);
  });

  it("stays up while an app holds its live events open, and sleeps 30 minutes after the app lets go", async () => {
    dogs({});
    world.answers.set("GET /api/events", () => new Response(new ReadableStream({ start() {} }), { headers: { "content-type": "text/event-stream" } }));
    const h = await homeFor(CUSTOMER);
    const events = await h.visit("/api/events");
    expect(events.status).toBe(200);
    await h.later(IDLE_MS + MINUTE);
    await h.later(4 * IDLE_MS);
    expect(h.machine.signals).toBe(0);
    await events.body!.cancel();
    await h.settle();
    await h.later(IDLE_MS - MINUTE);
    expect(h.machine.signals).toBe(0);
    await h.later(2 * MINUTE);
    expect(h.machine.signals).toBe(1);
  });
});

describe("the owner's home", () => {
  it("never stops for being idle, and keeps checking on itself instead", async () => {
    dogs({});
    const h = await homeFor(OWNER);
    for (let hour = 0; hour < 24; hour += 1) await h.later(60 * MINUTE);
    expect(h.machine.signals).toBe(0);
    expect(h.machine.running).toBe(true);
    expect(h.home.scheduled("keepUp").length).toBeGreaterThan(0);
  });
});
