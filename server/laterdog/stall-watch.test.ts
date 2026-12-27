import { describe, expect, it, vi } from "vitest";
import type { TakeoverStatus } from "../../shared/takeover.ts";
import type { WireMessage } from "../../shared/wire.ts";
import { createStallWatch, handoffWorking, judgeChat, owedWork, STALL_LOOKBACK_MS, STALL_QUIET_MS, stallWatchMode, waitsOnTakeover, type ChatNow, type StallWatchMode } from "./stall-watch.ts";

const T0 = Date.parse("2026-11-08T06:25:00Z");
const MINUTE = 60_000;
let seq = 0;
const row = (at: number, fields: Partial<WireMessage>): WireMessage => ({ id: `m${++seq}`, role: "bot", kind: "text", at, ...fields } as WireMessage);
const ask = (at: number, text = "please ship the fix", extra: Partial<WireMessage> = {}) => row(at, { role: "user", text, ...extra });
const said = (at: number, text: string, turnId: string, ok = true) => row(at, { text, turnId, turnTerminal: true, turnSucceeded: ok });
const digest = (at: number, turnId: string, ok: boolean) => row(at, { kind: "digest", text: "[digest]", turnId, turnSucceeded: ok });
const tool = (at: number, turnId: string) => row(at, { kind: "activity", turnId, tool: { name: "Bash", ok: true, itemId: `i${seq}` } });
const failure = (at: number, name: string) => row(at, { kind: "activity", tool: { name, ok: false } });
const notice = (at: number, ok = true) => row(at, { kind: "activity", tool: { name: ok ? "recovery: carrying on" : "error: stopped", ok, pickup: "watch" } });
const teammate = (at: number, name: string) => row(at, { kind: "activity", comm: { groupId: "g", withBotId: "patch", withName: "Patch", withColor: "teal" }, tool: { name, ok: false } });

const chat = (path: WireMessage[], over: Partial<ChatNow> = {}): ChatNow => ({
  name: "Clover", path, busy: false, requestOpen: false, helpers: 0, usageWait: false, queued: false, stoppedByPerson: false,
  mayContinue: true, routine: () => false, teammates: [], now: Math.max(...path.map((message) => message.at)) + 10 * MINUTE, ...over,
});

