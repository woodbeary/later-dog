import { describe, expect, it } from "vitest";
import { needsSigningIn, restWhy, SIGN_IN_REST_KIND } from "./account-rest-why.ts";

describe("restWhy", () => {
  it("reads the cause a home stores", () => {
    expect(restWhy({ kind: "session", why: "usage" })).toBe("usage");
    expect(restWhy({ kind: SIGN_IN_REST_KIND, why: "signInFailed" })).toBe("signInFailed");
    expect(restWhy({ kind: SIGN_IN_REST_KIND, why: "signedOut" })).toBe("signedOut");
  });

  it("works the cause out from the kind when a home predates it", () => {
    expect(restWhy({ kind: SIGN_IN_REST_KIND })).toBe("signInFailed");
    expect(restWhy({ kind: "weekly" })).toBe("usage");
    expect(restWhy({})).toBe("usage");
  });

  it("falls back to the kind for a cause it does not know", () => {
    expect(restWhy({ kind: SIGN_IN_REST_KIND, why: "later" })).toBe("signInFailed");
    expect(restWhy({ kind: "session", why: 3 })).toBe("usage");
  });

  it("says a sign-in is needed for both sign-in causes only", () => {
    expect(needsSigningIn({ kind: SIGN_IN_REST_KIND, why: "signedOut" })).toBe(true);
    expect(needsSigningIn({ kind: SIGN_IN_REST_KIND })).toBe(true);
    expect(needsSigningIn({ kind: "session" })).toBe(false);
  });
});
