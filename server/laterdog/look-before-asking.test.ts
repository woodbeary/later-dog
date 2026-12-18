import { describe, expect, it, vi } from "vitest";

import {
  asksForOneTimeCode,
  connectableApps,
  foundFirst,
  lookBeforeAsking,
  lookFirstText,
  serviceNames,
  type ConnectableApp,
} from "./look-before-asking.ts";

const APPS: ConnectableApp[] = [
  { slug: "square", label: "Square", connected: false },
  { slug: "foursquare", label: "Foursquare", connected: false },
  { slug: "squarespace", label: "Squarespace", connected: false },
  { slug: "gmail", label: "Gmail", connected: true },
  { slug: "googlecalendar", label: "Google Calendar", connected: false },
  { slug: "cloudflare", label: "Cloudflare", connected: false },
  { slug: "cloudflare_api_key", label: "Cloudflare Api Key", connected: false },
  { slug: "stripe", label: "Stripe", connected: false },
  { slug: "clerkfield", label: "Clerkfield", connected: false },
  { slug: "moonclerk", label: "Moonclerk", connected: false },
];

const VAULT = [
  "arena/EMAIL_ARENA_PUBLISH_KEY",
  "clerk/PASSWORD",
  "CLERK_SECRET_KEY",
  "cloudflare/CLOUDFLARE_API_TOKEN",
  "cloudflare/OCJR_DASHBOARD_PUBLISH_TOKEN",
  "foursquare/API_KEY",
];

describe("naming the service a key or sign-in is for", () => {
  it("reads it from the words before the kind of secret", () => {
    expect(serviceNames({ label: "Square password", name: "square/PASSWORD" })).toEqual(["square"]);
    expect(serviceNames({ label: "Clerk secret key (sk_...)", name: "CLERK_SECRET_KEY" })).toEqual(["clerk"]);
    expect(serviceNames({ label: "Cloudflare API token", name: "ah/CLOUDFLARE_API_TOKEN" })).toEqual(["cloudflare"]);
    expect(serviceNames({ label: "Google Calendar API key" })).toEqual(["googlecalendar", "google"]);
  });

  it("reads it from after the kind of secret when the label starts with that", () => {
    expect(serviceNames({ label: "API key for Stripe" })).toEqual(["stripe"]);
    expect(serviceNames({ label: "Password for Square" })).toEqual(["square"]);
  });

  it("reads it from a sign-in step and from the site's own name", () => {
    expect(serviceNames({ label: "Sign in to Square", site: "app.squareup.com" })).toEqual(["square", "squareup"]);
    expect(serviceNames({ label: "Sign up to Clerk for Reflow", site: "dashboard.clerk.com" })).toEqual(["clerk"]);
    expect(serviceNames({ label: "Log in", site: "www.example.co.uk" })).toEqual(["example"]);
  });

  it("names nothing from a dog's own folder or from a bare kind of secret", () => {
    expect(serviceNames({ label: "Password", name: "ah/PASSWORD" })).toEqual([]);
    expect(serviceNames({ label: "API key" })).toEqual([]);
  });
});

describe("what there is to try before the person is asked", () => {
  it("finds an app that can be connected, by its exact name only", () => {
    expect(foundFirst({ label: "Square password", name: "square/PASSWORD" }, [], APPS)).toEqual({ app: APPS[0], saved: [] });
    expect(foundFirst({ label: "Sign in to Square", site: "app.squareup.com" }, [], APPS)?.app?.slug).toBe("square");
    expect(foundFirst({ label: "Clerk secret key (sk_...)", name: "CLERK_SECRET_KEY" }, [], APPS)).toBeNull();
  });

  it("finds a connected app and an app named in two words", () => {
    expect(foundFirst({ label: "Gmail app password" }, [], APPS)?.app).toEqual(APPS[3]);
    expect(foundFirst({ label: "Google Calendar API key" }, [], APPS)?.app?.slug).toBe("googlecalendar");
  });

  it("finds what the vault already holds for that service, and the very item asked for", () => {
    expect(foundFirst({ label: "Cloudflare API token", name: "ah/CLOUDFLARE_API_TOKEN" }, VAULT, [])).toEqual({
      app: null,
      saved: ["cloudflare/CLOUDFLARE_API_TOKEN", "cloudflare/OCJR_DASHBOARD_PUBLISH_TOKEN"],
    });
    expect(foundFirst({ label: "Clerk secret key (sk_...)", name: "CLERK_SECRET_KEY" }, VAULT, APPS)?.saved).toEqual(["clerk/PASSWORD", "CLERK_SECRET_KEY"]);
    expect(foundFirst({ label: "Dashboard token", name: "cloudflare/OCJR_DASHBOARD_PUBLISH_TOKEN" }, VAULT, [])?.saved).toEqual(["cloudflare/OCJR_DASHBOARD_PUBLISH_TOKEN"]);
  });

  it("does not take a longer name for the service", () => {
    expect(foundFirst({ label: "Square password" }, VAULT, [])).toBeNull();
  });

  it("finds nothing for a service that is neither saved nor connectable", () => {
    expect(foundFirst({ label: "Linode API token", name: "LINODE_TOKEN" }, VAULT, APPS)).toBeNull();
  });

  it("never stands in the way of a one-time code", () => {
    expect(asksForOneTimeCode("Clerk sign-in code")).toBe(true);
    expect(asksForOneTimeCode("Twilio verification code")).toBe(true);
    expect(asksForOneTimeCode("One-time passcode")).toBe(true);
    expect(asksForOneTimeCode("Square password")).toBe(false);
    expect(foundFirst({ label: "Cloudflare verification code", name: "cloudflare/CODE" }, VAULT, APPS)).toBeNull();
  });
});

