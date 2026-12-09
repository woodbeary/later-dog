import { expect, it } from "vitest";
import { knownMemory, promptMemory } from "./memory-prompt-snapshot.ts";

const last = new Map([["MEMORY.md", "last turn's notes"]]);

it("answers with the last snapshot at once and lets the fresh read finish for the next turn", () => {
  let finished = false;
  const fresh = new Promise<ReadonlyMap<string, string> | null>((resolve) => setTimeout(() => { finished = true; resolve(new Map()); }, 50));
  expect(promptMemory(fresh, last)).toBe(last);
  expect(finished).toBe(false);
});

it("leaves the choice to the caller when nothing has been read before", () => {
  expect(promptMemory(Promise.resolve(new Map([["MEMORY.md", "fresh"]])), new Map())).toBeNull();
});

it("keeps a failed fresh read from surfacing as an unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const note = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", note);
  try {
    expect(promptMemory(Promise.reject(new Error("down")), last)).toBe(last);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", note);
  }
});

it("falls back to the saved copy of a dog's notes when nothing has been read since the home started", () => {
  const saved = new Map([["MEMORY.md", "notes kept in the home's database"]]);
  expect(promptMemory(new Promise(() => {}), knownMemory(new Map(), () => saved))).toBe(saved);
});

it("prefers notes read earlier in this run over the saved copy", () => {
  let asked = false;
  const known = knownMemory(new Map([["MEMORY.md", { text: "read this run" }]]), () => { asked = true; return new Map(); });
  expect([...known]).toEqual([["MEMORY.md", "read this run"]]);
  expect(asked).toBe(false);
});
