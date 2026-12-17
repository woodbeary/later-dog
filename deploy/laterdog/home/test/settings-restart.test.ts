import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", async () => await import("./fake-containers.ts"));
vi.mock("@cloudflare/containers", async () => await import("./fake-containers.ts"));

const { FakeNamespace, resetWorld, world } = await import("./fake-containers.ts");
const { CloudHomeHost, CloudHomeHostLarge } = await import("../src/host.ts");
const { default: worker, HomesApi } = await import("../src/index.ts");
const { homeIdentity } = await import("../src/identity.ts");
const { PERSON_QUIET_MS, ROUTINE_CLEARANCE_MS, clearToRestart, personActs, settingsFingerprint, settingsWaiting } = await import("../src/settings-restart.ts");

const OWNER = "7eaec07f-4e74-4682-81c2-d3bf10549606";
const SECRET = "test-home-secret";
const SUFFIX = "-home.later.dog";
const OWNER_TOKEN = `laterdog_sess_${"o".repeat(43)}`;
const T0 = Date.parse("2026-12-05T01:00:00Z");
const MINUTE = 60_000;

type Host = InstanceType<typeof CloudHomeHost>;
type Driven = Host & { envVars: Record<string, string>; keepUp(): Promise<void>; wakeForRoutine(): Promise<void>; onActivityExpired(): Promise<void>; onStop(stop: { exitCode: number; reason: string }): void };

let now = T0;

async function home(alwaysOnAccounts: string) {
  const HOMES = new FakeNamespace<Host>("HOMES");
  const HOMES_LARGE = new FakeNamespace<Host>("HOMES_LARGE");
  const env: Record<string, unknown> = {
    HOME_SECRET: SECRET, HOME_HOST_SUFFIX: SUFFIX, ADMIN_ORIGIN: "https://accounts.later.dog", INCLUDED_API: "https://cloud.later.dog/v1",
    LARGE_HOME_ACCOUNTS: "", ALWAYS_ON_ACCOUNTS: alwaysOnAccounts, HOME_WAKE_GUARD: "learning", HOMES, HOMES_LARGE, STATE: {},
    COMPUTERS: { fetch: async () => Response.json({ trial: { state: "active" } }, { status: 201 }) }, ACCOUNTS: {},
  };
  HOMES.bind((ctx) => new CloudHomeHost(ctx as never, env as never));
  HOMES_LARGE.bind((ctx) => new CloudHomeHostLarge(ctx as never, env as never));
  await new HomesApi({} as never, env as never).open(OWNER);
  await HOMES.settle();
  const machineId = (await homeIdentity(SECRET, OWNER, SUFFIX)).machineId;
  const host = HOMES.get(HOMES.idFromName(machineId)) as unknown as Driven;
  const machine = HOMES.machine(machineId);
  const settle = () => HOMES.settle();
  const visit = async (method: string, path: string) => {
    const response = await worker.fetch(new Request(`https://${machineId}${SUFFIX}${path}`, { method, headers: { accept: "application/json", authorization: `Bearer ${OWNER_TOKEN}` } }), env as never);
    await settle();
    return response;
  };
  const changeSettings = () => {
    env.CODEX_ARCHIVE_ACCOUNTS = OWNER;
    host.envVars = { ...host.envVars, LATERDOG_ARCHIVE_CODEX_SESSIONS: "1" };
  };
  const restartOnce = async () => {
    machine.exit?.();
    host.onStop({ exitCode: 0, reason: "restarting into new settings" });
    await settle();
    await host.keepUp();
    await settle();
  };
  if (alwaysOnAccounts) {
    await host.keepUp();
    await settle();
  }
  return { host, machine, settle, visit, changeSettings, restartOnce };
}

function working(activity: { busy: boolean; nextAt: number | null } | null) {
  world.answers.set("GET /api/cloud/activity", () => activity ? Response.json(activity) : new Response("no", { status: 503 }));
}

