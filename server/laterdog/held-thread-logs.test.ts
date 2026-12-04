import { describe, expect, it } from "vitest";
import { HeldThreadLogs } from "./held-thread-logs.ts";

function harness(limit?: number) {
  const written: Array<[string, string]> = [];
  const held = new HeldThreadLogs((file, text) => { written.push([file, text]); }, limit);
  return { held, written };
}

describe("thread log lines held while the chat's saved logs come back", () => {
  it("passes lines through when nothing is held", () => {
    const { held } = harness();
    expect(held.keep("t1", "events/t1.ndjson", "a\n")).toBe(false);
  });

  it("keeps lines in order across files and writes them on release", () => {
    const { held, written } = harness();
    held.hold("t1");
    expect(held.keep("t1", "events/t1.ndjson", "a\n")).toBe(true);
    expect(held.keep("t1", "native/t1.ndjson", "b\n")).toBe(true);
    expect(held.keep("t2", "events/t2.ndjson", "other\n")).toBe(false);
    expect(written).toEqual([]);
    expect(held.release("t1")).toBe(4);
    expect(written).toEqual([["events/t1.ndjson", "a\n"], ["native/t1.ndjson", "b\n"]]);
    expect(held.holding("t1")).toBe(false);
  });

  it("waits for every hold on the chat before writing", () => {
    const { held, written } = harness();
    held.hold("t1");
    held.hold("t1");
    held.keep("t1", "events/t1.ndjson", "a\n");
    held.release("t1");
    expect(written).toEqual([]);
    held.release("t1");
    expect(written).toHaveLength(1);
  });

  it("writes what it holds ahead of a line that would pass the limit", () => {
    const { held, written } = harness(4);
    held.hold("t1");
    expect(held.keep("t1", "f", "abc")).toBe(true);
    expect(held.keep("t1", "f", "de")).toBe(false);
    expect(written).toEqual([["f", "abc"]]);
  });
});
