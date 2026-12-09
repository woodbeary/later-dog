import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StateBucket } from "../src/state.ts";

vi.mock("cloudflare:workers", async () => await import("./fake-containers.ts"));
vi.mock("@cloudflare/containers", async () => await import("./fake-containers.ts"));

const { FAKE_IMAGE, FakeNamespace, resetWorld, world } = await import("./fake-containers.ts");
const { CloudHomeHost, CloudHomeHostLarge, STOP_GRACE_MS } = await import("../src/host.ts");
const { CloudHome } = await import("../src/cloud-home.ts");
const { default: worker, HomesApi } = await import("../src/index.ts");
const { homeIdentity } = await import("../src/identity.ts");
const { cloudHomeName, frontGeneration, homeGenerations } = await import("../src/home-generations.ts");

const OWNER = "owner-account";
const SECRET = "test-home-secret";
const SUFFIX = "-home.later.dog";
const OWNER_HEADERS = { accept: "application/json", authorization: `Bearer laterdog_sess_${"o".repeat(43)}` };
const NEXT_IMAGE = "registry.cloudflare.com/acct/laterdog-home@sha256:" + "b".repeat(64);

type Old = InstanceType<typeof CloudHomeHost>;
type New = InstanceType<typeof CloudHome>;

function memoryBucket(): StateBucket & { objects: Map<string, ArrayBuffer> } {
  const objects = new Map<string, ArrayBuffer>();
  return {
    objects,
    async head(key) {
      return objects.has(key) ? {} : null;
    },
    async get(key) {
      const value = objects.get(key);
      return value ? { body: new Response(value).body as ReadableStream, httpEtag: '"etag"' } : null;
    },
    async put(key, value) {
      objects.set(key, value);
      return {};
    },
    async delete(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    },
    async list({ prefix }) {
      return { objects: [...objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })), truncated: false };
    },
  };
}

function person(state: { busy?: boolean; present?: boolean; nextAt?: number | null }) {
  world.answers.set("GET /api/cloud/activity", () => Response.json({ busy: state.busy ?? false, nextAt: state.nextAt ?? null, ...(state.present === undefined ? {} : { present: state.present }) }));
}

function cloud({ cloudAccounts = "", largeAccounts = "", alwaysOn = "" } = {}) {
  const HOMES = new FakeNamespace<Old>("HOMES");
  const HOMES_LARGE = new FakeNamespace<Old>("HOMES_LARGE");
  const CLOUD_HOMES = new FakeNamespace<New>("CLOUD_HOMES");
  const STATE = memoryBucket();
  const env = {
    HOME_SECRET: SECRET,
    HOME_HOST_SUFFIX: SUFFIX,
    ADMIN_ORIGIN: "https://accounts.later.dog",
    INCLUDED_API: "https://cloud.later.dog/v1",
    LARGE_HOME_ACCOUNTS: largeAccounts,
    CLOUD_HOME_ACCOUNTS: cloudAccounts,
    ALWAYS_ON_ACCOUNTS: alwaysOn,
    HOME_GENERATIONS: "",
    HOMES,
    HOMES_LARGE,
    CLOUD_HOMES,
    STATE,
    COMPUTERS: { fetch: async () => new Response("{}") },
    ACCOUNTS: {},
  };
  HOMES.bind((ctx) => new CloudHomeHost(ctx as never, env as never));
  HOMES_LARGE.bind((ctx) => new CloudHomeHostLarge(ctx as never, env as never));
  CLOUD_HOMES.bind((ctx) => new CloudHome(ctx as never, env as never));
  const api = new HomesApi({} as never, env as never);
  const settle = async () => {
    for (let round = 0; round < 5; round += 1) {
      await HOMES.settle();
      await HOMES_LARGE.settle();
      await CLOUD_HOMES.settle();
    }
  };
  const visit = async (machineId: string, path = "/api/bots", init: RequestInit = {}) =>
    worker.fetch(new Request(`https://${machineId}${SUFFIX}${path}`, { headers: OWNER_HEADERS, ...init }), env as never);
  const homeOf = <T>(namespace: InstanceType<typeof FakeNamespace<T>>, machineId: string): T => namespace.get(namespace.idFromName(machineId));
  return { env, HOMES, HOMES_LARGE, CLOUD_HOMES, STATE, api, settle, visit, homeOf };
}