describe("work is owed only with evidence that it was cut", () => {
  it("an error after the dog said what it would do", () => {
    const path = [ask(T0), said(T0 + 1, "On it: opening the billing page now.", "t1", false), failure(T0 + 2, "error: Cloud computers can't start right now. Try again."), digest(T0 + 3, "t1", false)];
    expect(owedWork(path)).toMatchObject({ cause: "Cloud computers can't start right now", retry: true });
  });

  it("an engine that closed mid-turn", () => {
    expect(owedWork([ask(T0), tool(T0 + 1, "t1"), failure(T0 + 2, "error: claude exited 1 before result"), digest(T0 + 3, "t1", false)])?.retry).toBe(true);
  });

  it("a failed turn with no words and no error line", () => {
    expect(owedWork([ask(T0), tool(T0 + 1, "t1"), digest(T0 + 2, "t1", false)])?.cause).toBe("the turn failed without a reply");
  });

  it("a teammate whose work ended without a reply", () => {
    expect(owedWork([ask(T0), said(T0 + 1, "I've sent it to Patch.", "t1"), teammate(T0 + 2, "Patch couldn't finish")])).toMatchObject({ teammate: "Patch" });
  });

  it("not a dog that answered a thank-you with only a tapback", () => {
    const path = [said(T0, "The fix is live.", "t0"), ask(T0 + 1, "thanks", { reactions: [{ emoji: "👍", by: "dog-1" }] })];
    expect(owedWork(path)).toBeUndefined();
    expect(judgeChat(chat(path))).toEqual({ kind: "fine", why: "settled" });
    expect(owedWork([...path, digest(T0 + 2, "t1", true)])).toBeUndefined();
  });

  it("not an acknowledgement that got no reply at all", () => {
    expect(owedWork([said(T0, "Done.", "t0"), ask(T0 + 1, "thanks")])).toBeUndefined();
    expect(owedWork([said(T0, "Done.", "t0"), ask(T0 + 1, "👍")])).toBeUndefined();
  });

  it("not a normal turn that ended without words", () => {
    expect(owedWork([ask(T0, "tidy the folder"), tool(T0 + 1, "t1"), digest(T0 + 2, "t1", true)])).toBeUndefined();
  });

  it("not a chat whose last thing is a card the person dismissed", () => {
    expect(owedWork([ask(T0), row(T0 + 1, { kind: "options", card: { title: "Allow?", subtitle: "", options: ["Allow"], dismissed: true } })])).toBeUndefined();
  });

  it("not answered, stopped, handed-over or later-recovered work", () => {
    expect(owedWork([ask(T0), said(T0 + 1, "Done: the fix is live.", "t1")])).toBeUndefined();
    expect(owedWork([ask(T0, "go", { requestCancelled: true }), tool(T0 + 1, "t1"), failure(T0 + 2, "error: closed")])).toBeUndefined();
    expect(owedWork([ask(T0), said(T0 + 1, "Sent to Patch.", "t1"), teammate(T0 + 2, "Patch stopped")])).toBeUndefined();
    expect(owedWork([ask(T0), said(T0 + 1, "Sent.", "t1"), teammate(T0 + 2, "Patch couldn't finish"), said(T0 + 3, "I did it myself.", "t2")])).toBeUndefined();
    expect(owedWork([ask(T0, "check this", { peerAsk: { botId: "c", name: "Clover" } }), tool(T0 + 1, "t1"), failure(T0 + 2, "error: closed")])).toBeUndefined();
    expect(owedWork([ask(T0), tool(T0 + 1, "t1"), failure(T0 + 2, "error: closed"), tool(T0 + 3, "t2"), digest(T0 + 4, "t2", true)])).toBeUndefined();
  });

  it("not a turn that used all its steps, whose stop line already tells the person to ask for what's left", () => {
    for (const stop of [
      "error: Stopped after 64 steps without a final answer. The steps so far already ran, so ask only for what's left.",
      "error: Stopped after 200 tool calls without a final answer. The steps so far already ran, so ask only for what's left.",
    ]) {
      const path = [ask(T0, "read the heading off the page"), said(T0 + 1, "Opening it on the cloud computer now.", "t1", false), tool(T0 + 2, "t1"), failure(T0 + 3, stop), digest(T0 + 4, "t1", false)];
      expect(owedWork(path)).toBeUndefined();
      expect(judgeChat(chat(path))).toEqual({ kind: "fine", why: "settled" });
    }
    const cut = [ask(T0), said(T0 + 1, "Opening it now.", "t1", false), tool(T0 + 2, "t1"), failure(T0 + 3, "error: claude exited 1 before result"), digest(T0 + 4, "t1", false)];
    expect(judgeChat(chat(cut)).kind).toBe("continue");
  });

  it("leaves usage limits and lines that already explain to what wrote them", () => {
    const limit = row(T0 + 2, { kind: "activity", tool: { name: "error: You've hit your limit", ok: false, quota: { kind: "five_hour" } } });
    expect(owedWork([ask(T0), said(T0 + 1, "Working on it now.", "t1", false), limit])).toBeUndefined();
    const explained = row(T0 + 2, { kind: "activity", tool: { name: "error: later.dog restarted again.", ok: false, pickup: "restart" } });
    expect(owedWork([ask(T0), tool(T0 + 1, "t1"), explained])).toBeUndefined();
  });
});

