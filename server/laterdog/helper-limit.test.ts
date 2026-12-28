import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HelperLimit, helperStoppedAtLimitLine, helperWouldNotStopLine, stopHelperRequest, type LimitedHelper } from "./helper-limit.ts";

const HOUR = 60 * 60_000;

function rig() {
  const helpers = new Map<string, LimitedHelper>();
  const asked: string[] = [];
  const stopped: string[] = [];
  const stuck: string[] = [];
  const unanswered: number[] = [];
  const limit = new HelperLimit({
    maxMs: 4 * HOUR,
    waitMs: 30_000,
    helpers: () => [...helpers.values()],
    askToStop: (id) => asked.push(id),
    stopped: (label) => stopped.push(label),
    wouldNotStop: (label) => stuck.push(label),
    unanswered: () => unanswered.push(Date.now()),
  });
  const start = (id: string) => {
    helpers.set(id, { id, label: id, startedAt: Date.now(), running: true, stopped: false });
    limit.check();
  };
  const end = (id: string, how: "done" | "stopped") => {
    helpers.set(id, { ...helpers.get(id)!, running: false, stopped: how === "stopped" });
    limit.check();
  };
  return { limit, start, end, asked, stopped, stuck, unanswered, pass: (ms: number) => vi.advanceTimersByTime(ms) };
}

beforeEach(() => vi.useFakeTimers({ now: 0 }));
afterEach(() => vi.useRealTimers());

describe("how long one helper may run", () => {
  it("never adds up helpers that overlap: each has the whole time to itself", () => {
    const dog = rig();
    dog.start("first");
    dog.pass(3 * HOUR);
    dog.start("second");
    dog.end("first", "done");
    dog.pass(2 * HOUR);
    dog.start("third");
    dog.end("second", "done");
    dog.pass(3 * HOUR);
    expect(dog.asked).toEqual([]);
    dog.pass(HOUR);
    expect(dog.asked).toEqual(["third"]);
  });

  it("asks for only the helper that has run that long, and says so once it stops", () => {
    const dog = rig();
    dog.start("old");
    dog.pass(HOUR);
    dog.start("young");
    dog.pass(3 * HOUR);
    expect(dog.asked).toEqual(["old"]);
    dog.end("old", "stopped");
    expect(dog.stopped).toEqual(["old"]);
    dog.pass(30_000);
    expect(dog.stuck).toEqual([]);
    dog.pass(HOUR - 30_000);
    expect(dog.asked).toEqual(["old", "young"]);
  });

  it("carries the turn on itself when the engine says nothing after a stop", () => {
    const dog = rig();
    dog.limit.heard({ type: "result" });
    dog.start("command");
    dog.pass(4 * HOUR);
    dog.limit.heard({ type: "assistant", parent_tool_use_id: "tu-helper" });
    dog.end("command", "stopped");
    dog.limit.heard({ type: "system", subtype: "task_notification" });
    dog.pass(30_000);
    expect(dog.unanswered).toHaveLength(1);
  });

  it("never interrupts a dog that is in the middle of a round, however quiet", () => {
    const dog = rig();
    dog.limit.heard({ type: "result" });
    dog.start("command");
    dog.limit.heard({ type: "system", subtype: "init" });
    dog.pass(4 * HOUR);
    dog.end("command", "stopped");
    dog.pass(HOUR);
    expect(dog.unanswered).toEqual([]);
  });

  it("leaves the turn to the engine when it speaks after a stop", () => {
    const dog = rig();
    dog.start("agent");
    dog.pass(4 * HOUR);
    dog.end("agent", "stopped");
    dog.limit.heard({ type: "system", subtype: "init" });
    dog.pass(HOUR);
    expect(dog.unanswered).toEqual([]);
  });

  it("gives up on a helper that keeps running after it was asked to stop", () => {
    const dog = rig();
    dog.start("deaf");
    dog.pass(4 * HOUR + 29_999);
    expect(dog.stuck).toEqual([]);
    dog.pass(1);
    expect(dog.stuck).toEqual(["deaf"]);
    expect(dog.asked).toEqual(["deaf"]);
  });

  it("gives up once, however many helpers were waiting to stop and whatever arrives afterwards", () => {
    const dog = rig();
    dog.start("one");
    dog.start("two");
    dog.pass(4 * HOUR + 30_000);
    dog.start("three");
    dog.pass(5 * HOUR);
    expect(dog.stuck).toEqual(["one"]);
    expect(dog.asked).toEqual(["one", "two"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("says nothing when the helper finishes by itself after being asked", () => {
    const dog = rig();
    dog.start("late");
    dog.pass(4 * HOUR);
    dog.end("late", "done");
    dog.pass(HOUR);
    expect([dog.stopped, dog.stuck]).toEqual([[], []]);
  });

  it("forgets everything when the turn ends", () => {
    const dog = rig();
    dog.start("first");
    dog.pass(4 * HOUR);
    dog.limit.close();
    dog.pass(HOUR);
    expect(dog.stuck).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("what later.dog says and sends about it", () => {
  it("names the helper, how long, and what happens next in one line", () => {
    expect(helperStoppedAtLimitLine("Watch  the\ninbox", 4 * HOUR)).toBe("Stopped “Watch the inbox” after 4 hours, the longest one side job may run. The rest of the work carries on.");
    expect(helperWouldNotStopLine("x".repeat(200), 4 * HOUR)).toBe(`“${"x".repeat(59)}…” ran past 4 hours, the longest one side job may run, and would not stop, so the whole turn was stopped. Send a message to carry on.`);
  });

  it("asks the engine to stop that one task", () => {
    expect(JSON.parse(stopHelperRequest("task-7"))).toEqual({ type: "control_request", request_id: expect.stringMatching(/^laterdog-stop-/), request: { subtype: "stop_task", task_id: "task-7" } });
  });
});
