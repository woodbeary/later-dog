import { beforeEach, describe, expect, it } from "vitest";
import { setLocale } from "@/lib/i18n";
import { egressLine, egressWhyKey, egressWhyWords, type EgressView } from "./egress";

const LIMITS = "Some traffic still leaves from later.dog Cloud.";
const air = { id: "mac-air", name: "Jo's MacBook Air", online: true, ready: true };
const view = (patch: Partial<EgressView>): EgressView => ({ on: true, via: "cloud", mac: air, limits: LIMITS, ...patch });

beforeEach(() => setLocale("en"));

describe("egressWhyKey", () => {
  it("names each reason traffic stays in later.dog Cloud while the switch is on", () => {
    expect(egressWhyKey("no-mac")).toBe("settings.egress.why.noMac");
    expect(egressWhyKey("mac-offline")).toBe("settings.egress.why.offline");
    expect(egressWhyKey("mac-needs-update")).toBe("settings.egress.why.update");
    expect(egressWhyKey("mac-never")).toBe("settings.egress.why.never");
  });

  it("has no words for off, a missing reason or one a newer home sends", () => {
    expect(egressWhyKey("off")).toBeNull();
    expect(egressWhyKey(undefined)).toBeNull();
    expect(egressWhyKey("mac-asleep")).toBeNull();
    expect(egressWhyKey("constructor")).toBeNull();
  });
});

describe("egressWhyWords", () => {
  it("says why in plain words, naming the Mac", () => {
    expect(egressWhyWords(view({ why: "mac-offline", mac: { ...air, online: false, ready: false } }))).toBe("Waiting for Jo's MacBook Air to come online.");
    expect(egressWhyWords(view({ why: "mac-needs-update", mac: { ...air, ready: false } }))).toBe("Update later.dog on Jo's MacBook Air first.");
    expect(egressWhyWords(view({ why: "mac-never", mac: { ...air, ready: false } }))).toBe("You set Jo's MacBook Air to Never under Your Macs.");
    expect(egressWhyWords(view({ why: "no-mac", mac: null }))).toBe("On your Mac, turn on “Let My Cloud use this Mac” first.");
  });

  it("says nothing when the switch is off or the Mac carries the traffic", () => {
    expect(egressWhyWords(view({ on: false, why: "off" }))).toBeNull();
    expect(egressWhyWords(view({ via: "mac" }))).toBeNull();
  });

  it("falls back to your Mac when the home sends no name", () => {
    expect(egressWhyWords(view({ why: "mac-offline", mac: { ...air, name: "", online: false, ready: false } }))).toBe("Waiting for your Mac to come online.");
  });
});

describe("egressLine", () => {
  it("says off traffic leaves from later.dog Cloud", () => {
    expect(egressLine(view({ on: false, why: "off" }))).toBe("Off. Dogs' web traffic leaves from later.dog Cloud.");
  });

  it("names the Mac traffic leaves through now", () => {
    expect(egressLine(view({ via: "mac" }))).toBe("On. Dogs' web traffic leaves through Jo's MacBook Air now.");
  });

  it("says where traffic leaves from now and why when it stays in later.dog Cloud", () => {
    expect(egressLine(view({ why: "mac-offline", mac: { ...air, online: false, ready: false } })))
      .toBe("On, but dogs' web traffic leaves from later.dog Cloud for now. Waiting for Jo's MacBook Air to come online.");
    expect(egressLine(view({ why: "no-mac", mac: null })))
      .toBe("On, but dogs' web traffic leaves from later.dog Cloud for now. On your Mac, turn on “Let My Cloud use this Mac” first.");
  });

  it("still says where traffic leaves from when the reason is unknown", () => {
    expect(egressLine(view({ why: undefined }))).toBe("On, but dogs' web traffic leaves from later.dog Cloud for now.");
  });
});
