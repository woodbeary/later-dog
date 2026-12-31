import { describe, expect, it } from "vitest";
import type { SecureFormCardData } from "../../shared/secure-form";
import { saveAtFirst, savesOverAccount } from "./sign-in-choices";

const card = (patch: Partial<SecureFormCardData> = {}): SecureFormCardData => ({ title: "Sign in", host: "example.com", status: "open", fields: [{ id: "password", label: "Password", type: "password" }], ...patch });

describe("saving a password for the account on the page", () => {
  it.each([
    { patch: {}, expected: true },
    { patch: { tried: {} }, expected: false },
    { patch: { account: "account@example.test", tried: {} }, expected: false },
    { patch: { account: "account@example.test", tried: { rejected: true as const } }, expected: false },
    { patch: { tried: { save: true as const, rejected: true as const } }, expected: true },
    { patch: { tried: { login: "saved-login", rejected: true as const } }, expected: true },
  ])("respects the earlier save choice: $patch", ({ patch, expected }) => {
    expect(saveAtFirst(card(patch))).toBe(expected);
  });

  it("updates a known account case-insensitively and prefers an entered username", () => {
    const logins = [{ id: "login-1", site: "example.com", username: "account@example.test", updatedAt: 1 }];
    expect(savesOverAccount(card({ account: " ACCOUNT@example.test " }), logins, {})).toBe(true);
    expect(savesOverAccount(card({ account: "other@example.test" }), logins, {})).toBe(false);
    expect(savesOverAccount(card(), logins, {})).toBe(false);
    const fields = [{ id: "email", label: "Email", type: "email" as const }, ...card().fields];
    expect(savesOverAccount(card({ account: "other@example.test", fields }), logins, { email: "account@example.test" })).toBe(true);
    expect(savesOverAccount(card({ account: "account@example.test", fields }), logins, { email: "other@example.test" })).toBe(false);
  });
});


describe("the person's account and save decision", () => {
  it("requires an explicit save choice for a page-supplied account", () => {
    expect(saveAtFirst(card({ account: "page@example.test" }))).toBe(false);
  });

  it.each([{}, { login: "saved-login" }, { rejected: true as const }])("keeps an explicit untick ahead of account/login/retry defaults: %s", (tried) => {
    expect(saveAtFirst(card({ account: "account@example.test", tried: { ...tried, save: false } }))).toBe(false);
  });
});
