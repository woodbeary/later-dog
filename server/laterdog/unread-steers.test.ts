import { describe, expect, it } from "vitest";
import { UnreadSteers } from "./unread-steers.ts";

describe("UnreadSteers", () => {
  it("names and counts messages a turn accepted mid-turn and ended without reading", () => {
    const lines: string[] = [];
    const steers = new UnreadSteers((line) => lines.push(line));
    steers.accepted("chat-a", ["m1"]);
    const read = steers.accepted("chat-a", ["m2"]);
    read();
    expect(steers.turnEnded("chat-b", "ok")).toEqual([]);
    expect(steers.turnEnded("chat-a", "ok")).toEqual(["m1"]);
    expect(steers.count).toBe(1);
    expect(lines).toEqual([expect.stringContaining("chat-a: 1 message(s) accepted mid-turn were never read")]);
    expect(steers.turnEnded("chat-a", "ok")).toEqual([]);
  });

  it("stays quiet when every accepted message was read", () => {
    const lines: string[] = [];
    const steers = new UnreadSteers((line) => lines.push(line));
    steers.accepted("chat", ["m1", "m2"])();
    expect(steers.turnEnded("chat", "ok")).toEqual([]);
    expect(steers.count).toBe(0);
    expect(lines).toEqual([]);
  });
});
