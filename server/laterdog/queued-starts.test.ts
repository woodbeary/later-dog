import { expect, it } from "vitest";
import { QueuedStarts } from "./queued-starts.ts";

it("counts a waiting message that is starting against its dog's thread limit until its turn has started", () => {
  const starts = new QueuedStarts();
  const busy: string[] = [];
  expect(starts.blocks("dog", "b", () => busy, 1)).toBe(false);
  starts.begin("dog", "a");
  expect(starts.blocks("dog", "a", () => busy, 1)).toBe(true);
  expect(starts.blocks("dog", "b", () => busy, 1)).toBe(true);
  expect(starts.blocks("dog", "b", () => busy, 2)).toBe(false);
  expect(starts.blocks("other", "c", () => busy, 1)).toBe(false);
  busy.push("a");
  expect(starts.blocks("dog", "b", () => busy, 2)).toBe(false);
  starts.end("dog", "a");
  expect(starts.blocks("dog", "b", () => [], 1)).toBe(false);
});
