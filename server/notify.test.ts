import { describe, expect, it } from "vitest";

import { blockedTarget, buildSpendNotification, composeNotification, isUnsent, summarize, type Notification } from "./notify.ts";

const bot = { id: "bot-1", name: "Scout", threadId: "thread-1" };

function sent(...args: Parameters<typeof composeNotification>): Notification {
  const outcome = composeNotification(...args);
  if (isUnsent(outcome)) throw new Error(`not sent: ${outcome.unsent}`);
  return outcome;
}

describe("composeNotification", () => {
  it("names the bot and carries the detail, per kind", () => {
    expect(sent("approval", bot, "thread-1", "rm -rf ./build")).toMatchObject({
      kind: "approval",
      botId: "bot-1",
      threadId: "thread-1",
      title: "Scout wants to delete files or a scratch folder",
      body: "Open later.dog to allow or deny.",
    });
    expect(sent("question", bot, "thread-1", "which branch?").title).toBe("Scout has a question");
    expect(sent("done", bot, "thread-1", "pushed the branch").title).toBe("Scout finished");
    expect(sent("plan-done", bot, "thread-1", "All 6 steps done")).toMatchObject({ kind: "plan-done", title: "Scout finished the plan", body: "All 6 steps done" });
    expect(sent("routine-failed", bot, "thread-1", "boom").title).toBe("Scout's routine failed");
    expect(sent("routine-deferred", bot, "thread-1", "target busy for 30 minutes").title)
      .toBe("Scout's routine is waiting");
    expect(sent("incident", bot, "thread-1", "the run stopped: exit_before_result").title).toBe("Scout hit a problem");
    expect(sent("turn-failed", bot, "thread-1", "the Local VM is not ready").title)
      .toBe("Scout couldn't start");
  });

  it("announces a delegation settle as a resume with results", () => {
    expect(sent("delegation-settled", bot, "thread-1", "Results in from Atlas")).toMatchObject({
      kind: "delegation-settled",
      botId: "bot-1",
      threadId: "thread-1",
      title: "Scout resumed with results",
      body: "Results in from Atlas",
    });
    expect(composeNotification("delegation-settled", { ...bot, notifications: false }, "thread-1", "Results in from Atlas")).toMatchObject({ unsent: "notifications-off" });
  });

  it("stays silent for a bot whose notifications are off", () => {
    const quiet = { ...bot, notifications: false };
    for (const kind of ["approval", "question", "done", "routine-failed", "turn-failed"] as const) {
      expect(composeNotification(kind, quiet, "thread-1", "anything")).toEqual({ unsent: "notifications-off", kind, botId: "bot-1", threadId: "thread-1" });
    }
    expect(isUnsent(composeNotification("approval", { ...bot, notifications: undefined }, "thread-1", "x"))).toBe(false);
    expect(isUnsent(composeNotification("approval", { ...bot, notifications: true }, "thread-1", "x"))).toBe(false);
  });

  it("does not buzz for a finish with nothing to say", () => {
    expect(composeNotification("done", bot, "thread-1", "   ")).toMatchObject({ unsent: "nothing-to-say" });
    expect(composeNotification("done", bot, "thread-1", "", { turnId: "turn-1" })).toEqual({ unsent: "nothing-to-say", kind: "done", botId: "bot-1", threadId: "thread-1", turnId: "turn-1" });
    expect(isUnsent(composeNotification("approval", bot, "thread-1", ""))).toBe(false);
    expect(isUnsent(composeNotification("turn-failed", bot, "thread-1", ""))).toBe(false);
  });

  it("reads a finished reply as plain words and keeps an approval's command exact", () => {
    expect(sent("done", bot, "thread-1", "## Tool test complete\n\n- [x] Created `notes.md`").body)
      .toBe("Tool test complete Created notes.md");
    expect(sent("approval", bot, "thread-1", "Bash: find . -name *test*").title)
      .toBe("Scout wants to run a command on your computer");
  });

  it("uses the thread it was raised on, not the bot's current one", () => {
    expect(sent("done", bot, "other-thread", "done").threadId).toBe("other-thread");
  });

  it("carries the bot's avatar when one is given", () => {
    const avatarUrl = "/api/attachments/123e4567-e89b-12d3-a456-426614174000.webp";
    const frame = sent("done", bot, "thread-1", "pushed the branch", { avatarUrl });
    expect(frame).toMatchObject({ botId: "bot-1", body: "pushed the branch", avatarUrl });

    expect(sent("done", bot, "thread-1", "pushed").avatarUrl).toBeUndefined();
  });
});

describe("blockedTarget", () => {
  const room = { id: "room-1", name: "Launch", threadId: "room-thread", busyBotId: "bot-1" };

  it("opens the room a bot is speaking in, not the bot's own thread", () => {
    expect(blockedTarget(bot, room)).toEqual({
      threadId: "room-thread",
      group: { id: "room-1", name: "Launch" },
    });
  });

  it("stays on the bot's own thread for a room it is not holding", () => {
    expect(blockedTarget(bot, { ...room, busyBotId: "someone-else" })).toEqual({ threadId: "thread-1" });
    expect(blockedTarget(bot, { ...room, busyBotId: null })).toEqual({ threadId: "thread-1" });
    expect(blockedTarget(bot, null)).toEqual({ threadId: "thread-1" });
    expect(blockedTarget(bot)).toEqual({ threadId: "thread-1" });
  });

  it("names the room in the title and carries its id for grouping", () => {
    const target = blockedTarget(bot, room);
    expect(sent("takeover", bot, target.threadId, "the login page wants a code", {
      group: target.group,
    })).toMatchObject({
      kind: "takeover",
      threadId: "room-thread",
      groupId: "room-1",
      title: "Scout in Launch needs your hands",
    });
    const direct = sent("takeover", bot, bot.threadId, "the login page wants a code");
    expect(direct.title).toBe("Scout needs your hands");
    expect(direct.groupId).toBeUndefined();
  });
});

describe("summarize", () => {
  it("flattens a model's answer into one lock-screen line", () => {
    expect(summarize("line one\n\nline two")).toBe("line one line two");
    expect(summarize("before\n```js\nconst x = 1;\n```\nafter")).toBe("before after");
    expect(summarize("   padded   ")).toBe("padded");
  });

  it("clamps long text with an ellipsis", () => {
    const long = summarize("x".repeat(400));
    expect(long).toHaveLength(140);
    expect(long.endsWith("…")).toBe(true);
    expect(summarize("short")).toBe("short");
  });
});

describe("buildSpendNotification", () => {
  it("opens the thread whose turn crossed the line, and a bot's own toggle does not silence it", () => {
    const quiet = { ...bot, notifications: false };
    expect(buildSpendNotification(quiet, "thread-9", { title: "Monthly spend limit reached", body: "$100.00 of $100.00 spent this month (2026-09)." })).toEqual({
      kind: "spend", botId: "bot-1", botName: "Scout", threadId: "thread-9",
      title: "Monthly spend limit reached", body: "$100.00 of $100.00 spent this month (2026-09).",
    });
  });
});
