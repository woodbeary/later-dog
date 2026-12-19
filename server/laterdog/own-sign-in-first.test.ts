import { describe, expect, it } from "vitest";

import { askKind, createOwnSignInFirst, POINTED_FOR_MS } from "./own-sign-in-first.ts";

describe("what a vault ask is for", () => {
  it.each([
    ["New Revyl account email", "revyl/FRESH_LOGIN_EMAIL", "sign-in"],
    ["New Revyl account password", "revyl/FRESH_LOGIN_PASSWORD", "sign-in"],
    ["Square login", "square/LOGIN", "sign-in"],
    ["Revyl API key (new account)", "revyl/REVYL_API_KEY_FRESH", "key"],
    ["Stripe secret key", "STRIPE_SECRET_KEY", "key"],
    ["GitHub personal access token", "github/PAT", "key"],
  ] as const)("%s is a %s the dog can get on the service's own pages", (label, name, kind) => {
    expect(askKind({ label, name })).toBe(kind);
  });

  it.each([
    ["Database password", "prod/DATABASE_PASSWORD"],
    ["SSH key passphrase", "deploy/SSH_PASSPHRASE"],
    ["Stripe webhook signing secret", "stripe/WEBHOOK_SECRET"],
    ["Wifi password", "office/WIFI"],
    ["Revyl verification code", "revyl/CODE"],
    ["Mailing address", "ME_ADDRESS"],
  ])("%s has no sign-in page to send the dog to", (label, name) => {
    expect(askKind({ label, name })).toBeNull();
  });
});

describe("pointing a dog at the service's sign-in page before a vault card", () => {
  const key = { threadId: "thread-1", name: "revyl/REVYL_API_KEY_FRESH", label: "Revyl API key (new account)", ownBrowser: true };
  const password = { threadId: "thread-1", name: "revyl/FRESH_LOGIN_PASSWORD", label: "New Revyl account password", ownBrowser: true };

  it("tells a dog that asks for an account's password to use the secure sign-in form on the page", () => {
    const text = createOwnSignInFirst().first(password);
    expect(text).toMatch(/^No card was shown\./);
    expect(text).toContain("request_secure_form");
    expect(text).toContain("New Revyl account password");
  });

  it("tells a dog that asks for a key to sign in, make it and keep it under the asked name", () => {
    const text = createOwnSignInFirst().first(key);
    expect(text).toMatch(/^No card was shown, because you can make the Revyl API key \(new account\) yourself/);
    expect(text).toContain("vault_capture");
    expect(text).toContain("revyl/REVYL_API_KEY_FRESH");
  });

  it("shows the card when the dog asks for the same item again in that chat", () => {
    const signIn = createOwnSignInFirst();
    expect(signIn.first(key)).not.toBeNull();
    expect(signIn.first(key)).toBeNull();
    expect(signIn.first({ ...key, name: "Revyl/REVYL_API_KEY_FRESH" })).toBeNull();
  });

  it("points again for another item, another chat, and the same item an hour later", () => {
    let at = 1_000;
    const signIn = createOwnSignInFirst({ now: () => at });
    expect(signIn.first(key)).not.toBeNull();
    expect(signIn.first(password)).not.toBeNull();
    expect(signIn.first({ ...key, threadId: "thread-2" })).not.toBeNull();
    at += POINTED_FOR_MS;
    expect(signIn.first(key)).not.toBeNull();
  });

  it("leaves a dog without a browser of its own to the card", () => {
    expect(createOwnSignInFirst().first({ ...key, ownBrowser: false })).toBeNull();
  });

  it("reports each time it pointed, and never when the card shows", () => {
    const pointed: string[] = [];
    const signIn = createOwnSignInFirst({ pointed: (kind, input) => pointed.push(`${kind} ${input.name}`) });
    signIn.first(key);
    signIn.first(key);
    signIn.first({ ...key, name: "db/PASSWORD", label: "Database password" });
    expect(pointed).toEqual(["key revyl/REVYL_API_KEY_FRESH"]);
  });
});
