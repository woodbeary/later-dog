import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { engineRoomLine } from "../admission.ts";
import type { EngineLink } from "./engine-remote.ts";
import { announcePlaces, createEngineLine, engineRoomText, watchEngineOpening, type EngineRoomWait, type EngineWait } from "./engine-waiting.ts";

const opening = () => Object.assign(new EventEmitter(), { opening: true, send() {}, close() {} }) as unknown as EngineLink;

afterEach(() => { vi.useRealTimers(); });

describe("a turn waiting for engine room", () => {
  it("says its place in line only when the chat really waits for room, and says an engine is starting when it only takes a moment to open", () => {
    expect(engineRoomText({ place: 3, running: 3, cap: 3 })).toBe("Waiting for a free engine — 3rd in line, 3 of 3 of this dog's chats busy. Starts automatically when one frees up.");
    expect(engineRoomText({ place: 1 })).toBe("Starting this chat's engine. It answers as soon as it is up.");
    expect(engineRoomText({ place: 12 })).toBe("Starting this chat's engine, one of 12 starting at once. It answers as soon as it is up.");
    expect(engineRoomText({ place: 12 })).not.toContain("in line");
  });

  it("gives chats waiting for an engine machine their place, and moves them up as the ones ahead open", async () => {
    vi.useFakeTimers();
    const line = createEngineLine();
    const first: EngineWait[] = [];
    const second: EngineWait[] = [];
    const a = opening();
    const b = opening();
    watchEngineOpening(a, (wait) => first.push(wait), 2_000, Date.now, line);
    watchEngineOpening(b, (wait) => second.push(wait), 2_000, Date.now, line);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(first).toEqual([{ waiting: true, place: 1 }]);
    expect(second).toEqual([{ waiting: true, place: 2 }]);
    a.emit("open");
    expect(second.at(-1)).toEqual({ waiting: true, place: 1 });
    expect(line.size()).toBe(1);
    b.emit("close", "gone");
    expect(line.size()).toBe(0);
    expect(second.at(-1)).toMatchObject({ waiting: false, opened: false });
  });

  it("puts only chats queued for the dog's chat limit in its line, in queue order, one line per dog", () => {
    const line = engineRoomLine([
      { botId: "a", threadId: "t1", reasons: ["capacity"] },
      { botId: "a", threadId: "t2", reasons: [undefined] },
      { botId: "b", threadId: "t3", reasons: ["capacity", undefined] },
      { botId: "a", threadId: "t4", reasons: ["group-turn", "capacity"] },
    ], (botId) => botId === "a" ? 3 : 1, 3);
    expect(line).toEqual([
      { threadId: "t1", place: 1, running: 3, cap: 3 },
      { threadId: "t3", place: 1, running: 1, cap: 3 },
      { threadId: "t4", place: 2, running: 3, cap: 3 },
    ]);
  });

  it("writes a line only when a chat's place changes and forgets chats that left the line", () => {
    const shown = new Map<string, number>();
    const said: Array<[string, EngineRoomWait]> = [];
    const say = (threadId: string, wait: EngineRoomWait) => said.push([threadId, wait]);
    announcePlaces(shown, [{ threadId: "t1", place: 1 }, { threadId: "t2", place: 2 }], say);
    announcePlaces(shown, [{ threadId: "t1", place: 1 }, { threadId: "t2", place: 2 }], say);
    expect(said.map(([threadId]) => threadId)).toEqual(["t1", "t2"]);
    announcePlaces(shown, [{ threadId: "t2", place: 1 }], say);
    expect(said.at(-1)).toEqual(["t2", { threadId: "t2", place: 1 }]);
    expect([...shown.keys()]).toEqual(["t2"]);
  });
});