async function machineOf(accountId: string): Promise<string> {
  return (await homeIdentity(SECRET, accountId, SUFFIX)).machineId;
}

beforeEach(() => resetWorld());

describe("a home on its own image", () => {
  it("starts on the named image, at its account's size, with the home's own routes", async () => {
    const { CLOUD_HOMES, HOMES, api, settle, visit } = cloud({ cloudAccounts: OWNER });
    const owner = await machineOf(OWNER);
    expect((await api.open(OWNER)).state).toBe("setting_up");
    await settle();
    const machine = CLOUD_HOMES.machine(owner);
    expect(machine.running).toBe(true);
    expect(machine.started).toMatchObject({ image: FAKE_IMAGE, instance: "standard-1", labels: { size: "standard" }, enableInternet: true });
    expect(machine.started?.env?.LATERDOG_CLOUD_MACHINE_ID).toBe(owner);
    expect([...machine.intercepts.keys()].sort()).toEqual(["email.internal", "google.internal", "state.r2"]);
    expect(machine.intercepts.get("state.r2")?.props).toMatchObject({ className: "CloudHome", method: "state", params: { home: HOMES.idFromName(owner).toString() } });
    expect(machine.lingerMs).toBeGreaterThan(0);
    expect(await (await visit(owner)).text()).toBe("home CLOUD_HOMES /api/bots");
    expect(HOMES.machine(owner).running).toBe(false);
    expect(world.overlaps).toEqual([]);
  });

  it("starts a listed large account on the larger instance", async () => {
    const { CLOUD_HOMES, api, settle } = cloud({ cloudAccounts: OWNER, largeAccounts: OWNER });
    const owner = await machineOf(OWNER);
    await api.open(OWNER);
    await settle();
    expect(CLOUD_HOMES.machine(owner).started).toMatchObject({ instance: "standard-4", labels: { size: "large" } });
  });

  it("keeps saving where the home always saved, so a move restores the same files", async () => {
    const { env, CLOUD_HOMES, HOMES, STATE, api, settle } = cloud({ cloudAccounts: OWNER });
    const owner = await machineOf(OWNER);
    await api.open(OWNER);
    await settle();
    const route = CLOUD_HOMES.machine(owner).intercepts.get("state.r2")!.props as { containerId: string; className: string; params: { token: string; home: string } };
    const saved = await CloudHome.outboundHandlers!.state(
      new Request("http://state.r2/manifest.json", { method: "PUT", body: "saved by the new home", headers: { authorization: `Bearer ${route.params.token}` } }),
      env as never,
      route,
    );
    expect(saved.status).toBe(201);
    expect([...STATE.objects.keys()]).toEqual([`homes/${HOMES.idFromName(owner).toString()}/manifest.json`]);
  });
});

