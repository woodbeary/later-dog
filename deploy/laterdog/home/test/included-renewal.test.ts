import { describe, expect, it } from "vitest";
import { INCLUDED_RENEW_MS, grantRequest, granted, includedKeyDue } from "../src/included.ts";

const CREATED = 1_800_000_000_000;

describe("a home's free-AI key", () => {
  it("is asked for when the home has none yet", () => {
    expect(includedKeyDue({ createdAt: CREATED }, CREATED, false)).toBe(true);
  });

  it("is kept until 80 days, then renewed before the 90-day grant runs out", () => {
    const granted = { createdAt: CREATED, includedKey: "ldt_x", includedAt: CREATED, includedHome: true as const };
    expect(includedKeyDue(granted, CREATED + INCLUDED_RENEW_MS - 1, false)).toBe(false);
    expect(includedKeyDue(granted, CREATED + INCLUDED_RENEW_MS, false)).toBe(true);
    expect(INCLUDED_RENEW_MS).toBeLessThan(90 * 24 * 60 * 60_000);
  });

  it("dates older homes' keys from when the home was made", () => {
    expect(includedKeyDue({ createdAt: CREATED, includedKey: "ldt_x", includedHome: true }, CREATED + INCLUDED_RENEW_MS, false)).toBe(true);
    expect(includedKeyDue({ createdAt: CREATED, includedKey: "ldt_x", includedHome: true }, CREATED + 1, false)).toBe(false);
  });

  it("is asked for once more when it was granted before the computers service knew it was a home's", () => {
    expect(includedKeyDue({ createdAt: CREATED, includedKey: "ldt_x", includedAt: CREATED }, CREATED + 1, false)).toBe(true);
  });

  it("counts as a home's only when the computers service says so", async () => {
    expect(await granted(Response.json({ trial: { state: "active" }, home: true }))).toEqual({ home: true, owner: false });
    expect(await granted(Response.json({ trial: { state: "active" } }))).toEqual({ home: false, owner: false });
    expect(await granted(new Response("not json"))).toEqual({ home: false, owner: false });
  });

  it("counts as the owner's only when the computers service says so", async () => {
    expect(await granted(Response.json({ trial: { state: "active" }, home: true, owner: true }))).toEqual({ home: true, owner: true });
    expect(await granted(Response.json({ trial: { state: "active" }, home: true, owner: "yes" }))).toEqual({ home: true, owner: false });
  });

  it("is asked for again when the owner list now says otherwise than the grant", () => {
    const plain = { createdAt: CREATED, includedKey: "ldt_x", includedAt: CREATED, includedHome: true as const };
    const owners = { ...plain, includedOwner: true as const };
    expect(includedKeyDue(plain, CREATED + 1, true)).toBe(true);
    expect(includedKeyDue(owners, CREATED + 1, true)).toBe(false);
    expect(includedKeyDue(owners, CREATED + 1, false)).toBe(true);
    expect(includedKeyDue(owners, CREATED + INCLUDED_RENEW_MS, true)).toBe(true);
  });

  it("asks with the owner flag only for the owner", () => {
    expect(grantRequest("c".repeat(64), true)).toEqual({ claim: "c".repeat(64), owner: true });
    expect(grantRequest("c".repeat(64), false)).toEqual({ claim: "c".repeat(64) });
  });
});
