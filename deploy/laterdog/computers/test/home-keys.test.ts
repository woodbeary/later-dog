import { describe, expect, it } from "vitest";
import { knownHomeKeys } from "../src/home-keys";

describe("later.dog Cloud homes and the per-network limit", () => {
  it("remembers a key once it is known to belong to a home, and forgets keys that do not", () => {
    const keys = knownHomeKeys(2);
    expect(keys.known("a")).toBe(false);
    keys.note("a", true);
    expect(keys.known("a")).toBe(true);
    keys.note("t", false);
    expect(keys.known("t")).toBe(false);
    keys.note("b", true);
    keys.note("c", true);
    expect([keys.known("a"), keys.known("b"), keys.known("c")]).toEqual([false, true, true]);
    keys.note("b", false);
    expect(keys.known("b")).toBe(false);
  });
});
