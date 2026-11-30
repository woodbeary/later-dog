import { describe, expect, it } from "vitest";
import { UnreadSteers } from "./unread-steers.ts";

describe("UnreadSteers", () => {
  it("names and counts messages a turn accepted mid-turn and ended without reading", () => {
    const lines: string[] = [];
    const steers = new UnreadSteers((line) => lines.push(line));
    steers.accepted("chat-a", ["m1"]);
    const read = steers.accepted("chat-a", ["m2"]);
    read();
    expect(steers.turnEnded("chat-b", "ok", () => 0)).toEqual([]);
    const rescued: string[][] = [];
    expect(steers.turnEnded("chat-a", "error", (ids) => { rescued.push(ids); return ids.length; })).toEqual(["m1"]);
    expect(rescued).toEqual([["m1"]]);
    expect(steers.count).toBe(1);
    expect(lines).toEqual([expect.stringContaining("chat-a: 1 message(s) accepted mid-turn were never read by the engine before its turn ended (error); 1 queued as the next turn")]);
    expect(steers.turnEnded("chat-a", "ok", () => { throw new Error("rescued twice"); })).toEqual([]);
  });

  it("stays quiet when every accepted message was read", () => {
    const lines: string[] = [];
    const steers = new UnreadSteers((line) => lines.push(line));
    steers.accepted("chat", ["m1", "m2"])();
    expect(steers.turnEnded("chat", "ok", () => { throw new Error("nothing to rescue"); })).toEqual([]);
    expect(steers.count).toBe(0);
    expect(lines).toEqual([]);
  });

  it("withdraws what the person stopped, so their stop is not undone", () => {
    const lines: string[] = [];
    const steers = new UnreadSteers((line) => lines.push(line));
    steers.accepted("chat", ["m1"]);
    steers.withdraw("chat");
    expect(steers.turnEnded("chat", "interrupted", () => { throw new Error("a stopped message came back"); })).toEqual([]);
    expect(lines).toEqual([expect.stringContaining("withdrawn by the person's stop")]);
  });
});
