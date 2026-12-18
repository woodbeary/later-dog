import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EGRESS_ACTION, SharedComputers, sharedActionsHeader } from "../shared-computers.ts";
import { EGRESS_LIMITS, egressAnnouncer, egressSetting, egressView, MAC_EGRESS_FILE, saveEgressSetting, type EgressFacts, type EgressView } from "./mac-egress-settings.ts";

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "laterdog-mac-egress-")); dirs.push(dir); return dir; };

const airMac = { id: "11111111-1111-4111-8111-111111111111", name: "Jo's MacBook Air", online: true, lastSeenAt: 2_000 };
const studio = { id: "22222222-2222-4222-8222-222222222222", name: "Studio", online: false, lastSeenAt: 3_000 };
const facts = (overrides: Partial<EgressFacts> = {}): EgressFacts => ({
  setting: { on: true },
  macs: [airMac],
  tunnel: { id: airMac.id, name: airMac.name },
  mode: () => "ask",
  advertises: () => true,
  ...overrides,
});

describe("the Mac internet setting", () => {
  it("is off until the owner turns it on, and is read fresh each time", () => {
    const dir = scratch();
    expect(egressSetting(dir)).toEqual({ on: false });
    expect(saveEgressSetting(true, dir)).toBe(true);
    expect(egressSetting(dir)).toEqual({ on: true });
    expect(JSON.parse(readFileSync(join(dir, MAC_EGRESS_FILE), "utf8"))).toEqual({ version: 1, on: true });
    expect(statSync(join(dir, MAC_EGRESS_FILE)).mode & 0o777).toBe(0o600);
    expect(saveEgressSetting(true, dir)).toBe(false);
    writeFileSync(join(dir, MAC_EGRESS_FILE), JSON.stringify({ version: 1, on: false }));
    expect(egressSetting(dir)).toEqual({ on: false });
  });

  it("reads anything it does not recognise as off", () => {
    const dir = scratch();
    for (const text of ["{", JSON.stringify({ version: 2, on: true }), JSON.stringify({ version: 1, on: "yes" }), JSON.stringify({ version: 1, on: true, extra: 1 })]) {
      writeFileSync(join(dir, MAC_EGRESS_FILE), text);
      expect(egressSetting(dir)).toEqual({ on: false });
    }
  });
});

describe("where dogs' web traffic leaves from", () => {
  it("leaves through the Mac only when the setting is on and that Mac's tunnel is up", () => {
    expect(egressView(facts())).toEqual({ on: true, via: "mac", mac: { id: airMac.id, name: airMac.name, online: true, ready: true }, limits: EGRESS_LIMITS });
  });

  it("says why it stays in later.dog Cloud otherwise", () => {
    const why = (overrides: Partial<EgressFacts>) => {
      const view = egressView(facts(overrides));
      expect(view.via).toBe("cloud");
      return view.why;
    };
    expect(why({ setting: { on: false } })).toBe("off");
    expect(why({ macs: [], tunnel: null })).toBe("no-mac");
    expect(why({ mode: () => "never" })).toBe("mac-never");
    expect(why({ tunnel: null, advertises: () => false })).toBe("mac-needs-update");
    expect(why({ tunnel: null })).toBe("mac-offline");
    expect(why({ tunnel: null, macs: [{ ...airMac, online: false }] })).toBe("mac-offline");
  });

  it("puts the owner's 'never' ahead of a working tunnel, and names the off setting first", () => {
    expect(egressView(facts({ mode: () => "never" })).why).toBe("mac-never");
    expect(egressView(facts({ setting: { on: false }, mode: () => "never" })).why).toBe("off");
    expect(egressView(facts({ setting: { on: false } })).mac).toEqual({ id: airMac.id, name: airMac.name, online: true, ready: true });
  });

  it("names the Mac carrying the tunnel, else an online Mac, else the most recently seen Mac", () => {
    expect(egressView(facts({ macs: [studio, airMac], tunnel: null })).mac?.name).toBe(airMac.name);
    expect(egressView(facts({ macs: [studio, { ...airMac, online: false }], tunnel: null })).mac?.name).toBe("Studio");
    expect(egressView(facts({ macs: [studio], tunnel: { id: airMac.id, name: "Carrying Mac" } })).mac)
      .toEqual({ id: airMac.id, name: "Carrying Mac", online: true, ready: true });
  });

  it("names the same online Mac however recently each was seen, preferring one that can carry traffic", () => {
    const studioOnline = { ...studio, online: true };
    const orders = [[airMac, studioOnline], [studioOnline, airMac], [{ ...airMac, lastSeenAt: 9_000 }, studioOnline], [airMac, { ...studioOnline, lastSeenAt: 9_000 }]];
    for (const macs of orders) {
      expect(egressView(facts({ macs, tunnel: null, advertises: (id) => id === studio.id })))
        .toMatchObject({ via: "cloud", why: "mac-offline", mac: { id: studio.id, online: true } });
      expect(egressView(facts({ macs, tunnel: null, advertises: () => false })))
        .toMatchObject({ via: "cloud", why: "mac-needs-update", mac: { id: airMac.id, online: true } });
    }
  });

  it("always states what never leaves through the Mac", () => {
    for (const view of [egressView(facts()), egressView(facts({ setting: { on: false } }))]) {
      expect(view.limits).toBe(EGRESS_LIMITS);
    }
    for (const limit of [
      "someone other than the owner", "package registries", "web search", "proxy settings", "git over SSH", "later.dog Cloud itself", "warm engine pool", "a dog's browser once half a minute has passed since the owner's last turn", "left running", "at once after anyone else's",
      "opened before the setting changed", "until one of the owner's turns runs on that computer again, and then through the Mac",
    ]) expect(EGRESS_LIMITS).toContain(limit);
    expect(EGRESS_LIMITS).not.toMatch(/—/);
    expect(EGRESS_LIMITS).not.toContain("personal box");
  });
});

