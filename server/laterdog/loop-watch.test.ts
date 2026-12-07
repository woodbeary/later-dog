import { expect, it } from "vitest";
import { watchEventLoop } from "./loop-watch.ts";

it("names a stretch where the server could not answer", async () => {
  const lines: string[] = [];
  const stop = watchEventLoop({ log: (line) => lines.push(line), everyMs: 20, heldMs: 100, context: () => "turn ff3416d8 setting up" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const until = Date.now() + 200;
  while (Date.now() < until) {}
  await new Promise((resolve) => setTimeout(resolve, 50));
  stop();
  expect(lines.some((line) => /^event loop held \d+ ms \(turn ff3416d8 setting up\)$/.test(line))).toBe(true);
});

it("keeps each stretch in the diagnostics journal with what the server was doing", async () => {
  const notes: Array<[string, unknown]> = [];
  let at = 0;
  const stop = watchEventLoop({ log: () => {}, everyMs: 20, heldMs: 100, now: () => at, context: () => "turn ff3416d8 after folders", note: (kind, details) => notes.push([kind, details]) });
  at = 20 + 1_240;
  await new Promise((resolve) => setTimeout(resolve, 60));
  stop();
  expect(notes[0]).toEqual(["timing.loop-held", { fields: { held: 1.2, during: "turn ff3416d8 after folders" } }]);
});