describe("what the person reads", () => {
  const cut = () => [ask(T0), tool(T0 + 1, "t1"), failure(T0 + 2, "error: claude exited 1 before result"), digest(T0 + 3, "t1", false)];

  it("carrying on, in plain words with no error text", () => {
    const verdict = judgeChat(chat(cut()));
    expect(verdict).toMatchObject({ kind: "continue", line: "Clover stopped before finishing, so it is carrying on by itself." });
    if (verdict.kind === "continue") expect(verdict.prompt).toContain("please ship the fix");
  });

  it("a teammate that stopped", () => {
    const path = [ask(T0), said(T0 + 1, "Sent to Patch.", "t1"), teammate(T0 + 2, "Patch was interrupted")];
    expect(judgeChat(chat(path))).toMatchObject({ kind: "continue", line: "Patch stopped before replying, so Clover is picking the work back up." });
  });

  it("not carried on", () => {
    expect(judgeChat(chat(cut(), { mayContinue: false }))).toMatchObject({ kind: "explain", line: "Clover stopped before finishing and has not picked it up again. Send a message to carry on." });
  });

  it("a sign-in, permission or safety stop says what is needed and is never retried", () => {
    const stop = (name: string) => judgeChat(chat([ask(T0), tool(T0 + 1, "t1"), failure(T0 + 2, name)]));
    expect(stop("error: unexpected status 401 Unauthorized")).toMatchObject({ kind: "explain", line: "Clover stopped because its account needs you to sign in again." });
    expect(stop("error: permission denied for this action")).toMatchObject({ kind: "explain", line: "Clover stopped because it needs your permission to go on." });
    expect(stop("error: stopped by a safety classifier")).toMatchObject({ kind: "explain", line: "Clover stopped before finishing and has not picked it up again. Send a message to carry on." });
  });

  it("adds no second sign-in line under a row that already asks the person to sign in", () => {
    for (const name of ["error: Work needs signing in again. Sign in to Claude to carry on.", "error: Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator."]) {
      const path = [ask(T0), tool(T0 + 1, "t1"), failure(T0 + 2, name)];
      const append = vi.fn();
      const watch = createStallWatch({ chats: () => [{ botId: "clover", threadId: "main" }], look: () => chat(path), append, start: vi.fn(async () => undefined), log: () => undefined });
      expect(watch.sweep()).toMatchObject([{ kind: "explain", said: true }]);
      watch.sweep();
      expect(append).not.toHaveBeenCalled();
      expect(watch.facts("main")).toMatchObject({ stopped: { detail: "stalled" } });
    }
    expect(judgeChat(chat([ask(T0), tool(T0 + 1, "t1"), failure(T0 + 2, "error: unexpected status 401 Unauthorized")]))).not.toHaveProperty("said");
    const hidden = row(T0 + 2, { kind: "activity", tool: { name: "error: Clover stopped before it finished.", ok: false, detail: "Failed to authenticate: OAuth token revoked. Please log in again." } });
    expect(judgeChat(chat([ask(T0), tool(T0 + 1, "t1"), hidden]))).toMatchObject({ kind: "explain", line: "Clover stopped because its account needs you to sign in again." });
    expect(judgeChat(chat([ask(T0), tool(T0 + 1, "t1"), hidden]))).not.toHaveProperty("said");
    expect(judgeChat(chat([ask(T0), tool(T0 + 1, "t1"), failure(T0 + 2, "error: Not logged in · Please run /login")]))).not.toHaveProperty("said");
  });

  it("a free model's offer to sign in to another account is not a sign-in stop, and its daily limit is left to the limit line", () => {
    const stop = (name: string) => judgeChat(chat([ask(T0), tool(T0 + 1, "t1"), failure(T0 + 2, name)]));
    expect(stop("error: The free model is busy right now. Try again in a minute, or sign in to Claude, ChatGPT, Grok or Cursor.")).toMatchObject({ kind: "continue", line: "Clover stopped before finishing, so it is carrying on by itself." });
    expect(stop("error: Your free trial has ended. Sign in to Claude, ChatGPT, Grok or Cursor to keep going.")).toMatchObject({ kind: "explain", line: "Clover stopped because its account needs you to sign in again." });
    const daily = row(T0 + 2, { kind: "activity", tool: { name: "error: You've used today's free messages. They come back tomorrow, or sign in to Claude, ChatGPT, Grok or Cursor to keep going now.", ok: false, quota: { kind: "daily", resetsAt: "2026-11-09T00:00:00.000Z", instanceId: "laterdogAi" } } });
    const path = [ask(T0, "check the verify endpoint", { peerAsk: undefined }), tool(T0 + 1, "t1"), daily];
    expect(owedWork(path)).toBeUndefined();
    expect(judgeChat(chat(path))).toEqual({ kind: "fine", why: "settled" });
  });

  it("a turn refused because its account is switched off is not retried and says which account to turn back on", () => {
    const stop = (name: string) => judgeChat(chat([ask(T0), tool(T0 + 1, "t1"), failure(T0 + 2, name)]));
    expect(stop("error: Work is turned off")).toMatchObject({ kind: "explain", line: "Clover stopped because Work is turned off. Turn it back on or pick another account." });
    expect(stop("error: API key account is turned off")).toMatchObject({ kind: "explain", line: "Clover stopped because API key account is turned off. Turn it back on or pick another account." });
  });
});