describe("telling the owner's apps where dogs' web traffic leaves from", () => {
  const lender = { session: "mac-session", person: "cloud-home" };
  const homeGrant = { id: airMac.id, name: airMac.name, environmentId: "33333333-3333-4333-8333-333333333333", folders: [], terminal: false, computer: false, home: true };
  const watch = (broker: SharedComputers, setting: { on: boolean } = { on: true }) => {
    const view = () => egressView({
      setting, macs: broker.known("cloud-home"), tunnel: null, mode: () => "ask",
      advertises: (id) => broker.advertises("cloud-home", id, EGRESS_ACTION),
    });
    const frames: EgressView[] = [];
    const announce = egressAnnouncer(view, (next) => frames.push(next));
    broker.onPresence(announce);
    return { frames, view, announce };
  };

  it("sends one frame when a Mac too old to carry traffic goes offline, though no tunnel changed", async () => {
    vi.useFakeTimers();
    const broker = new SharedComputers(() => true, { file: join(scratch(), "known-macs.json") });
    broker.register(homeGrant, lender, "a".repeat(64), sharedActionsHeader("run_command"));
    const { frames, view } = watch(broker);
    expect(view()).toMatchObject({ via: "cloud", why: "mac-needs-update", mac: { online: true } });
    await vi.advanceTimersByTimeAsync(39_999);
    expect(frames).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(frames).toEqual([{ on: true, via: "cloud", mac: { id: airMac.id, name: airMac.name, online: false, ready: false }, why: "mac-offline", limits: EGRESS_LIMITS }]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(frames).toHaveLength(1);
    broker.close();
  });

  it("sends nothing for an event that leaves the view as it was", () => {
    vi.useFakeTimers();
    const broker = new SharedComputers(() => true, { file: join(scratch(), "known-macs.json") });
    broker.register(homeGrant, lender, "a".repeat(64), sharedActionsHeader("run_command"));
    const { frames, announce } = watch(broker);
    broker.register(homeGrant, lender, "a".repeat(64), sharedActionsHeader("run_command"));
    announce();
    announce();
    expect(frames).toEqual([]);
    broker.register(homeGrant, lender, "a".repeat(64), sharedActionsHeader(`run_command,${EGRESS_ACTION}`));
    expect(frames.map((frame) => frame.why)).toEqual(["mac-offline"]);
    broker.register(homeGrant, lender, "a".repeat(64), sharedActionsHeader(`run_command,${EGRESS_ACTION}`));
    expect(frames).toHaveLength(1);
    broker.close();
  });

  it.each([
    { carrying: "neither", actions: ["run_command", "run_command"], named: airMac.id, why: "mac-needs-update" },
    { carrying: "the Studio", actions: ["run_command", `run_command,${EGRESS_ACTION}`], named: studio.id, why: "mac-offline" },
  ])("keeps naming the same Mac and sends nothing while two online Macs poll in turn, $carrying advertising egress", async ({ actions, named, why }) => {
    vi.useFakeTimers();
    const broker = new SharedComputers(() => true, { file: join(scratch(), "known-macs.json") });
    const macs = [
      { grant: homeGrant, session: "air-session", secret: "a".repeat(64) },
      { grant: { ...homeGrant, id: studio.id, name: studio.name }, session: "studio-session", secret: "b".repeat(64) },
    ];
    for (const [index, mac] of macs.entries()) {
      await vi.advanceTimersByTimeAsync(1_000);
      broker.register(mac.grant, { ...lender, session: mac.session }, mac.secret, sharedActionsHeader(actions[index]));
    }
    const { frames, view } = watch(broker);
    const first = view();
    expect(first).toMatchObject({ via: "cloud", why, mac: { id: named, online: true } });
    for (const mac of [macs[0], macs[1], macs[0], macs[1]]) {
      await vi.advanceTimersByTimeAsync(5_000);
      await broker.poll(mac.grant.id, mac.session, mac.secret, AbortSignal.abort());
      expect(view()).toEqual(first);
    }
    expect(frames).toEqual([]);
    broker.close();
  });

  it("sends the new view when the setting changes, and only once", () => {
    const broker = new SharedComputers(() => true);
    const setting = { on: false };
    const { frames, announce } = watch(broker, setting);
    announce();
    expect(frames).toEqual([]);
    setting.on = true;
    announce();
    announce();
    expect(frames).toEqual([{ on: true, via: "cloud", mac: null, why: "no-mac", limits: EGRESS_LIMITS }]);
    broker.close();
  });
});