describe("moving a home to a new image", () => {
  async function running(options: { largeAccounts?: string } = {}) {
    const setup = cloud({ cloudAccounts: OWNER, alwaysOn: OWNER, ...options });
    const owner = await machineOf(OWNER);
    await setup.api.open(OWNER);
    await setup.settle();
    const home = setup.homeOf(setup.CLOUD_HOMES, owner);
    return { ...setup, owner, home, machine: setup.CLOUD_HOMES.machine(owner) };
  }

  it("leaves the running home alone while its person is here, a turn runs, or a routine is due", async () => {
    const { home, machine, settle } = await running();
    world.images = { home: NEXT_IMAGE };
    for (const state of [{ present: true }, { busy: true, present: false }, { present: false, nextAt: Date.now() + 60_000 }, {}]) {
      person(state);
      await home.keepUp();
      await settle();
      expect(machine.signals).toBe(0);
      expect(machine.started?.image).toBe(FAKE_IMAGE);
    }
  });

  it("waits for a clean, recent save before it asks the home to stop", async () => {
    const { home, machine, settle } = await running();
    world.images = { home: NEXT_IMAGE };
    person({ present: false });
    for (const status of [null, { version: 1, state: "saving", updatedAt: Date.now() }, { version: 1, state: "saved", updatedAt: Date.now() - 10 * 60_000 }, { version: 1, state: "saved", updatedAt: Date.now(), unsaved: { count: 2 } }]) {
      world.saveStatus = () => status;
      await home.keepUp();
      await settle();
      expect(machine.signals).toBe(0);
    }
    expect(machine.execs.at(-1)).toEqual(["cat", "/run/laterdog-save-status.json"]);
  });

  it("restarts on the new image once its person is away and the save is clean, never running two", async () => {
    const { home, machine, settle, visit, owner } = await running();
    world.images = { home: NEXT_IMAGE };
    person({ present: false });
    await home.keepUp();
    await settle();
    expect(machine.signals).toBe(1);
    expect(machine.running).toBe(true);
    machine.exit?.();
    await settle();
    expect((home as unknown as { scheduled(name: string): number[] }).scheduled("keepUp").length).toBeGreaterThan(0);
    await home.keepUp();
    await settle();
    expect(machine.running).toBe(true);
    expect(machine.starts).toBe(2);
    expect(machine.started?.image).toBe(NEXT_IMAGE);
    expect(await (await visit(owner)).text()).toBe("home CLOUD_HOMES /api/bots");
    expect(world.overlaps).toEqual([]);
  });

  it("moves to the larger instance the same careful way when its account is listed large", async () => {
    const { env, home, machine, settle } = await running();
    env.LARGE_HOME_ACCOUNTS = OWNER;
    person({ present: true });
    await home.keepUp();
    await settle();
    expect(machine.signals).toBe(0);
    person({ present: false });
    await home.keepUp();
    await settle();
    expect(machine.signals).toBe(1);
    machine.exit?.();
    await home.keepUp();
    await settle();
    expect(machine.started).toMatchObject({ instance: "standard-4", labels: { size: "large" } });
  });

  it("starts a sleeping home on the new image when it next wakes", async () => {
    const { CLOUD_HOMES, api, settle, visit } = cloud({ cloudAccounts: OWNER });
    const owner = await machineOf(OWNER);
    await api.open(OWNER);
    await settle();
    const machine = CLOUD_HOMES.machine(owner);
    await machine.exit?.();
    await CLOUD_HOMES.get(CLOUD_HOMES.idFromName(owner)).destroy();
    world.images = { home: NEXT_IMAGE };
    expect((await visit(owner)).status).toBe(503);
    await settle();
    expect(machine.started?.image).toBe(NEXT_IMAGE);
    expect(machine.starts).toBe(2);
  });
});

describe("where a new home object is created", () => {
  const from = (request: Request, colo: string) => Object.defineProperty(request, "cf", { value: { colo } });

  it("creates a home first reached from the coast without the West hint, so it stays beside its person", async () => {
    const { CLOUD_HOMES, env } = cloud({ cloudAccounts: OWNER });
    const owner = await machineOf(OWNER);
    await worker.fetch(from(new Request(`https://${owner}${SUFFIX}/api/health`), "LAX"), env as never);
    expect(CLOUD_HOMES.hints.get(CLOUD_HOMES.idFromName(owner).toString())).toBeNull();
  });

  it("keeps the West hint when the first request comes from anywhere else", async () => {
    const { CLOUD_HOMES, env, api } = cloud({ cloudAccounts: `${OWNER},second-account` });
    const owner = await machineOf(OWNER);
    await worker.fetch(from(new Request(`https://${owner}${SUFFIX}/api/health`), "DFW"), env as never);
    await api.open("second-account");
    expect(CLOUD_HOMES.hints.get(CLOUD_HOMES.idFromName(owner).toString())).toBe("wnam");
    expect(CLOUD_HOMES.hints.get(CLOUD_HOMES.idFromName(await machineOf("second-account")).toString())).toBe("wnam");
  });
});