describe("judging a quiet chat", () => {
  const cut = () => [ask(T0), tool(T0 + 1, "t1"), failure(T0 + 2, "error: the engine closed")];

  it("leaves a chat alone while anything is in progress", () => {
    for (const over of [{ busy: true }, { requestOpen: true }, { helpers: 2 }, { usageWait: true }, { queued: true }, { stoppedByPerson: true },
      { teammates: [{ id: "p", name: "Patch", working: true, canRun: true }] }] as Partial<ChatNow>[]) {
      expect(judgeChat(chat(cut(), over)).kind).toBe("fine");
    }
  });

  it("acts after three quiet minutes and only within thirty", () => {
    expect(STALL_LOOKBACK_MS).toBe(30 * MINUTE);
    expect(judgeChat(chat(cut(), { now: T0 + 2 + STALL_QUIET_MS - 1 }))).toEqual({ kind: "fine", why: "recent" });
    expect(judgeChat(chat(cut(), { now: T0 + 2 + 29 * MINUTE })).kind).toBe("continue");
    expect(judgeChat(chat(cut(), { now: T0 + 2 + 31 * MINUTE }))).toEqual({ kind: "fine", why: "old" });
  });

  it("carries on twice at most, and a second failed carry-on does not bring a third", () => {
    const once = [...cut(), notice(T0 + 3), tool(T0 + 4, "t2"), failure(T0 + 5, "error: the engine closed")];
    expect(judgeChat(chat(once)).kind).toBe("continue");
    const twice = [...once, notice(T0 + 6), tool(T0 + 7, "t3"), failure(T0 + 8, "error: the engine closed")];
    expect(judgeChat(chat(twice)).kind).toBe("explain");
    expect(judgeChat(chat([...twice, notice(T0 + 9, false)]))).toEqual({ kind: "fine", why: "explained" });
  });

  it("says the person is needed when an awaited teammate cannot run", () => {
    const path = [ask(T0), said(T0 + 1, "Sent to Patch.", "t1")];
    expect(judgeChat(chat(path, { now: T0 + 5, teammates: [{ id: "p", name: "Patch", working: false, canRun: false }] })))
      .toEqual({ kind: "needs-you", what: "Patch can't run until it has a working account", dogs: ["Patch"] });
  });

  it("a teammate that handed part on to a third dog is still working, so nothing is picked back up", () => {
    const path = [ask(T0, "Have Patch build the report"), said(T0 + 1, "Patch is on it.", "t1"), digest(T0 + 2, "t1", true)];
    const patch = { id: "patch", name: "Patch", working: handoffWorking("waiting", true, false), canRun: true };
    expect(patch.working).toBe(true);
    expect(judgeChat(chat(path, { teammates: [patch] }))).toEqual({ kind: "fine", why: "teammates" });
  });

  it("a queued handoff is working when its dog can run, and needs the person when it cannot", () => {
    const path = [ask(T0), said(T0 + 1, "Sent to Patch.", "t1")];
    expect(handoffWorking("queued", true, false)).toBe(true);
    expect(judgeChat(chat(path, { teammates: [{ id: "p", name: "Patch", working: handoffWorking("queued", true, false), canRun: true }] }))).toEqual({ kind: "fine", why: "teammates" });
    expect(handoffWorking("queued", false, false)).toBe(false);
    expect(judgeChat(chat(path, { teammates: [{ id: "p", name: "Patch", working: handoffWorking("queued", false, false), canRun: false }] })).kind).toBe("needs-you");
  });

  it("an outstanding handoff is never treated as stopped, even with no sign of work", () => {
    const path = [ask(T0), said(T0 + 1, "Sent to Patch.", "t1")];
    expect(handoffWorking("needs-you", true, false)).toBe(false);
    expect(handoffWorking("running", true, false)).toBe(true);
    expect(handoffWorking("resume", true, false)).toBe(true);
    expect(judgeChat(chat(path, { teammates: [{ id: "p", name: "Patch", working: false, canRun: true }] }))).toEqual({ kind: "fine", why: "teammates" });
  });

  it("a routine's failed turn is left to the routine, judged at the time of the owed message", () => {
    const path = cut();
    const routine = vi.fn((at: number) => at === path[0]!.at);
    expect(judgeChat(chat(path, { routine }))).toEqual({ kind: "fine", why: "routine" });
    expect(routine).toHaveBeenCalledWith(path[0]!.at);
  });

  it("a chat the restart pickup already explained is settled, even with the cut turn's error line", () => {
    const giveUp = row(T0 + 3, { kind: "activity", tool: { name: "error: later.dog restarted again before Clover finished this. Send it again to try once more.", ok: false, pickup: "restart" } });
    expect(owedWork([...cut(), giveUp])).toBeUndefined();
    expect(judgeChat(chat([...cut(), giveUp]))).toEqual({ kind: "fine", why: "settled" });
  });
});

