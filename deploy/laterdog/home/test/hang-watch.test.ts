import { describe, expect, it } from "vitest";
import { afterCheck, answeredWithin, awaitingFirstAnswer, firstAnswerAllowance, NOT_ANSWERED_YET, stuckLine, within } from "../src/hang-watch.ts";

const MIN = 60_000;

describe("counting checks a home did not answer", () => {
  it("gives a home that has not answered since it started half an hour before it restarts it", () => {
    const started = awaitingFirstAnswer(undefined, 0);
    expect(started).toEqual({ answeredAt: null, missed: 0, since: 0, unanswered: 0 });
    let record = afterCheck(started, false, 1 * MIN).record;
    expect(record).toEqual({ answeredAt: null, missed: 1, since: 0, unanswered: 0 });
    const early = afterCheck(record, false, 29 * MIN);
    expect(early.restart).toBe(false);
    record = early.record;
    expect(afterCheck(record, false, 30 * MIN)).toEqual({ record: { answeredAt: null, missed: 0, since: 30 * MIN, unanswered: 1 }, restart: true });
  });

  it("gives a home that was restarted without ever answering twice as long each time, up to four hours", () => {
    expect([0, 1, 2, 3, 4, 9].map(firstAnswerAllowance)).toEqual([30 * MIN, 60 * MIN, 120 * MIN, 240 * MIN, 240 * MIN, 240 * MIN]);
    const again = { answeredAt: null, missed: 5, since: 0, unanswered: 1 };
    expect(afterCheck(again, false, 59 * MIN).restart).toBe(false);
    expect(afterCheck(again, false, 60 * MIN)).toEqual({ record: { answeredAt: null, missed: 0, since: 60 * MIN, unanswered: 2 }, restart: true });
  });

  it("keeps the count of restarts without an answer across a stop and a start, and forgets it at the first answer", () => {
    const waiting = awaitingFirstAnswer({ answeredAt: null, missed: 3, since: 0, unanswered: 2 }, 5 * MIN);
    expect(waiting).toEqual({ answeredAt: null, missed: 0, since: 5 * MIN, unanswered: 2 });
    const answered = afterCheck(waiting, true, 6 * MIN).record;
    expect(answered).toEqual({ answeredAt: 6 * MIN, missed: 0 });
    expect(awaitingFirstAnswer(answered, 7 * MIN).unanswered).toBe(0);
  });

  it("starts the half hour at the first check of a record written before starts were timed", () => {
    const first = afterCheck(NOT_ANSWERED_YET, false, 100 * MIN);
    expect(first).toEqual({ record: { answeredAt: null, missed: 1, since: 100 * MIN, unanswered: 0 }, restart: false });
    expect(afterCheck(first.record, false, 130 * MIN).restart).toBe(true);
  });

  it("restarts once the home has been silent four minutes and missed two checks in a row", () => {
    let record = afterCheck(NOT_ANSWERED_YET, true, 0).record;
    record = afterCheck(record, false, 1 * MIN).record;
    expect(record).toEqual({ answeredAt: 0, missed: 1 });
    const early = afterCheck(record, false, 3 * MIN);
    expect(early.restart).toBe(false);
    expect(afterCheck(early.record, false, 4 * MIN)).toEqual({ record: { answeredAt: null, missed: 0, since: 4 * MIN, unanswered: 0 }, restart: true });
  });

  it("needs two misses in a row even after a long gap between checks", () => {
    const answered = afterCheck(NOT_ANSWERED_YET, true, 0).record;
    expect(afterCheck(answered, false, 10 * MIN)).toEqual({ record: { answeredAt: 0, missed: 1 }, restart: false });
    expect(afterCheck({ answeredAt: 0, missed: 1 }, true, 11 * MIN)).toEqual({ record: { answeredAt: 11 * MIN, missed: 0 }, restart: false });
  });

  it("treats a check that hangs or fails as not answered", async () => {
    expect(await within(new Promise<boolean>(() => undefined), 10, false)).toBe(false);
    expect(await within(Promise.reject(new Error("refused")), 10, false)).toBe(false);
    expect(await within(Promise.resolve(true), 10, false)).toBe(true);
  });

  it("gives up on a question the home never answers and tells the asker to stop waiting", async () => {
    let stopped = false;
    const asked = answeredWithin((signal) => new Promise<boolean>(() => { signal.addEventListener("abort", () => { stopped = true; }); }), 10, false);
    expect(await asked).toBe(false);
    expect(stopped).toBe(true);
    expect(await answeredWithin(async () => true, 10, false)).toBe(true);
    expect(await answeredWithin(() => { throw new Error("refused"); }, 10, false)).toBe(false);
    expect(await answeredWithin(() => Promise.reject(new Error("refused")), 10, false)).toBe(false);
  });

  it("says why it restarted", () => {
    expect(stuckLine("he6e", { answeredAt: null, missed: 2, since: 0, unanswered: 0 }, 31 * MIN)).toBe("laterdog home he6e: has not answered since it started 31 min ago (2 checks missed in a row); restarting it from its last save");
    expect(stuckLine("he6e", { answeredAt: 0, missed: 2 }, 5 * MIN)).toBe("laterdog home he6e: stopped answering (no answer for 5 min, 2 checks missed in a row); restarting it from its last save");
  });
});
