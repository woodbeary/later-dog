import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", async () => await import("./fake-containers.ts"));
vi.mock("@cloudflare/containers", async () => await import("./fake-containers.ts"));

const { FakeNamespace, resetWorld, world } = await import("./fake-containers.ts");
const { CloudHomeHost, CloudHomeHostLarge } = await import("../src/host.ts");
const { HomesApi } = await import("../src/index.ts");
const { homeIdentity } = await import("../src/identity.ts");
const { ROUTINE_CLEARANCE_MS, restartsIntoNewSettings, settingsFingerprint } = await import("../src/settings-restart.ts");

const OWNER = "7eaec07f-4e74-4682-81c2-d3bf10549606";
const SECRET = "test-home-secret";
const SUFFIX = "-home.later.dog";
const NOW = Date.parse("2026-12-05T01:00:00Z");

type Host = InstanceType<typeof CloudHomeHost>;
type Driven = Host & { envVars: Record<string, string>; keepUp(): Promise<void>; wakeForRoutine(): Promise<void>; onActivityExpired(): Promise<void>; onStop(stop: { exitCode: number; reason: string }): void };

async function home(alwaysOnAccounts: string) {
  const HOMES = new FakeNamespace<Host>("HOMES");
  const HOMES_LARGE = new FakeNamespace<Host>("HOMES_LARGE");
  const env: Record<string, unknown> = {
    HOME_SECRET: SECRET, HOME_HOST_SUFFIX: SUFFIX, ADMIN_ORIGIN: "https://accounts.later.dog", INCLUDED_API: "https://cloud.later.dog/v1",
    LARGE_HOME_ACCOUNTS: "", ALWAYS_ON_ACCOUNTS: alwaysOnAccounts, HOMES, HOMES_LARGE, STATE: {},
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
  await host.keepUp();
  await settle();
  return { host, machine, settle, env };
}

function working(activity: { busy: boolean; nextAt: number | null } | null) {
  world.answers.set("GET /api/cloud/activity", () => activity ? Response.json(activity) : new Response("no", { status: 503 }));
}

function settingsChange(h: { host: Driven; env: Record<string, unknown> }) {
  h.env.CODEX_ARCHIVE_ACCOUNTS = OWNER;
  h.host.envVars = { ...h.host.envVars, LATERDOG_ARCHIVE_CODEX_SESSIONS: "1" };
}

beforeEach(() => {
  resetWorld();
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});

describe("deciding to restart into new settings", () => {
  it("restarts only for changed settings, with nobody working and no routine due soon", async () => {
    const quiet = { busy: false, nextAt: null };
    expect(restartsIntoNewSettings("a", "a", quiet, NOW)).toBe(false);
    expect(restartsIntoNewSettings("a", "b", quiet, NOW)).toBe(true);
    expect(restartsIntoNewSettings(undefined, "b", quiet, NOW)).toBe(true);
    expect(restartsIntoNewSettings("a", "b", { busy: true, nextAt: null }, NOW)).toBe(false);
    expect(restartsIntoNewSettings("a", "b", null, NOW)).toBe(false);
    expect(restartsIntoNewSettings("a", "b", { busy: false, nextAt: NOW + ROUTINE_CLEARANCE_MS }, NOW)).toBe(false);
    expect(restartsIntoNewSettings("a", "b", { busy: false, nextAt: NOW + ROUTINE_CLEARANCE_MS + 1 }, NOW)).toBe(true);
  });

  it("names the same settings the same way whatever their order, and different settings differently", async () => {
    expect(await settingsFingerprint({ A: "1", B: "2" })).toBe(await settingsFingerprint({ B: "2", A: "1" }));
    expect(await settingsFingerprint({ A: "1", B: "2" })).not.toBe(await settingsFingerprint({ A: "1", B: "3" }));
    expect(await settingsFingerprint({ A: "1" })).not.toBe(await settingsFingerprint({ A: "1", B: "" }));
  });
});

describe("an always-on home whose settings changed while it ran", () => {
  it("restarts into them once nobody has used it and no dog is working, then stays up", async () => {
    const h = await home(OWNER);
    expect(h.machine.running).toBe(true);
    const starts = h.machine.starts;
    working({ busy: false, nextAt: null });
    await h.host.onActivityExpired();
    expect(h.machine.signals).toBe(0);
    settingsChange(h);
    await h.host.onActivityExpired();
    expect(h.machine.signals).toBe(1);
    h.machine.exit?.();
    h.host.onStop({ exitCode: 0, reason: "restarting into new settings" });
    await h.settle();
    await h.host.keepUp();
    await h.settle();
    expect(h.machine.running).toBe(true);
    expect(h.machine.starts).toBe(starts + 1);
    await h.host.onActivityExpired();
    expect(h.machine.signals).toBe(1);
  });

  it("keeps running while a dog works, while a routine is due, or when it cannot tell", async () => {
    const h = await home(OWNER);
    settingsChange(h);
    for (const activity of [{ busy: true, nextAt: null }, { busy: false, nextAt: NOW + 60_000 }, null]) {
      working(activity);
      await h.host.onActivityExpired();
    }
    expect(h.machine.signals).toBe(0);
    expect(h.machine.running).toBe(true);
  });

  it("does not count a start that found the home already running as a start with the new settings", async () => {
    const h = await home(OWNER);
    settingsChange(h);
    await h.host.wakeForRoutine();
    await h.settle();
    working({ busy: false, nextAt: null });
    await h.host.onActivityExpired();
    expect(h.machine.signals).toBe(1);
  });
});

describe("a home that is not always on", () => {
  it("still just goes to sleep when nobody uses it", async () => {
    const h = await home("");
    working({ busy: false, nextAt: null });
    await h.host.onActivityExpired();
    expect(h.machine.signals).toBe(1);
  });
});