describe("a dog waiting on a take-over step", () => {
  const step = (at: number, status: TakeoverStatus) =>
    row(at, { kind: "options", card: { title: "Paste the note into the Paste check box", subtitle: "", options: [], takeoverRequest: { step: "Paste the note into the Paste check box", reason: "other", helpRequestId: "dog-1-1", status, place: "cloud" } } });
  const handedOver = (status: TakeoverStatus) => [
    ask(T0, "Ask me to take over your screen for one step, then end your turn."),
    row(T0 + 1, { kind: "activity", turnId: "t1", tool: { name: "computer_request_secure_form", ok: false, itemId: "i-form" } }),
    step(T0 + 2, status),
    said(T0 + 3, "Tap Take over to paste the note.", "t1"),
    failure(T0 + 4, "error: Some steps didn't work or weren't allowed, so check them before relying on this answer."),
    digest(T0 + 5, "t1", false),
  ];

  it.each(["waiting", "in-control"] as const)("is not carried on while the step is %s, so only I'm done, Skip or a reply wakes it", (status) => {
    expect(owedWork(handedOver(status))).toBeDefined();
    expect(waitsOnTakeover(handedOver(status))).toBe(true);
    expect(judgeChat(chat(handedOver(status)))).toEqual({ kind: "fine", why: "asking" });
  });

  it.each(["done", "skipped", "replied"] as const)("is looked at as before once the step is %s", (status) => {
    expect(waitsOnTakeover(handedOver(status))).toBe(false);
    expect(judgeChat(chat(handedOver(status))).kind).toBe("continue");
  });

  it("goes by the newest take-over card", () => {
    const path = [...handedOver("done"), ask(T0 + 6, "one more step please"), step(T0 + 7, "in-control"), said(T0 + 8, "Tap Take over.", "t2")];
    expect(waitsOnTakeover(path)).toBe(true);
    expect(waitsOnTakeover([...path, step(T0 + 9, "done")])).toBe(false);
  });

  it("is never carried on by the watch on the home while the person holds the screen", async () => {
    const start = vi.fn(async () => undefined);
    const append = vi.fn((_threadId: string, message: Omit<WireMessage, "id" | "at">) => ({ ...message, id: "n", at: T0 } as WireMessage));
    const watch = createStallWatch({
      chats: () => [{ botId: "dog-1", threadId: "thread-1" }],
      look: () => chat(handedOver("in-control")),
      append,
      start,
      log: () => undefined,
    });
    expect(watch.sweep()).toEqual([{ kind: "fine", why: "asking" }]);
    expect(start).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });
});