describe("what the dog is told to try first", () => {
  it("points at the connect card for an app that is not connected yet", () => {
    const text = lookFirstText({ app: APPS[0]!, saved: [] });
    expect(text).toContain("No card was shown");
    expect(text).toContain("Square is an app the person can connect");
    expect(text).toContain('COMPOSIO_MANAGE_CONNECTIONS with toolkits ["square"]');
    expect(text).toContain("ask again with tried");
  });

  it("points at the app's tools when it is already connected", () => {
    const text = lookFirstText({ app: APPS[3]!, saved: [] });
    expect(text).toContain("Gmail is already one of the person's connected apps");
    expect(text).toContain("COMPOSIO_SEARCH_TOOLS");
    expect(text).not.toContain("MANAGE_CONNECTIONS");
  });

  it("names what the vault holds, and keeps a long list short", () => {
    expect(lookFirstText({ app: null, saved: ["cloudflare/CLOUDFLARE_API_TOKEN"] })).toContain("The vault already holds cloudflare/CLOUDFLARE_API_TOKEN. Hand it to your command by name");
    const many = lookFirstText({ app: null, saved: ["a/1", "a/2", "a/3", "a/4", "a/5", "a/6", "a/7", "a/8"] });
    expect(many).toContain("a/6 and 2 more");
    expect(many).not.toContain("a/7");
    expect(many).toContain("Hand the one that fits");
  });
});

describe("the apps a dog can be pointed at", () => {
  const cards = [
    { slug: "square", label: "Square" },
    { slug: "gmail", label: "Gmail" },
    { slug: "cloudflare_docs_mcp", label: "Cloudflare Docs MCP", noAuth: true },
  ];

  it("are those that take a sign-in, marked connected from the home's own record", () => {
    expect(connectableApps(cards, { gmail: { connected: true }, square: { connected: false } })).toEqual([
      { slug: "square", label: "Square", connected: false },
      { slug: "gmail", label: "Gmail", connected: true },
    ]);
  });

  it("are only the apps a dog was given, when it was given some", () => {
    expect(connectableApps(cards, {}, { gmail: { tools: "*" } })).toEqual([{ slug: "gmail", label: "Gmail", connected: false }]);
  });
});

describe("looking before a card goes up", () => {
  it("answers with what to try and reports what it found", async () => {
    const found = vi.fn();
    const text = await lookBeforeAsking({
      asked: { label: "Square password", name: "square/PASSWORD" },
      saved: () => VAULT,
      apps: async () => APPS,
      found,
    });
    expect(text).toContain("Square is an app the person can connect");
    expect(found).toHaveBeenCalledWith({ app: APPS[0], saved: [] });
  });

  it("lets the card go up when there is nothing to try", async () => {
    const found = vi.fn();
    expect(await lookBeforeAsking({ asked: { label: "Linode API token" }, saved: () => VAULT, apps: async () => APPS, found })).toBeNull();
    expect(found).not.toHaveBeenCalled();
  });

  it("still looks in the vault when the list of apps cannot be read or takes too long", async () => {
    const asked = { label: "Cloudflare API token", name: "ah/CLOUDFLARE_API_TOKEN" };
    const failed = await lookBeforeAsking({ asked, saved: () => VAULT, apps: async () => { throw new Error("Connected apps: HTTP 502"); } });
    expect(failed).toContain("The vault already holds cloudflare/CLOUDFLARE_API_TOKEN");
    expect(failed).not.toContain("the person can connect");
    const slow = await lookBeforeAsking({ asked, saved: () => [], apps: () => new Promise(() => {}), patienceMs: 5 });
    expect(slow).toBeNull();
  });

  it("does not read the list of apps for a one-time code", async () => {
    const apps = vi.fn(async () => APPS);
    expect(await lookBeforeAsking({ asked: { label: "Square verification code" }, saved: () => VAULT, apps })).toBeNull();
    expect(apps).not.toHaveBeenCalled();
  });
});
