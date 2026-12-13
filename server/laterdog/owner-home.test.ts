import { describe, expect, it } from "vitest";
import { OWNER_KNOWN_MS, OWNER_RETRY_MS, createOwnerHome } from "./owner-home.ts";

const trial = { token: "ldt_owner", api: "https://usage.test/v1", included: true as const };

type Answer = Response | Error | (() => Promise<Response>);

function service(...answers: Answer[]) {
  const calls: { url: string; authorization: string | null }[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") });
    const next = answers.shift() ?? new Error("no answer left");
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next() : next;
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}

const usage = (owner: boolean) => Response.json({ owner, tier: owner ? "owner" : "home", today: "2026-12-13", days: [], limits: owner ? null : {} });

describe("whether this home is the owner's", () => {
  it("asks the usage service with the home's key and keeps the answer for 15 minutes", async () => {
    let now = 0;
    const s = service(usage(true), usage(true));
    const ownerHome = createOwnerHome({ fetch: s.fetch, now: () => now, trial: () => trial });
    await expect(ownerHome()).resolves.toBe(true);
    now = OWNER_KNOWN_MS - 1;
    await expect(ownerHome()).resolves.toBe(true);
    expect(s.calls).toEqual([{ url: "https://usage.test/v1/usage?days=1", authorization: "Bearer ldt_owner" }]);
    now = OWNER_KNOWN_MS;
    await expect(ownerHome()).resolves.toBe(true);
    expect(s.calls).toHaveLength(2);
  });

  it("is not the owner's without a free account key, and asks nothing", async () => {
    const s = service();
    await expect(createOwnerHome({ fetch: s.fetch, trial: () => null })()).resolves.toBe(false);
    expect(s.calls).toEqual([]);
  });

  it("is not the owner's when the usage service says so or does not know the key", async () => {
    for (const answer of [usage(false), new Response(null, { status: 401 }), new Response(null, { status: 404 })]) {
      await expect(createOwnerHome({ fetch: service(answer).fetch, trial: () => trial })()).resolves.toBe(false);
    }
  });

  it("keeps what it knew while the usage service fails, and asks again a minute after each failure", async () => {
    let now = 0;
    const s = service(usage(true), new Error("offline"), new Response("busy", { status: 503 }), Response.json({ unexpected: true }), usage(false));
    const ownerHome = createOwnerHome({ fetch: s.fetch, now: () => now, trial: () => trial });
    await expect(ownerHome()).resolves.toBe(true);
    for (const at of [OWNER_KNOWN_MS, OWNER_KNOWN_MS + OWNER_RETRY_MS, OWNER_KNOWN_MS + 2 * OWNER_RETRY_MS]) {
      now = at;
      await expect(ownerHome()).resolves.toBe(true);
      now = at + OWNER_RETRY_MS - 1;
      await expect(ownerHome()).resolves.toBe(true);
    }
    expect(s.calls).toHaveLength(4);
    now = OWNER_KNOWN_MS + 3 * OWNER_RETRY_MS;
    await expect(ownerHome()).resolves.toBe(false);
    expect(s.calls).toHaveLength(5);
  });

  it("is not the owner's when the first question fails, and asks again a minute later", async () => {
    let now = 0;
    const s = service(new Error("offline"), usage(true));
    const ownerHome = createOwnerHome({ fetch: s.fetch, now: () => now, trial: () => trial });
    await expect(ownerHome()).resolves.toBe(false);
    now = OWNER_RETRY_MS - 1;
    await expect(ownerHome()).resolves.toBe(false);
    now = OWNER_RETRY_MS;
    await expect(ownerHome()).resolves.toBe(true);
    expect(s.calls).toHaveLength(2);
  });

  it("asks again for a new key and never carries the old key's answer over", async () => {
    let key = trial;
    const s = service(usage(true), new Error("offline"));
    const ownerHome = createOwnerHome({ fetch: s.fetch, now: () => 0, trial: () => key });
    await expect(ownerHome()).resolves.toBe(true);
    key = { ...trial, token: "ldt_other" };
    await expect(ownerHome()).resolves.toBe(false);
    expect(s.calls.map((call) => call.authorization)).toEqual(["Bearer ldt_owner", "Bearer ldt_other"]);
  });

  it("shares one question between turns that start together", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const s = service(async () => { await held; return usage(true); });
    const ownerHome = createOwnerHome({ fetch: s.fetch, now: () => 0, trial: () => trial });
    const both = Promise.all([ownerHome(), ownerHome()]);
    release();
    await expect(both).resolves.toEqual([true, true]);
    expect(s.calls).toHaveLength(1);
  });
});