beforeEach(() => {
  resetWorld();
  now = T0;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  world.sessions.add(OWNER_TOKEN);
  working({ busy: false, nextAt: null });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("deciding to restart into new settings", () => {
  it("waits for changed settings and 30 minutes in which the person sent nothing", () => {
    expect(settingsWaiting("a", "a", T0, T0 + PERSON_QUIET_MS)).toBe(false);
    expect(settingsWaiting("a", "b", T0, T0 + PERSON_QUIET_MS - 1)).toBe(false);
    expect(settingsWaiting("a", "b", T0, T0 + PERSON_QUIET_MS)).toBe(true);
    expect(settingsWaiting(undefined, "b", T0, T0 + PERSON_QUIET_MS)).toBe(true);
  });

  it("is clear only with no dog working, no routine due soon, and an answer it could read", () => {
    expect(clearToRestart({ busy: false, nextAt: null }, T0)).toBe(true);
    expect(clearToRestart({ busy: true, nextAt: null }, T0)).toBe(false);
    expect(clearToRestart({ busy: true, restartCuts: false, nextAt: null }, T0)).toBe(true);
    expect(clearToRestart({ busy: true, restartCuts: true, nextAt: null }, T0)).toBe(false);
    expect(clearToRestart(null, T0)).toBe(false);
    expect(clearToRestart({ busy: false, nextAt: T0 + ROUTINE_CLEARANCE_MS }, T0)).toBe(false);
    expect(clearToRestart({ busy: false, nextAt: T0 + ROUTINE_CLEARANCE_MS + 1 }, T0)).toBe(true);
  });

  it("counts a message, typing or any change as the person acting, and reading as not", () => {
    const at = (method: string) => new Request("https://h1-home.later.dog/api/bots/b1/messages", { method });
    expect(personActs(at("POST"))).toBe(true);
    expect(personActs(at("PATCH"))).toBe(true);
    expect(personActs(at("DELETE"))).toBe(true);
    expect(personActs(at("GET"))).toBe(false);
    expect(personActs(at("HEAD"))).toBe(false);
  });

  it("names the same settings the same way whatever their order, and different settings differently", async () => {
    expect(await settingsFingerprint({ A: "1", B: "2" })).toBe(await settingsFingerprint({ B: "2", A: "1" }));
    expect(await settingsFingerprint({ A: "1", B: "2" })).not.toBe(await settingsFingerprint({ A: "1", B: "3" }));
    expect(await settingsFingerprint({ A: "1" })).not.toBe(await settingsFingerprint({ A: "1", B: "" }));
  });
});

describe("an always-on home whose settings changed while it ran", () => {
  it("restarts into them once its person has sent nothing for 30 minutes, then stays up", async () => {
    const h = await home(OWNER);
    expect(h.machine.running).toBe(true);
    const starts = h.machine.starts;
    h.changeSettings();
    now = T0 + 29 * MINUTE;
    await h.host.keepUp();
    expect(h.machine.signals).toBe(0);
    now = T0 + 31 * MINUTE;
    await h.host.keepUp();
    expect(h.machine.signals).toBe(1);
    await h.restartOnce();
    expect(h.machine.running).toBe(true);
    expect(h.machine.starts).toBe(starts + 1);
    now = T0 + 90 * MINUTE;
    await h.host.keepUp();
    expect(h.machine.signals).toBe(1);
  });

  it("waits 30 minutes from the person's last message, while reading does not count", async () => {
    const h = await home(OWNER);
    h.changeSettings();
    now = T0 + 20 * MINUTE;
    await h.visit("POST", "/api/bots/b1/messages");
    now = T0 + 40 * MINUTE;
    await h.visit("GET", "/api/bots");
    now = T0 + 49 * MINUTE;
    await h.host.keepUp();
    expect(h.machine.signals).toBe(0);
    now = T0 + 51 * MINUTE;
    await h.host.keepUp();
    expect(h.machine.signals).toBe(1);
  });

  it("keeps running while a dog works, while a routine is due, or when it cannot tell", async () => {
    const h = await home(OWNER);
    h.changeSettings();
    now = T0 + 31 * MINUTE;
    for (const activity of [{ busy: true, nextAt: null }, { busy: false, nextAt: now + MINUTE }, null]) {
      working(activity);
      await h.host.keepUp();
    }
    expect(h.machine.signals).toBe(0);
    expect(h.machine.running).toBe(true);
  });

  it("stays up when it already runs its current settings", async () => {
    const h = await home(OWNER);
    now = T0 + 120 * MINUTE;
    await h.host.keepUp();
    expect(h.machine.signals).toBe(0);
  });

  it("does not count a start that found the home already running as a start with the new settings", async () => {
    const h = await home(OWNER);
    h.changeSettings();
    await h.host.wakeForRoutine();
    await h.settle();
    now = T0 + 31 * MINUTE;
    await h.host.keepUp();
    expect(h.machine.signals).toBe(1);
  });
});

describe("a home that is not always on", () => {
  it("still just goes to sleep when nobody uses it", async () => {
    const h = await home("");
    await h.visit("GET", "/api/bots");
    expect(h.machine.running).toBe(true);
    await h.host.onActivityExpired();
    expect(h.machine.signals).toBe(1);
  });
});