describe("the stall watch on the home", () => {
  const host = (path: WireMessage[], over: Partial<ChatNow> = {}, mode?: StallWatchMode) => {
    const rows = [...path];
    const now = Math.max(...path.map((message) => message.at)) + 10 * MINUTE;
    const append = vi.fn((_threadId: string, message: Omit<WireMessage, "id" | "at">) => {
      const added = { ...message, id: `n${++seq}`, at: rows.at(-1)!.at + 1 } as WireMessage;
      rows.push(added);
      return added;
    });
    const start = vi.fn(async (_botId: string, _threadId: string, _prompt: string, _requestMessageId: string) => {});
    const lines: string[] = [];
    const watch = createStallWatch({
      chats: () => [{ botId: "clover", threadId: "main" }],
      look: () => chat(rows, { now, ...over }),
      append, start, log: (line) => lines.push(line),
    }, { mode });
    return { watch, rows, append, start, lines };
  };
  const cut = () => [ask(T0), tool(T0 + 1, "t1"), failure(T0 + 2, "error: the engine closed")];

  it("carries the work on once, with one plain line, tied to the person's message", async () => {
    const path = cut();
    const { watch, append, start, lines } = host(path);
    watch.sweep();
    await Promise.resolve();
    expect(append).toHaveBeenCalledOnce();
    expect(append.mock.calls[0]![1].tool).toEqual({ name: "recovery: Clover stopped before finishing, so it is carrying on by itself.", ok: true, pickup: "watch" });
    expect(start.mock.calls[0]![3]).toBe(path[0]!.id);
    expect(lines[0]).toContain("the engine closed");
  });

  it("the timed sweep checks the same chats in slices and gives the same verdicts as a full sweep", async () => {
    const { watch, append } = host(cut());
    const verdicts = await watch.sweepInSlices();
    expect(verdicts.map((verdict) => verdict.kind)).toEqual(host(cut()).watch.sweep().map((verdict) => verdict.kind));
    await Promise.resolve();
    expect(append).toHaveBeenCalledOnce();
    expect(await Promise.all([watch.sweepInSlices(), watch.sweepInSlices()])).toHaveLength(2);
  });

  it("an explained chat stays quiet across further sweeps and keeps showing stopped", () => {
    const { watch, append, start } = host(cut(), { mayContinue: false });
    watch.sweep();
    watch.sweep();
    watch.sweep();
    expect(start).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledOnce();
    expect(append.mock.calls[0]![1].tool).toMatchObject({ ok: false, pickup: "watch" });
    expect(watch.facts("main")).toEqual({ stopped: { cause: "infrastructure", detail: "stalled" } });
  });

  it("says plainly, without the error, when carrying on could not start", async () => {
    const { watch, append, start, lines } = host(cut());
    start.mockRejectedValueOnce(new Error("Patch is busy with other work."));
    watch.sweep();
    await new Promise((resolve) => setImmediate(resolve));
    expect(append).toHaveBeenCalledTimes(2);
    expect(append.mock.calls[1]![1].tool?.name).toBe("error: Clover stopped before finishing and has not picked it up again. Send a message to carry on.");
    expect(lines.some((line) => line.includes("Patch is busy"))).toBe(true);
  });

  it("in observe mode only logs, once per verdict, and writes or starts nothing", () => {
    const { watch, append, start, lines } = host(cut(), {}, "observe");
    watch.sweep();
    watch.sweep();
    expect(append).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(watch.facts("main")).toEqual({});
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^stall watch \(observe\): main would carry on \(.+: the engine closed\)$/);
  });

  it("does not sweep until the restart pickup has finished its pass", async () => {
    vi.useFakeTimers();
    try {
      let finish = () => {};
      const ready = new Promise<void>((resolve) => { finish = resolve; });
      const look = vi.fn(() => null);
      const watch = createStallWatch({ chats: () => [{ botId: "clover", threadId: "main" }], look, append: vi.fn(), start: vi.fn(), log: () => {} },
        { everyMs: 1_000, ready });
      watch.start();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(look).not.toHaveBeenCalled();
      finish();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(look).toHaveBeenCalled();
      watch.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads its mode from one setting", () => {
    expect(stallWatchMode("observe")).toBe("observe");
    expect(stallWatchMode(" OFF ")).toBe("off");
    expect(stallWatchMode(undefined)).toBe("act");
    expect(stallWatchMode("yes")).toBe("act");
  });

  it("shows needs-you for a teammate that cannot run, and clears it once work moves", () => {
    const path = [ask(T0), said(T0 + 1, "Sent to Patch.", "t1")];
    let busy = false;
    const changed = vi.fn();
    const watch = createStallWatch({
      chats: () => [{ botId: "clover", threadId: "main" }],
      look: () => chat(path, { teammates: [{ id: "p", name: "Patch", working: false, canRun: false }], busy, now: T0 + 5 }),
      append: vi.fn(), start: vi.fn(), changed, log: () => {},
    });
    watch.sweep();
    expect(watch.facts("main").needsYou?.what).toBe("Patch can't run until it has a working account");
    busy = true;
    watch.sweep();
    expect(watch.facts("main")).toEqual({});
    expect(changed).toHaveBeenCalledTimes(2);
  });
});

