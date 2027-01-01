import { describe, expect, it } from "vitest";

import { RepeatDetector, callKey, isRepeatedCallLine, repeatedCallLine } from "./repeat-detector.ts";

describe("repeatedCallLine", () => {
  it("names the repeated call, shortens long arguments and is recognized later", () => {
    expect(repeatedCallLine(5, "Read:/tmp/a.py")).toBe("Same call repeated 5× — Read: /tmp/a.py — it may be stuck");
    const long = repeatedCallLine(10, `Bash:${"x".repeat(100)}`);
    expect(long).toBe(`Same call repeated 10× — Bash: ${"x".repeat(80)}… — it may be stuck`);
    expect(isRepeatedCallLine(long)).toBe(true);
    expect(isRepeatedCallLine("Same call repeated 20× — Read: /tmp/v3/comp/comp3.js — it may be stuck")).toBe(true);
    expect(isRepeatedCallLine("error: the engine stopped")).toBe(false);
    expect(isRepeatedCallLine(undefined)).toBe(false);
  });
  it("preserves the filename tail when shortening repeated long paths", () => {
    const prefix = `/dev/shm/laterdog-acp-c1e509c7-d003-47df-b628-fdee3bc329b6/${"nested/".repeat(8)}`;
    const line = repeatedCallLine(5, `Read:${prefix}publish_cloud_job.json`);
    expect(line).toContain("publish_cloud_job.json");
    expect(isRepeatedCallLine(line)).toBe(true);
  });
});

describe("callKey", () => {
  it("keys on tool plus arguments, normalizing whitespace, and ignores a bare tool name", () => {
    expect(callKey("Bash", "git   status\n")).toBe("Bash:git status");
    expect(callKey("Bash", "  git status ")).toBe("Bash:git status");
    expect(callKey("Bash", undefined)).toBeNull();
    expect(callKey("Bash", "")).toBeNull();
    expect(callKey("Bash", "Bash")).toBeNull();
    expect(callKey("Read", "Read src/index.ts")).toBe("Read:Read src/index.ts");
  });

  it("keeps distinct long paths with a shared 80-char prefix separate", () => {
    const prefix = "/dev/shm/laterdog-acp-c1e509c7-d003-47df-b628-fdee3bc329b6/providers/antigravity/mcp/laterdog";
    const detector = new RepeatDetector({ thresholds: [5] });
    for (const file of ["a.json", "b.json", "c.json", "d.json", "e.json"]) {
      const key = callKey("Read", `${prefix}/${file}`);
      expect(key).not.toBeNull();
      expect(detector.record("t1", key!).threshold).toBeUndefined();
    }
  });
});

describe("RepeatDetector", () => {
  it("fires once at each threshold for the same call in one thread", () => {
    const d = new RepeatDetector({ thresholds: [5, 10, 20] });
    const hits: number[] = [];
    for (let i = 0; i < 25; i++) {
      const r = d.record("t1", "Bash:git status");
      if (r.threshold) hits.push(r.threshold);
    }
    expect(hits).toEqual([5, 10, 20]);
    expect(d.record("t1", "Bash:git status").count).toBe(26);
  });

  it("keeps threads and calls apart", () => {
    const d = new RepeatDetector({ thresholds: [3] });
    for (let i = 0; i < 2; i++) d.record("t1", "Bash:a");
    for (let i = 0; i < 2; i++) d.record("t2", "Bash:a");
    expect(d.record("t1", "Bash:b").threshold).toBeUndefined();
    expect(d.record("t1", "Bash:a").threshold).toBe(3);
    expect(d.record("t2", "Bash:a").threshold).toBe(3);
  });

  it("forgets a thread on settle", () => {
    const d = new RepeatDetector({ thresholds: [3] });
    for (let i = 0; i < 2; i++) d.record("t1", "Bash:a");
    d.settle("t1");
    expect(d.record("t1", "Bash:a").count).toBe(1);
  });

  it("bounds distinct calls per thread and evicts the least recently seen", () => {
    const d = new RepeatDetector({ thresholds: [2], maxKeysPerThread: 2 });
    d.record("t1", "Bash:a");
    d.record("t1", "Bash:b");
    expect(d.record("t1", "Bash:a").threshold).toBe(2);
    d.record("t1", "Bash:c");
    expect(d.record("t1", "Bash:a").count).toBe(3);
    expect(d.record("t1", "Bash:b").count).toBe(1);
  });

  it("rejects an invalid memory bound", () => {
    expect(() => new RepeatDetector({ thresholds: [2], maxKeysPerThread: 0 })).toThrow(/positive integer/);
  });
});
