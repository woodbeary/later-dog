import { describe, expect, it } from "vitest";

import { endedWell, stateForBot, turnState } from "./mascot";

describe("stateForBot", () => {
  it("still alerts on a failed tool call when a digest receipt follows it", () => {
    expect(stateForBot({
      name: "Atlas",
      messages: [
        { kind: "activity", tool: { ok: false } },
        { kind: "digest" },
      ],
    })).toBe("alerting");
  });

  it("keeps reading a pending card as curious behind a receipt", () => {
    expect(stateForBot({ name: "Atlas", messages: [{ kind: "options" }, { kind: "digest" }] })).toBe("curious");
  });
});

describe("the dog's face during a turn", () => {
  const running = { kind: "activity", tool: {} };
  const ran = { kind: "activity", tool: { ok: true } };
  const failed = { kind: "activity", tool: { ok: false } };
  const askingTeammate = { kind: "activity", tool: {}, comm: { withBotId: "scout" } };
  const tails = [[running], [ran], [failed], [askingTeammate], [{ kind: "text" }], [running, { kind: "compaction" }], []];

  it("works while a tool runs and thinks otherwise, the same rule in the sidebar and the chat", () => {
    expect(tails.map((messages) => turnState(messages))).toEqual(["working", "thinking", "thinking", "thinking", "thinking", "working", "thinking"]);
    for (const messages of tails) expect(stateForBot({ name: "Atlas", busy: true, messages })).toBe(turnState(messages));
  });

  it("keeps the turn's face over a failed step while the turn goes on", () => {
    expect(stateForBot({ name: "Atlas", busy: true, messages: [failed] })).toBe("thinking");
  });

  it("looks curious while it waits on the person", () => {
    expect(stateForBot({ name: "Atlas", busy: true, activity: "waiting-on-you", messages: [running] })).toBe("curious");
    expect(stateForBot({ name: "Atlas", work: { kind: "needs-you" } })).toBe("curious");
    expect(stateForBot({ name: "Atlas", messages: [{ kind: "text", needsYou: { status: "waiting" } }] })).toBe("curious");
    expect(stateForBot({ name: "Atlas", messages: [{ kind: "text", needsYou: { status: "answered" } }] })).toBe("idle");
  });

  it("waits while another dog works for it, and still looks to the person first when they are needed", () => {
    const waitingOnScout = { kind: "waiting-on-dog" };
    expect(stateForBot({ name: "Atlas", busy: true, work: waitingOnScout, messages: [running] })).toBe("waiting");
    expect(stateForBot({ name: "Atlas", busy: true, activity: "waiting-on-you", work: waitingOnScout, messages: [running] })).toBe("curious");
    expect(stateForBot({ name: "Atlas", busy: true, work: { kind: "running" }, messages: [running] })).toBe("working");
  });
});

describe("a dog with nothing happening", () => {
  const profiles = [
    { name: "Atlas", title: "Software engineer", description: "Builds and debugs code" },
    { name: "Scout", title: "Researcher", description: "Studies the market" },
    { name: "Juniper", title: "Growth", description: "Runs launch campaigns" },
    { name: "Otis", title: "Overnight", description: "Long-running background jobs" },
    { name: "Mabel", title: "Security review", description: "Audits risk" },
    { name: "Pepper", mascotExpression: "sleepy" },
    { name: "Clover", mascotExpression: "excited" },
  ];

  it("simply rests, the same for every dog, whatever its name, title, description or a face it was once given", () => {
    for (const profile of profiles) expect(stateForBot({ ...profile, messages: [{ kind: "text" }] }), profile.name).toBe("idle");
    for (const profile of profiles) expect(stateForBot(profile), profile.name).toBe("idle");
  });

  it("looks alarmed after a run fails, and rests again after the person stopped it themselves", () => {
    expect(stateForBot({ name: "Atlas", messages: [{ kind: "activity", tool: { ok: false } }] })).toBe("alerting");
    expect(stateForBot({ name: "Atlas", work: { kind: "stopped", cause: "engine" }, messages: [{ kind: "text" }] })).toBe("alerting");
    expect(stateForBot({ name: "Atlas", work: { kind: "stopped", cause: "infrastructure" } })).toBe("alerting");
    expect(stateForBot({ name: "Atlas", work: { kind: "stopped", cause: "you" }, messages: [{ kind: "text" }] })).toBe("idle");
  });

  it("shows it has news while something it said is unread, and lets a failure or a question come first", () => {
    expect(stateForBot({ name: "Atlas", unread: true, messages: [{ kind: "text" }] })).toBe("notifying");
    expect(stateForBot({ name: "Atlas", threadId: "a", tasks: [{ threadId: "a", unread: true }] })).toBe("notifying");
    expect(stateForBot({ name: "Atlas", threadId: "a", unread: true, tasks: [{ threadId: "a", unread: false }] })).toBe("idle");
    expect(stateForBot({ name: "Atlas", unread: true, messages: [{ kind: "activity", tool: { ok: false } }] })).toBe("alerting");
    expect(stateForBot({ name: "Atlas", unread: true, activity: "waiting-on-you" })).toBe("curious");
  });
});

describe("whether a turn ended well", () => {
  it("counts a settled turn as finished well only when nothing failed, nobody stopped it, nobody is asked and nothing still runs or waits", () => {
    expect(endedWell({ name: "Atlas", messages: [{ kind: "text" }] })).toBe(true);
    expect(endedWell({ name: "Atlas", busy: true })).toBe(false);
    expect(endedWell({ name: "Atlas", work: { kind: "stopped", cause: "you" } })).toBe(false);
    expect(endedWell({ name: "Atlas", work: { kind: "stopped", cause: "engine" } })).toBe(false);
    expect(endedWell({ name: "Atlas", messages: [{ kind: "activity", tool: { ok: false } }] })).toBe(false);
    expect(endedWell({ name: "Atlas", activity: "waiting-on-you" })).toBe(false);
    expect(endedWell({ name: "Atlas", work: { kind: "idle" } })).toBe(true);
    expect(endedWell({ name: "Atlas", work: { kind: "waiting-for-usage" } })).toBe(false);
    expect(endedWell({ name: "Atlas", work: { kind: "running" } })).toBe(false);
  });
});
