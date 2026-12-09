import { expect, it } from "vitest";
import { createKeepWarm } from "./keep-warm.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;

it("keeps a chat the person used today warm for the rest of its working day, at most three per computer", () => {
  const warm = createKeepWarm({ pooled: () => false });
  const start = 1_000_000_000;
  expect(warm.idleMs("never-asked", 10 * MIN, start)).toBe(10 * MIN);
  warm.personAsked("dog-a", "chat-1", start);
  expect(warm.idleMs("chat-1", 10 * MIN, start + HOUR)).toBe(9 * HOUR);
  expect(warm.idleMs("chat-1", 10 * MIN, start + 9 * HOUR + 55 * MIN)).toBe(10 * MIN);
  expect(warm.idleMs("chat-1", 10 * MIN, start + 25 * HOUR)).toBe(10 * MIN);
  for (const [chat, at] of [["chat-2", 1], ["chat-3", 2], ["chat-4", 3]] as const) warm.personAsked("dog-a", chat, start + at * MIN);
  warm.personAsked("dog-b", "chat-5", start + 4 * MIN);
  expect(warm.idleMs("chat-1", 10 * MIN, start + HOUR)).toBe(10 * MIN);
  expect(warm.idleMs("chat-2", 10 * MIN, start + HOUR)).toBe(9 * HOUR + MIN);
  expect(warm.idleMs("chat-5", 10 * MIN, start + HOUR)).toBe(9 * HOUR + 4 * MIN);
  warm.forget("chat-4");
  expect(warm.idleMs("chat-1", 10 * MIN, start + HOUR)).toBe(9 * HOUR);
});

const start = 1_000_000_000;

it("keeps a pool chat used today warm by the same working day: still warm 30 idle minutes in, closed 10 minutes after rest outside it", () => {
  const pool = new Set(["main"]);
  const warm = createKeepWarm({ pooled: (threadId) => pool.has(threadId) });
  warm.personAsked("dog-a", "main", start);
  const restedAt = start + MIN;
  expect(warm.idleMs("main", 10 * MIN, restedAt, restedAt)).toBe(10 * HOUR - MIN);
  expect(warm.idleMs("main", 10 * MIN, restedAt + 30 * MIN, restedAt)).toBeGreaterThan(9 * HOUR);
  const lateRest = start + 9 * HOUR + 58 * MIN;
  expect(warm.idleMs("main", 10 * MIN, lateRest, lateRest)).toBe(10 * MIN);
  const tomorrow = start + 25 * HOUR;
  expect(warm.idleMs("main", 10 * MIN, tomorrow, tomorrow)).toBe(10 * MIN);
  expect(warm.idleMs("unasked", 10 * MIN, start, start)).toBe(10 * MIN);
});

it("keeps at most three resting pool engines per home, newest use first, across every dog, and the fourth closes 10 minutes after it rested", () => {
  const pool = new Set(["p1", "p2", "p3", "p4"]);
  const warm = createKeepWarm({ pooled: (threadId) => pool.has(threadId) });
  warm.personAsked("dog-a", "p1", start);
  warm.personAsked("dog-b", "p2", start + MIN);
  warm.personAsked("dog-a", "c1", start + 2 * MIN);
  warm.personAsked("dog-c", "p3", start + 3 * MIN);
  const p1Rested = start + 2 * MIN;
  expect(warm.idleMs("p1", 10 * MIN, start + 4 * MIN, p1Rested)).toBe(10 * HOUR - 4 * MIN);
  warm.personAsked("dog-a", "p4", start + 5 * MIN);
  expect(warm.idleMs("p1", 10 * MIN, start + 6 * MIN, p1Rested)).toBe(6 * MIN);
  expect(warm.idleMs("p1", 10 * MIN, start + 13 * MIN, p1Rested)).toBe(0);
  expect(warm.idleMs("p2", 10 * MIN, start + 6 * MIN, start + 6 * MIN)).toBe(10 * HOUR - 5 * MIN);
  expect(warm.idleMs("c1", 10 * MIN, start + 6 * MIN)).toBe(10 * HOUR - 4 * MIN);
  pool.delete("p4");
  expect(warm.idleMs("p1", 10 * MIN, start + 6 * MIN, p1Rested)).toBe(10 * HOUR - 6 * MIN);
});

it("needs nothing remembered across a home restart: the first message after it is enough to apply the rule", () => {
  const pool = new Set(["main", "other"]);
  const before = createKeepWarm({ pooled: (threadId) => pool.has(threadId) });
  before.personAsked("dog-a", "main", start);
  const restarted = createKeepWarm({ pooled: (threadId) => pool.has(threadId) });
  expect(restarted.idleMs("main", 10 * MIN, start + HOUR, start + HOUR)).toBe(10 * MIN);
  restarted.personAsked("dog-a", "main", start + 2 * HOUR);
  const rested = start + 2 * HOUR + MIN;
  expect(restarted.idleMs("main", 10 * MIN, rested + 30 * MIN, rested)).toBe(10 * HOUR - 31 * MIN);
});
