import { describe, expect, it } from "vitest";
import type { ConfigStatus, InstanceInfo } from "@/state/store";
import { anotherAccountCovers } from "./covering-account";

const account = (instanceId: string, authenticated = true, driverKind = "claudeAgent") =>
  ({ instanceId, driverKind, snapshot: { state: "available", authenticated } }) as unknown as InstanceInfo;
const battery = (over: Partial<NonNullable<ConfigStatus["accountBattery"]>> = {}) => ({ enabled: true, order: { claudeAgent: ["out", "other"] }, ...over });

describe("a send while the saved account is signed out", () => {
  const out = account("out", false);

  it("goes ahead when the server has another signed-in account to run it on", () => {
    expect(anotherAccountCovers(out, "t", battery(), [out, account("other")])).toBe(true);
    const routed = battery({ enabled: false, order: {}, routed: { t: { from: "out", on: "cross" } } as never });
    expect(anotherAccountCovers(out, "t", routed, [out, account("cross", true, "codex")])).toBe(true);
  });

  it("still asks to sign in when nothing can cover", () => {
    expect(anotherAccountCovers(out, "t", battery(), [out, account("other", false)])).toBe(false);
    expect(anotherAccountCovers(out, "t", battery({ enabled: false }), [out, account("other")])).toBe(false);
    expect(anotherAccountCovers(out, "t", battery({ order: { claudeAgent: ["out"] } }), [out, account("other")])).toBe(false);
    expect(anotherAccountCovers(out, "t", undefined, [out, account("other")])).toBe(false);
    expect(anotherAccountCovers(out, "t", battery({ order: { claudeAgent: ["other"] } }), [out, account("other")])).toBe(false);
    expect(anotherAccountCovers(out, "t", battery({ resting: { other: { until: "2999-01-01T00:00:00Z" } } }), [out, account("other")])).toBe(false);
  });

  it("counts an account again once its limit has reset", () => {
    const reset = battery({ resting: { other: { until: "2000-01-01T00:00:00Z" } } });
    expect(anotherAccountCovers(out, "t", reset, [out, account("other")])).toBe(true);
  });
});
