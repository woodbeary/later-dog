import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CARRY_START_RETRY_MS, carryStartRetryMs, carryStartRetryName, CarryStarts, untouchedSinceWait, type CarryStart } from "./carry-start.ts";

const [first, second, third] = CARRY_START_RETRY_MS;
let dir: string;
beforeEach(() => { vi.useFakeTimers(); dir = mkdtempSync(join(tmpdir(), "carry-start-")); });
afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); });

function carry(over: Partial<CarryStart> = {}) {
  return {
    threadId: "chat", botId: "dog", requestMessageId: "ask", failures: 0,
    waiting: vi.fn(), stillWanted: vi.fn(() => true), start: vi.fn(async () => {}), dropped: vi.fn(), failed: vi.fn(),
    ...over,
  } satisfies CarryStart;
}

describe("work that could not start again", () => {
  it("is tried three more times, further apart each time", () => {
    expect([0, 1, 2, 3].map((failures) => carryStartRetryMs(failures))).toEqual([first, second, third, null]);
  });

  it("says when it will be tried again", () => {
    expect(CARRY_START_RETRY_MS.map(carryStartRetryName)).toEqual([
      "recovery: Couldn't carry on just yet. Trying again in 15 seconds.",
      "recovery: Couldn't carry on just yet. Trying again in a minute.",
      "recovery: Couldn't carry on just yet. Trying again in 5 minutes.",
    ]);
  });

  it("starts again after the wait, and counts as waiting until then", async () => {
    const carries = new CarryStarts();
    const work = carry();
    expect(carries.retryLater(work)).toBe(true);
    expect(work.waiting).toHaveBeenCalledWith(first);
    await vi.advanceTimersByTimeAsync(first! - 1);
    expect(work.start).not.toHaveBeenCalled();
    expect(carries.waiting).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(work.start).toHaveBeenCalledWith(1);
    expect(carries.waiting).toBe(false);
  });

  it("is let go when it is no longer wanted", async () => {
    const carries = new CarryStarts();
    const work = carry({ stillWanted: () => false });
    carries.retryLater(work);
    await vi.advanceTimersByTimeAsync(first!);
    expect(work.start).not.toHaveBeenCalled();
    expect(work.dropped).toHaveBeenCalledOnce();
  });

  it("keeps trying through refusals and then says why", async () => {
    const carries = new CarryStarts();
    const start = vi.fn(async (_failures: number) => { throw new Error("the dog is busy"); });
    const work = carry({ start });
    carries.retryLater(work);
    await vi.advanceTimersByTimeAsync(first! + second!);
    expect(work.failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(third!);
    expect(start.mock.calls).toEqual([[1], [2], [3]]);
    expect(work.failed).toHaveBeenCalledExactlyOnceWith("the dog is busy");
    expect(carries.waiting).toBe(false);
  });

  it("is not tried past the last wait", () => {
    const work = carry({ failures: CARRY_START_RETRY_MS.length });
    expect(new CarryStarts().retryLater(work)).toBe(false);
    expect(work.waiting).not.toHaveBeenCalled();
  });

  it("is still known after a restart that came during the wait, once", () => {
    const file = join(dir, "carry-starts.json");
    new CarryStarts({ file }).retryLater(carry());
    const after = new CarryStarts({ file });
    expect(after.leftOver()).toEqual([{ threadId: "chat", botId: "dog", requestMessageId: "ask" }]);
    expect(after.leftOver()).toEqual([]);
    expect(new CarryStarts({ file }).leftOver()).toEqual([]);
  });

  it("is carried on after a restart only when nothing was said since", () => {
    const asked = { role: "user", kind: "text" };
    const said = { role: "bot", kind: "text" };
    const waited = { role: "bot", kind: "activity", tool: { name: carryStartRetryName(first!) } };
    const digest = { role: "bot", kind: "digest" };
    expect(untouchedSinceWait([asked, asked, waited, digest])).toBe(true);
    expect(untouchedSinceWait([asked, waited, asked])).toBe(false);
    expect(untouchedSinceWait([asked, waited, said])).toBe(false);
    expect(untouchedSinceWait([asked, said])).toBe(false);
  });

  it("is forgotten once it has been tried", async () => {
    const file = join(dir, "carry-starts.json");
    new CarryStarts({ file }).retryLater(carry());
    await vi.advanceTimersByTimeAsync(first!);
    expect(new CarryStarts({ file }).leftOver()).toEqual([]);
  });
});