describe("handing a home over from its old computer", () => {
  async function onOldClass({ alwaysOn = OWNER } = {}) {
    const setup = cloud({ alwaysOn });
    const owner = await machineOf(OWNER);
    await setup.api.open(OWNER);
    await setup.settle();
    expect(setup.HOMES.machine(owner).running).toBe(true);
    setup.env.CLOUD_HOME_ACCOUNTS = OWNER;
    return { ...setup, owner, old: setup.HOMES.machine(owner), next: () => setup.CLOUD_HOMES.machine(owner), home: () => setup.homeOf(setup.CLOUD_HOMES, owner) };
  }

  it("keeps serving from the old computer while its person is here", async () => {
    const { owner, old, visit, settle, CLOUD_HOMES, api } = await onOldClass();
    person({ present: true });
    expect(await (await visit(owner)).text()).toBe("home HOMES /api/bots");
    expect((await api.summary(OWNER))?.state).toBe("ready");
    await settle();
    expect(CLOUD_HOMES.machine(owner).running).toBe(false);
    expect(old.signals).toBe(0);
  });

  it("takes over once its person is away: the old computer saves and stops first, then the new one starts", async () => {
    const setup = await onOldClass();
    const { owner, old, visit, settle, HOMES } = setup;
    person({ present: true });
    await visit(owner);
    await settle();
    await setup.home().keepUp();
    await settle();
    expect(old.signals).toBe(0);

    person({ present: false });
    await setup.home().keepUp();
    await settle();
    expect(old.signals).toBe(1);
    expect(setup.next().running).toBe(false);

    old.exit?.();
    await setup.home().keepUp();
    await settle();
    expect(setup.next().running).toBe(true);
    expect(await setup.homeOf(HOMES, owner).standing()).toBe("released");
    expect(await setup.home().standing()).toBe("holding");
    expect(await (await visit(owner)).text()).toBe("home CLOUD_HOMES /api/bots");
    expect(world.overlaps).toEqual([]);
  });

  it("ends an old computer still running long after it was asked to stop, so the new one can take over", async () => {
    const setup = await onOldClass();
    const { owner, old, visit, settle, HOMES } = setup;
    person({ present: true });
    await visit(owner);
    await settle();
    person({ present: false });
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      await setup.home().keepUp();
      await settle();
      expect(old.signals).toBe(1);

      clock.mockReturnValue(start + STOP_GRACE_MS - 1_000);
      await setup.home().keepUp();
      await settle();
      expect(old.running).toBe(true);
      expect(old.signals).toBe(1);
      expect(setup.next().running).toBe(false);

      clock.mockReturnValue(start + STOP_GRACE_MS);
      await setup.home().keepUp();
      await settle();
      expect(old.running).toBe(false);
      expect(setup.next().running).toBe(true);
      expect(await setup.homeOf(HOMES, owner).standing()).toBe("released");
      expect(world.overlaps).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it("takes over a sleeping home at its next visit, since nobody is using it", async () => {
    const setup = await onOldClass({ alwaysOn: "" });
    const { owner, old, visit, settle } = setup;
    old.exit?.();
    await setup.homeOf(setup.HOMES, owner).destroy();
    expect((await visit(owner)).status).toBe(503);
    await settle();
    expect(setup.next().running).toBe(true);
    expect(await (await visit(owner)).text()).toBe("home CLOUD_HOMES /api/bots");
    expect(world.overlaps).toEqual([]);
  });

  it("carries the messages the old computer was holding, and the old one never takes the home back for them", async () => {
    const setup = await onOldClass({ alwaysOn: "" });
    const { owner, old, env, settle, HOMES, visit } = setup;
    old.exit?.();
    await setup.homeOf(HOMES, owner).destroy();
    const ctx = HOMES.contexts.get(HOMES.idFromName(owner).toString())!;
    const held = { id: "send-1", path: "/api/bots/b/messages", headers: {}, body: "{}", at: Date.now() - 1_000, from: "device" };
    await ctx.storage.put("desk-outbox", [held]);
    const replacement = new CloudHomeHost(ctx as never, env as never);
    HOMES.objects.set(HOMES.idFromName(owner).toString(), replacement);
    await settle();

    const delivered: string[] = [];
    world.answers.set("POST /api/bots/b/messages", (request) => {
      delivered.push(new URL(request.url).pathname);
      return Response.json({ ok: true });
    });
    await visit(owner);
    await settle();
    expect(setup.next().running).toBe(true);
    expect(await ctx.storage.get("desk-outbox")).toEqual([]);
    await visit(owner);
    await settle();
    expect(delivered).toEqual(["/api/bots/b/messages"]);

    await replacement.deliverQueued();
    await settle();
    expect(old.running).toBe(false);
    expect(await replacement.standing()).toBe("released");
    expect(world.overlaps).toEqual([]);
  });

  it("goes back to the old computer the same careful way when the account is taken off the list", async () => {
    const setup = await onOldClass();
    const { owner, old, env, visit, settle } = setup;
    person({ present: false });
    expect(await (await visit(owner)).text()).toBe("home HOMES /api/bots");
    await settle();
    await setup.home().keepUp();
    await settle();
    old.exit?.();
    await setup.home().keepUp();
    await settle();
    expect(setup.next().running).toBe(true);

    env.CLOUD_HOME_ACCOUNTS = "";
    expect((await visit(owner)).status).toBe(503);
    await settle();
    expect(setup.next().signals).toBe(1);
    expect(old.running).toBe(false);
    setup.next().exit?.();
    await visit(owner);
    await settle();
    expect(old.running).toBe(true);
    expect(await (await visit(owner)).text()).toBe("home HOMES /api/bots");
    expect(world.overlaps).toEqual([]);
  });

  it("never takes the home back from an old computer that is its front door again, even before the deploy reaches the new object", async () => {
    const setup = await onOldClass();
    const { owner, old, env, visit, settle, CLOUD_HOMES } = setup;
    person({ present: false });
    await visit(owner);
    await settle();
    await setup.home().keepUp();
    await settle();
    old.exit?.();
    await setup.home().keepUp();
    await settle();
    expect(setup.next().running).toBe(true);

    const id = CLOUD_HOMES.idFromName(owner).toString();
    const behind = new CloudHome(CLOUD_HOMES.contexts.get(id)! as never, { ...env, CLOUD_HOME_ACCOUNTS: OWNER } as never);
    CLOUD_HOMES.objects.set(id, behind);
    await settle();
    env.CLOUD_HOME_ACCOUNTS = "";
    await visit(owner);
    await settle();
    setup.next().exit?.();
    await visit(owner);
    await settle();
    expect(old.running).toBe(true);

    const signals = old.signals;
    await behind.keepUp();
    await settle();
    await behind.keepUp();
    await settle();
    expect(old.signals).toBe(signals);
    expect(old.running).toBe(true);
    expect(setup.next().running).toBe(false);
    expect(await setup.homeOf(setup.HOMES, owner).standing()).toBe("holding");
    expect(world.overlaps).toEqual([]);
  });

  it("never takes the home while its old computer cannot answer, as while a deploy resets it", async () => {
    const setup = await onOldClass();
    const { owner, old, visit, settle, HOMES } = setup;
    const former = setup.homeOf(HOMES, owner);
    const resetting = vi.spyOn(former, "handoverReport").mockRejectedValue(new Error("Durable Object reset because its code was updated."));
    person({ present: true });
    expect(await (await visit(owner)).text()).toBe("home HOMES /api/bots");
    await settle();
    expect(old.signals).toBe(0);

    person({ present: false });
    await setup.home().keepUp();
    await settle();
    await setup.home().keepUp();
    await settle();
    expect(old.signals).toBe(0);
    expect(setup.next().running).toBe(false);
    expect(await former.standing()).toBe("holding");

    resetting.mockRestore();
    await setup.home().keepUp();
    await settle();
    expect(old.signals).toBe(1);
    expect(world.overlaps).toEqual([]);
  });

  it("finds the home's owner from the old computer when every home is listed", async () => {
    const setup = cloud();
    const owner = await machineOf(OWNER);
    await setup.api.open(OWNER);
    await setup.settle();
    setup.HOMES.machine(owner).exit?.();
    await setup.homeOf(setup.HOMES, owner).destroy();
    setup.env.CLOUD_HOME_ACCOUNTS = "*";
    expect((await setup.visit(owner)).status).toBe(503);
    await setup.settle();
    expect(setup.CLOUD_HOMES.machine(owner).running).toBe(true);
    expect(await (await setup.visit(owner)).text()).toBe("home CLOUD_HOMES /api/bots");
    expect((await setup.visit(await machineOf("nobody-here"))).status).toBe(404);
  });

  it("removes every copy of a moved home and its saved data", async () => {
    const setup = await onOldClass({ alwaysOn: "" });
    const { owner, old, STATE, HOMES, api, settle, visit } = setup;
    old.exit?.();
    await setup.homeOf(HOMES, owner).destroy();
    await visit(owner);
    await settle();
    STATE.objects.set(`homes/${HOMES.idFromName(owner).toString()}/manifest.json`, new ArrayBuffer(1));
    expect(await api.remove(OWNER)).toEqual({ removed: 1 });
    expect(setup.next().running).toBe(false);
    expect(STATE.objects.size).toBe(0);
    expect((await visit(owner)).status).toBe(404);
  });
});

describe("moving a home to a new object near its person", () => {
  const from = (request: Request, colo: string) => Object.defineProperty(request, "cf", { value: { colo } });

  async function onCloudHome() {
    const setup = cloud({ cloudAccounts: OWNER, largeAccounts: OWNER, alwaysOn: OWNER });
    const owner = await machineOf(OWNER);
    await setup.api.open(OWNER);
    await setup.settle();
    expect(setup.CLOUD_HOMES.machine(owner).running).toBe(true);
    const generation = (n: number) => setup.homeOf(setup.CLOUD_HOMES, cloudHomeName(owner, n));
    const machineOfGeneration = (n: number) => setup.CLOUD_HOMES.machine(cloudHomeName(owner, n));
    const visitFrom = (colo: string) => worker.fetch(from(new Request(`https://${owner}${SUFFIX}/api/bots`, { headers: OWNER_HEADERS }), colo), setup.env as never);
    return { ...setup, owner, generation, machineOfGeneration, visitFrom };
  }

  it("reads each account's generations, and changes nothing for an account the setting does not name", () => {
    const env = { CLOUD_HOME_ACCOUNTS: "a,b,c,d,e,f,g", HOME_GENERATIONS: JSON.stringify({ a: [0, 1], b: [1, 0], c: [], d: [1, 1], e: [-1], f: "1", g: [0, 2.5] }) };
    expect(homeGenerations(env, "a")).toEqual([0, 1]);
    expect(frontGeneration(env, "a")).toBe(1);
    expect(frontGeneration(env, "b")).toBe(0);
    for (const account of ["c", "d", "e", "f", "g", "unlisted"]) expect(homeGenerations(env, account)).toEqual([0]);
    expect(homeGenerations({ CLOUD_HOME_ACCOUNTS: "a", HOME_GENERATIONS: "{not json" }, "a")).toEqual([0]);
    expect(homeGenerations({ CLOUD_HOME_ACCOUNTS: "a" }, "a")).toEqual([0]);
    expect(homeGenerations({ CLOUD_HOME_ACCOUNTS: "*", HOME_GENERATIONS: JSON.stringify({ a: [0, 1] }) }, "a")).toEqual([0]);
    expect(cloudHomeName("m", 0)).toBe("m");
    expect(cloudHomeName("m", 2)).toBe("m/generation-2");
  });

  it("creates the new object where its person's request entered, and serves from the former one while the person is here", async () => {
    const setup = await onCloudHome();
    setup.env.HOME_GENERATIONS = JSON.stringify({ [OWNER]: [0, 1] });
    person({ present: true });
    expect((await setup.visitFrom("LAX")).status).toBe(200);
    await setup.settle();
    expect(setup.CLOUD_HOMES.hints.get(setup.CLOUD_HOMES.idFromName(cloudHomeName(setup.owner, 1)).toString())).toBeNull();
    await setup.generation(1).keepUp();
    await setup.settle();
    expect(setup.machineOfGeneration(0).running).toBe(true);
    expect(setup.machineOfGeneration(0).signals).toBe(0);
    expect(setup.machineOfGeneration(1).running).toBe(false);
  });

  it("routes a caller that is not on the coast to the generation the home is leaving, so only the coast creates the new one", async () => {
    const setup = await onCloudHome();
    setup.env.HOME_GENERATIONS = JSON.stringify({ [OWNER]: [0, 1] });
    expect((await setup.visitFrom("DFW")).status).toBe(200);
    await setup.api.summary(OWNER);
    await setup.settle();
    expect(setup.CLOUD_HOMES.hints.has(setup.CLOUD_HOMES.idFromName(cloudHomeName(setup.owner, 1)).toString())).toBe(false);
    expect(setup.machineOfGeneration(0).running).toBe(true);
  });

  it("takes the home over once its person is away, after the former object saved and stopped, and only one computer ever runs", async () => {
    const setup = await onCloudHome();
    setup.env.HOME_GENERATIONS = JSON.stringify({ [OWNER]: [0, 1] });
    person({ present: true });
    await setup.visitFrom("LAX");
    await setup.settle();
    person({ present: false });
    await setup.generation(1).keepUp();
    await setup.settle();
    expect(setup.machineOfGeneration(0).signals).toBe(1);
    expect(setup.machineOfGeneration(1).running).toBe(false);
    setup.machineOfGeneration(0).exit?.();
    await setup.generation(1).keepUp();
    await setup.settle();
    expect(setup.machineOfGeneration(1).running).toBe(true);
    expect(setup.machineOfGeneration(1).started).toMatchObject({ instance: "standard-4" });
    expect(await setup.generation(0).standing()).toBe("released");
    expect(await setup.generation(1).standing()).toBe("holding");
    expect(world.overlaps).toEqual([]);
  });

  it("goes back to the former object when the setting puts it last again, which keeps the way back", async () => {
    const setup = await onCloudHome();
    setup.env.HOME_GENERATIONS = JSON.stringify({ [OWNER]: [0, 1] });
    await setup.visitFrom("LAX");
    person({ present: false });
    await setup.generation(1).keepUp();
    await setup.settle();
    setup.machineOfGeneration(0).exit?.();
    await setup.generation(1).keepUp();
    await setup.settle();
    expect(setup.machineOfGeneration(1).running).toBe(true);

    setup.env.HOME_GENERATIONS = JSON.stringify({ [OWNER]: [1, 0] });
    await setup.generation(1).keepUp();
    await setup.generation(0).keepUp();
    await setup.settle();
    expect(setup.machineOfGeneration(1).signals).toBe(1);
    setup.machineOfGeneration(1).exit?.();
    await setup.generation(0).keepUp();
    await setup.settle();
    expect(setup.machineOfGeneration(0).running).toBe(true);
    expect(await setup.generation(0).standing()).toBe("holding");
    expect(await setup.generation(1).standing()).toBe("released");
    expect(world.overlaps).toEqual([]);
  });

  it("remembers which object it handed the home to, so taking the setting away never starts a second computer", async () => {
    const setup = await onCloudHome();
    setup.env.HOME_GENERATIONS = JSON.stringify({ [OWNER]: [0, 1] });
    await setup.visitFrom("LAX");
    person({ present: false });
    await setup.generation(1).keepUp();
    await setup.settle();
    setup.machineOfGeneration(0).exit?.();
    await setup.generation(1).keepUp();
    await setup.settle();
    expect(setup.machineOfGeneration(1).running).toBe(true);

    setup.env.HOME_GENERATIONS = "";
    person({ present: true });
    await setup.generation(0).keepUp();
    await setup.settle();
    expect(setup.machineOfGeneration(0).running).toBe(false);
    expect(setup.machineOfGeneration(1).signals).toBe(0);
    person({ present: false });
    await setup.generation(0).keepUp();
    await setup.settle();
    expect(setup.machineOfGeneration(1).signals).toBe(1);
    setup.machineOfGeneration(1).exit?.();
    await setup.generation(0).keepUp();
    await setup.settle();
    expect(setup.machineOfGeneration(0).running).toBe(true);
    expect(world.overlaps).toEqual([]);
  });

  it("stops the moved home wherever it went before an old class starts, when the account leaves CloudHome", async () => {
    const setup = await onCloudHome();
    setup.env.HOME_GENERATIONS = JSON.stringify({ [OWNER]: [0, 1] });
    await setup.visitFrom("LAX");
    person({ present: false });
    await setup.generation(1).keepUp();
    await setup.settle();
    setup.machineOfGeneration(0).exit?.();
    await setup.generation(1).keepUp();
    await setup.settle();
    expect(setup.machineOfGeneration(1).running).toBe(true);

    setup.env.CLOUD_HOME_ACCOUNTS = "";
    await setup.visitFrom("LAX");
    await setup.settle();
    expect(setup.machineOfGeneration(1).signals).toBe(1);
    expect(setup.HOMES_LARGE.machine(setup.owner).running).toBe(false);
    setup.machineOfGeneration(1).exit?.();
    await setup.visitFrom("LAX");
    await setup.settle();
    expect(setup.HOMES_LARGE.machine(setup.owner).running).toBe(true);
    expect(world.overlaps).toEqual([]);
  });
});

