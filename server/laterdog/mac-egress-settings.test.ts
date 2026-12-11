import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EGRESS_LIMITS, egressSetting, egressView, MAC_EGRESS_FILE, saveEgressSetting, type EgressFacts } from "./mac-egress-settings.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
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

  it("names the Mac carrying the tunnel, else the most recently seen online Mac", () => {
    expect(egressView(facts({ macs: [studio, airMac], tunnel: null })).mac?.name).toBe(airMac.name);
    expect(egressView(facts({ macs: [studio, { ...airMac, online: false }], tunnel: null })).mac?.name).toBe("Studio");
    expect(egressView(facts({ macs: [studio], tunnel: { id: airMac.id, name: "Carrying Mac" } })).mac)
      .toEqual({ id: airMac.id, name: "Carrying Mac", online: true, ready: true });
  });

  it("always states what never leaves through the Mac", () => {
    for (const view of [egressView(facts()), egressView(facts({ setting: { on: false } }))]) {
      expect(view.limits).toBe(EGRESS_LIMITS);
    }
    for (const limit of [
      "someone other than the owner", "package registries", "web search", "proxy settings", "git over SSH", "later.dog Cloud itself", "warm engine pool", "personal box", "left running",
      "opened before the setting changed", "until one of the owner's turns runs on that computer again, and then through the Mac",
    ]) expect(EGRESS_LIMITS).toContain(limit);
    expect(EGRESS_LIMITS).not.toMatch(/—/);
  });
});