describe("an interruption ends within seconds", () => {
  const killed = (at: number) => row(at, { kind: "activity", tool: { name: "error: Clover stopped before it finished.", detail: "claude exited 137 before result: Killed", ok: false } });
  const cutAt = () => [ask(T0), tool(T0 + 1, "t1"), killed(T0 + 2_000), digest(T0 + 2_100, "t1", false)];

  it("carries on 5 seconds after an engine crash instead of waiting minutes", () => {
    const path = cutAt();
    expect(owedWork(path)).toMatchObject({ interrupted: true, retry: true });
    expect(judgeChat(chat(path, { now: T0 + 4_000 }))).toEqual({ kind: "fine", why: "recent" });
    expect(judgeChat(chat(path, { now: T0 + 7_200 }))).toMatchObject({ kind: "continue" });
  });

  it("waits half a minute before the second try, then says once that it stopped", () => {
    const path = [...cutAt(), notice(T0 + 8_000), killed(T0 + 12_000)];
    expect(judgeChat(chat(path, { now: T0 + 20_000 }))).toEqual({ kind: "fine", why: "recent" });
    expect(judgeChat(chat(path, { now: T0 + 43_000 }))).toMatchObject({ kind: "continue" });
    const twice = [...path, notice(T0 + 44_000), killed(T0 + 50_000)];
    expect(judgeChat(chat(twice, { now: T0 + 90_000 }))).toMatchObject({ kind: "explain", line: "Clover stopped before finishing and has not picked it up again. Send a message to carry on." });
  });

  it.each([
    "The working folder did not answer in time: /data/.laterdog/task-workspaces/a/b",
    "The previous engine stop was not confirmed.",
    "The saved Codex session is missing from its selected account.",
    "no activity for 20 minutes — the turn was stopped",
    "The turn ended because its engine was gone",
    "no rollout found for thread id 01a224dc-718a-7262-bb95-c3b84ea6feaf",
  ])("treats %s as an interruption", (cause) => {
    const path = [ask(T0), row(T0 + 1, { kind: "activity", tool: { name: `error: ${cause}`, ok: false } })];
    expect(owedWork(path)?.interrupted).toBe(true);
  });

  it("keeps the longer quiet for a failure that is not an interruption", () => {
    const path = [ask(T0), failure(T0 + 1, "error: Cloud computers can't start right now. Try again.")];
    expect(owedWork(path)?.interrupted).toBe(false);
    expect(judgeChat(chat(path, { now: T0 + 60_000 }))).toEqual({ kind: "fine", why: "recent" });
  });

  it("a nudge after the failure carries the chat on without waiting for the next sweep", () => {
    const rows = cutAt();
    let now = T0 + 2_100;
    const timers: Array<() => void> = [];
    const start = vi.fn(async () => {});
    const watch = createStallWatch({
      chats: () => [],
      look: () => chat(rows, { now }),
      append: (_threadId, message) => { const added = { ...message, id: `n${++seq}`, at: now } as WireMessage; rows.push(added); return added; },
      start, log: () => undefined,
    }, { later: (run) => { timers.push(run); } });
    watch.nudge("clover", "main");
    now = T0 + 7_700;
    timers.shift()!();
    expect(start).toHaveBeenCalledOnce();
  });
});

describe("a chat busy with no engine progress", () => {
  it("is ended once the bound has passed, then carried on", () => {
    let now = T0;
    const rows = [ask(T0)];
    const unstick = vi.fn();
    const timers: Array<() => void> = [];
    const watch = createStallWatch({
      chats: () => [{ botId: "clover", threadId: "main" }],
      look: () => ({ ...chat(rows, { now, busy: true }), noProgress: "its engine was gone" }),
      append: (_threadId, message) => ({ ...message, id: "x", at: now } as WireMessage),
      start: async () => {}, unstick, log: () => undefined,
    }, { later: (run) => { timers.push(run); } });
    expect(watch.sweep()).toEqual([{ kind: "fine", why: "busy" }]);
    now = T0 + 30_000;
    expect(watch.sweep()).toEqual([{ kind: "fine", why: "busy" }]);
    now = T0 + 46_000;
    expect(watch.sweep()).toEqual([{ kind: "unstick", why: "its engine was gone" }]);
    expect(unstick).toHaveBeenCalledWith("clover", "main", "its engine was gone");
    expect(timers).toHaveLength(1);
  });

  it("starts the bound again when the chat makes progress in between", () => {
    let now = T0;
    let stuck: string | undefined = "its engine was gone";
    const unstick = vi.fn();
    const watch = createStallWatch({
      chats: () => [{ botId: "clover", threadId: "main" }],
      look: () => ({ ...chat([ask(T0)], { now, busy: true }), noProgress: stuck }),
      append: (_threadId, message) => ({ ...message, id: "x", at: now } as WireMessage),
      start: async () => {}, unstick, log: () => undefined,
    });
    watch.sweep();
    now = T0 + 30_000; stuck = undefined; watch.sweep();
    now = T0 + 50_000; stuck = "its engine was gone"; watch.sweep();
    now = T0 + 80_000; watch.sweep();
    expect(unstick).not.toHaveBeenCalled();
  });
});
