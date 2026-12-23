import { describe, expect, it } from "vitest";
import { liveStatusKey } from "../src/live-status.ts";

const OWNER = "7eaec07f-4e74-4682-81c2-d3bf10549606";
const env = { APNS_ACCOUNTS: OWNER, APNS_KEY: "test-push-key", APNS_KEY_ID: "TESTKEYID1", APNS_TEAM_ID: "TESTTEAM01" };

describe("the Apple push key a Cloud home gets for live status", () => {
  it("goes only to the accounts the Worker names", () => {
    expect(liveStatusKey(env, OWNER)).toEqual({ LATERDOG_APNS_KEY: "test-push-key", LATERDOG_APNS_KEY_ID: "TESTKEYID1", LATERDOG_APNS_TEAM_ID: "TESTTEAM01" });
    expect(liveStatusKey(env, "test-someone-else")).toEqual({});
    expect(liveStatusKey({ ...env, APNS_ACCOUNTS: "" }, OWNER)).toEqual({});
  });

  it("goes nowhere while any part of it is missing", () => {
    for (const part of ["APNS_KEY", "APNS_KEY_ID", "APNS_TEAM_ID"] as const) expect(liveStatusKey({ ...env, [part]: undefined }, OWNER)).toEqual({});
    expect(liveStatusKey({}, OWNER)).toEqual({});
  });
});
