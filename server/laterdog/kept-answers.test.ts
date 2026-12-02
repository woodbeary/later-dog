import { describe, expect, it } from "vitest";

import { keptAnswers, withinOr } from "./kept-answers.ts";

const after = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
const never = <T>() => new Promise<T>(() => {});

describe("a read a reply will not wait long for", () => {
  it("gives the fresh answer when the folder answers in time", async () => {
    const answers = keptAnswers<string | null>({ waitMs: 200 });
    expect(await answers("/dog/.mcp.json", () => after(10, "first"), null)).toBe("first");
    expect(await answers("/dog/.mcp.json", () => after(10, "second"), null)).toBe("second");
  });

  it("gives the last answer it had, within the wait, when the folder stops answering", async () => {
    const answers = keptAnswers<string | null>({ waitMs: 60 });
    expect(await answers("/dog/.mcp.json", async () => "known", null)).toBe("known");
    const began = performance.now();
    expect(await answers("/dog/.mcp.json", never, null)).toBe("known");
    expect(performance.now() - began).toBeLessThan(500);
  });

  it("gives the last answer when the read fails, and the given answer for a file it never read", async () => {
    const answers = keptAnswers<string | null>({ waitMs: 60 });
    const down = () => Promise.reject(Object.assign(new Error("down"), { code: "EMOUNTDOWN" }));
    expect(await answers("/new-dog/.mcp.json", down, null)).toBeNull();
    expect(await answers("/dog/.mcp.json", async () => "known", null)).toBe("known");
    expect(await answers("/dog/.mcp.json", down, null)).toBe("known");
    expect(await answers("/dog/.mcp.json", () => { throw new Error("thrown before it started"); }, null)).toBe("known");
  });

  it("keeps a file that was read as missing, and takes a late answer for the next reply", async () => {
    const answers = keptAnswers<string | null>({ waitMs: 40 });
    expect(await answers("/dog/settings.json", async () => "old", "unknown")).toBe("old");
    expect(await answers("/dog/settings.json", async () => null, "unknown")).toBeNull();
    expect(await answers("/dog/settings.json", () => after(120, "late"), "unknown")).toBeNull();
    await after(150, null);
    expect(await answers("/dog/settings.json", never, "unknown")).toBe("late");
  });

  it("starts one read of a file however many replies ask while it has not answered, and reads again after two minutes of silence", async () => {
    let clock = 0;
    const answers = keptAnswers<string | null>({ waitMs: 30, now: () => clock });
    let reads = 0;
    const stuck = () => { reads += 1; return never<string>(); };
    await Promise.all([answers("/dog/.mcp.json", stuck, null), answers("/dog/.mcp.json", stuck, null), answers("/dog/.mcp.json", stuck, null)]);
    clock += 119_000;
    await answers("/dog/.mcp.json", stuck, null);
    expect(reads).toBe(1);
    clock += 1_000;
    expect(await answers("/dog/.mcp.json", async () => { reads += 1; return "back"; }, null)).toBe("back");
    expect(reads).toBe(2);
  });

  it("does not let a read that answers after a newer one put the older text back", async () => {
    let clock = 0;
    const answers = keptAnswers<string | null>({ waitMs: 30, rereadMs: 1_000, now: () => clock });
    let finishOld!: (text: string) => void;
    expect(await answers("/dog/.mcp.json", () => new Promise<string>((resolve) => { finishOld = resolve; }), null)).toBeNull();
    clock += 1_000;
    expect(await answers("/dog/.mcp.json", async () => "newer", null)).toBe("newer");
    finishOld("older");
    await after(10, null);
    expect(await answers("/dog/.mcp.json", never, null)).toBe("newer");
  });

  it("forgets the files it has gone longest without reading once it holds too many", async () => {
    const answers = keptAnswers<string>({ waitMs: 30, kept: 2 });
    await answers("a", async () => "a1", "none");
    await answers("b", async () => "b1", "none");
    await answers("a", async () => "a2", "none");
    await answers("c", async () => "c1", "none");
    expect(await answers("a", never, "none")).toBe("a2");
    expect(await answers("b", never, "none")).toBe("none");
  });

  it("answers with the fallback when work is late or fails", async () => {
    expect(await withinOr(after(5, "in time"), 100, () => "late")).toBe("in time");
    expect(await withinOr(never<string>(), 30, () => "late")).toBe("late");
    expect(await withinOr(Promise.reject<string>(new Error("failed")), 30, () => "late")).toBe("late");
  });
});
