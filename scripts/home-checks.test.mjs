import { describe, expect, it } from "vitest";
import { checkLines, checkReport, DAY_MS, FREEZES_A_DAY, REPLIES_TO_JUDGE } from "./home-checks.mjs";

const now = Date.parse("2026-12-09T07:00:00.000Z");
const ago = (ms) => new Date(now - ms).toISOString();
const minutes = (count) => count * 60_000;
const entry = (kind, msAgo, fields = {}, more = {}) => ({ at: ago(msAgo), source: "home", kind, fields, ...more });
const check = (entries, name, windowMs = DAY_MS) => checkReport(entries, now, windowMs).find((each) => each.name === name);

describe("pings", () => {
  it("fails on every ping that reached no phone, with the home's reason, as on Dec 8", () => {
    const why = "2 saved token(s) never said they are the later.dog app";
    const result = check([
      entry("push.decision", minutes(24), { pushKind: "done", outcome: "no-device", why }, { botId: "13e1e9d2-9beb", threadId: "57810a5a-16ab" }),
      entry("push.decision", minutes(80), { pushKind: "done", outcome: "no-device", why }),
      entry("push.decision", minutes(90), { pushKind: "approval", outcome: "failed", error: "…456789 InvalidCredentials" }),
      entry("push.decision", minutes(95), { pushKind: "done", outcome: "sent", ping: "p1" }),
    ], "pings");
    expect(result).toEqual({
      name: "pings",
      status: "fail",
      summary: "3 of 4 pings reached no phone",
      evidence: [
        `2× no-device: ${why}`,
        "1× failed: …456789 InvalidCredentials",
        "2026-12-09T06:36:00Z  done  no-device  dog 13e1e9d2  chat 57810a5a",
        "2026-12-09T05:40:00Z  done  no-device",
        "2026-12-09T05:30:00Z  approval  failed",
      ],
    });
  });

  it("fails when the phone reported in and the home pings no phone, until the phone is confirmed", () => {
    const report = entry("phone.pings", minutes(30), { permission: "granted", switchedOff: false, status: "Not set up", reason: "home has token, not the app", homeApp: "untagged" }, { source: "phone" });
    expect(check([report], "pings")).toMatchObject({ status: "fail", summary: "the phone says it gets no pings" });
    expect(check([report], "pings").evidence[0]).toContain("permission=granted  switchedOff=false  shows \"Not set up\"  because home has token, not the app");
    expect(check([report, entry("push.device", minutes(20), { action: "register", app: "later.dog", kept: true })], "pings")).toMatchObject({ status: "pass" });
    expect(check([{ ...report, fields: { ...report.fields, getsPings: true } }], "pings")).toMatchObject({ status: "pass", summary: "no pings to send; the phone gets pings" });
  });

  it("passes when every ping was handed to the push service", () => {
    expect(check([entry("push.decision", minutes(5), { outcome: "sent" }), entry("push.decision", minutes(6), { outcome: "held" })], "pings"))
      .toEqual({ name: "pings", status: "pass", summary: "2 ping decisions, none undelivered", evidence: [] });
    expect(check([], "pings").summary).toBe("no pings to send in this window");
  });
});

describe("turns", () => {
  it("fails on any failed reply and groups them by why", () => {
    const failed = (msAgo) => entry("turn.failed", msAgo, { account: "claude-81ef", model: "claude-opus-5-5", stopReason: "exit_before_result", errorClass: "unknown" }, { threadId: "71e40516-3f55" });
    const result = check([failed(minutes(1)), failed(minutes(2))], "turns");
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("2 failed replies");
    expect(result.evidence[0]).toBe("2× exit_before_result unknown claude-81ef");
    expect(check([], "turns")).toMatchObject({ status: "pass", summary: "no failed replies" });
  });
});

describe("freezes", () => {
  const held = (msAgo, seconds, during = "no turn starting") => entry("timing.loop-held", msAgo, { held: seconds, during });

  it("fails on a hold of a second or more while a turn starts", () => {
    const result = check([held(minutes(10), 4.8, "57810a5a after start"), held(minutes(20), 1.2), held(minutes(30), 0.9, "57810a5a after recall")], "freezes");
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 while a turn started");
    expect(result.evidence).toContain("2026-12-09T06:50:00Z  held 4.8 s  during 57810a5a after start");
  });

  it(`fails at ${FREEZES_A_DAY} idle holds of a second or more in a day, and passes below that`, () => {
    const many = (count) => Array.from({ length: count }, (_, index) => held(minutes(index + 1), 1));
    expect(check(many(FREEZES_A_DAY - 1), "freezes").status).toBe("pass");
    expect(check(many(FREEZES_A_DAY), "freezes")).toMatchObject({ status: "fail", summary: `${FREEZES_A_DAY} in one day` });
    const spread = [...many(FREEZES_A_DAY - 1), ...Array.from({ length: 10 }, (_, index) => held(DAY_MS + minutes(index + 1), 1.5))];
    expect(check(spread, "freezes", 2 * DAY_MS).status).toBe("pass");
  });

  it("leaves holds under a second out", () => {
    expect(check(Array.from({ length: 50 }, (_, index) => held(minutes(index), 0.5, "x after start")), "freezes"))
      .toMatchObject({ status: "pass", summary: "no hold of 1 s or more" });
  });
});

describe("sign-ins", () => {
  const checked = (msAgo, account, ok, found = ok ? "fresh" : "signed-out") => entry("account.sign-in-checked", msAgo, { account, by: "account-keeper", ok, found, expiresInMinutes: ok ? 600 : -4515 });

  it("fails on an account failing three checks in a row and says whether it still is", () => {
    const entries = [
      checked(minutes(1), "grok", false), checked(minutes(11), "grok", false), checked(minutes(21), "grok", false),
      checked(minutes(1), "claude", true), checked(minutes(11), "claude", false), checked(minutes(21), "claude", false),
    ];
    expect(check(entries, "sign-ins")).toEqual({
      name: "sign-ins",
      status: "fail",
      summary: "grok failing its sign-in check",
      evidence: ["grok: 3 failed checks in a row; still failing, last 2026-12-09T06:59:00Z: found signed-out, sign-in expired 75 h ago"],
    });
  });

  it("still names an account that failed three in a row and recovered", () => {
    const entries = [checked(minutes(1), "codex", true), checked(minutes(2), "codex", false), checked(minutes(3), "codex", false), checked(minutes(4), "codex", false)];
    expect(check(entries, "sign-ins").evidence).toEqual(["codex: 3 failed checks in a row; passing again since 2026-12-09T06:59:00Z"]);
  });

  it("passes when no account fails three times running", () => {
    expect(check([checked(minutes(1), "grok", false), checked(minutes(2), "grok", true)], "sign-ins")).toMatchObject({ status: "pass", summary: "1 accounts checked, none failing 3 times in a row" });
  });
});

describe("left running", () => {
  const left = (msAgo) => entry("computer.left-running", msAgo, { via: "run", computer: "cmp_box6ff1", count: 1, names: "Xvfb 11" }, { botId: "13e1e9d2-9beb" });

  it("fails on processes left running more than a day ago, and says the journal has no end for them", () => {
    const result = check([left(minutes(5)), left(DAY_MS + minutes(5))], "left running", 3 * DAY_MS);
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 left running more than a day ago");
    expect(result.evidence).toEqual(["the journal records when a command left processes running, not when they stopped", "2026-12-08T06:55:00Z  cmp_box6ff1  Xvfb 11  dog 13e1e9d2"]);
  });

  it("passes on fresh ones and warns that a day's window cannot hold an older one", () => {
    const result = check([left(minutes(5))], "left running", DAY_MS);
    expect(result.status).toBe("pass");
    expect(result.summary).toContain("use --since 2d or more");
  });
});

describe("nudges", () => {
  it("reports how often the person had to nudge, and never fails on it", () => {
    const nudge = (msAgo, ask, words, quietMs, dogAsked = false) => entry("nudge", msAgo, { ask, words, quietMs, sinceAskMs: quietMs, dogAsked, turnRunning: true, helpersRunning: 0 }, { botId: "13e1e9d2-9beb", threadId: "57810a5a-16ab" });
    const result = check([nudge(minutes(1), "status", "well?", minutes(12)), nudge(minutes(30), "continue", "continue", minutes(4)), nudge(minutes(60), "status", "any update", minutes(20), true)], "nudges");
    expect(result).toEqual({
      name: "nudges",
      status: "report",
      summary: "3 nudges, 2 when the dog had not asked a question; the dog had been quiet 12 min at the middle one",
      evidence: [
        "2× status, 1× continue",
        "by dog: 3× 13e1e9d2",
        "2026-12-09T06:59:00Z  status  \"well?\"  quiet 12 min  dog 13e1e9d2  chat 57810a5a",
        "2026-12-09T06:30:00Z  continue  \"continue\"  quiet 4 min  dog 13e1e9d2  chat 57810a5a",
        "2026-12-09T06:00:00Z  status  \"any update\"  quiet 20 min  dog 13e1e9d2  chat 57810a5a",
      ],
    });
  });
});

describe("folders", () => {
  const FOLDER = "/data/.laterdog/workspaces/77440634-d651-4c72-baec-1b01f9136d32";
  const dog = { botId: "77440634-d651-4c72-baec-1b01f9136d32" };
  const trouble = (msAgo, detail = "lstat ETIMEDOUT after 10 s") => entry("folder.trouble", msAgo, { folder: FOLDER, trouble: "down", detail }, dog);
  const answers = (msAgo, downSeconds, tries = 8) => entry("folder.answers", msAgo, { folder: FOLDER, trouble: "down", downSeconds, tries }, dog);

  it("fails on the Dec 7 outage: Interpreter's folder answered again only after 82 min", () => {
    const result = check([trouble(minutes(90)), answers(minutes(8), 4934)], "folders");
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 out of reach 10 min or more");
    expect(result.evidence).toEqual([
      "rule: no dog's folder out of reach 10 min or more",
      `2026-12-09T06:52:00Z  ${FOLDER}  answered again after 82 min  down  dog 77440634`,
    ]);
  });

  it("fails on a folder still not answering after 10 min, and passes short troubles", () => {
    expect(check([trouble(minutes(12))], "folders")).toMatchObject({ status: "fail", summary: "1 still not answering" });
    expect(check([trouble(minutes(5))], "folders").status).toBe("pass");
    expect(check([trouble(minutes(30)), answers(minutes(29), 60, 2)], "folders")).toMatchObject({ status: "pass", summary: "1 time a folder stopped answering, each back within 10 min (no dog's folder out of reach 10 min or more)" });
  });

  it("fails when the guard stopped rechecking a folder that had been out of reach 10 min", () => {
    const unwatched = entry("folder.unwatched", minutes(20), { folder: FOLDER, trouble: "down", downSeconds: 900, computer: "asleep" }, dog);
    const result = check([trouble(minutes(35)), unwatched], "folders");
    expect(result.status).toBe("fail");
    expect(result.evidence).toContain(`2026-12-09T06:40:00Z  ${FOLDER}  out of reach 15 min, then no longer rechecked: its computer is asleep  down  dog 77440634`);
  });
});

describe("folders that are not being saved", () => {
  const dog = { botId: "77440634-d651-4c72-baec-1b01f9136d32" };
  const stuck = (msAgo, at) => entry("folder.stuck", msAgo, { folder: "/data/reflow", reason: "changed on both sides", at }, dog);

  it("fails and names each place once, however often it was noted", () => {
    const result = check([stuck(minutes(130), "app/docs"), stuck(minutes(60), "app/docs"), stuck(minutes(5), "web")], "folders");
    expect(result).toMatchObject({ status: "fail", summary: "2 not being saved" });
    expect(result.evidence).toEqual([
      "rule: no dog's folder out of reach 10 min or more",
      "2026-12-09T06:00:00Z  /data/reflow  not being saved: changed on both sides at app/docs  dog 77440634",
      "2026-12-09T06:55:00Z  /data/reflow  not being saved: changed on both sides at web  dog 77440634",
    ]);
  });
});

describe("what is not measured yet", () => {
  it("says no nudge entries is not a count of zero", () => {
    expect(check([], "nudges")).toMatchObject({ status: "not measured" });
    expect(check([], "nudges").summary).toContain("not a count of zero");
  });

});

describe("reply speed", () => {
  const reply = (endedAgo, fields, thread = "57810a5a-16ab") => entry("timing.reply", endedAgo, { engine: "claudeAgent", done: 60, warm: true, promptSent: 0.3, engineReady: 0.4, modelAnswered: 2.4, firstWords: 3, firstShown: 3.1, restart: null, ...fields }, { botId: "13e1e9d2-9beb", threadId: thread });
  const quick = (count) => Array.from({ length: count }, (_, index) => reply(minutes(60 * (index + 1)), {}, `chat-${index}`));

  it("says plainly when the window holds too few replies to judge, and counts the ones without marks apart", () => {
    const result = check([...quick(3), entry("timing.reply", minutes(500), { engine: "claudeAgent", done: 9 })], "reply speed");
    expect(result.status).toBe("not measured");
    expect(result.summary).toBe(`too few replies to judge: 3 replies, message to prompt sent 0.3 s at the median; the model itself took 2.0 s to answer at the median (reported, not judged); 1 older reply has no reply marks; the median needs ${REPLIES_TO_JUDGE} or more`);
  });

  it("passes quick replies and reports the model's own time without judging it", () => {
    const result = check(quick(REPLIES_TO_JUDGE).map((each) => ({ ...each, fields: { ...each.fields, modelAnswered: 40.4 } })), "reply speed");
    expect(result.status).toBe("pass");
    expect(result.summary).toContain("the model itself took 40.0 s to answer at the median (reported, not judged)");
  });

  it("fails when the message takes more than half a second to reach the engine at the median", () => {
    const result = check(quick(REPLIES_TO_JUDGE).map((each) => ({ ...each, fields: { ...each.fields, promptSent: 1.1 } })), "reply speed");
    expect(result).toMatchObject({ status: "fail", summary: "message to prompt sent 1.1 s at the median" });
  });

  it("fails on a cold engine for a chat that replied minutes before, and names a home restart in between", () => {
    const result = check([
      ...quick(REPLIES_TO_JUDGE),
      reply(minutes(30), {}),
      entry("timing.server-start", minutes(28)),
      reply(minutes(24), { warm: false, done: 60 }),
      reply(minutes(16), { warm: false, done: 60 }),
      reply(minutes(2), { warm: false, done: 30 }, "other-chat"),
    ], "reply speed");
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("2 cold engines on a chat that had just replied");
    expect(result.evidence.slice(2)).toEqual([
      "2026-12-09T06:44:00Z  cold engine 7 min after the chat's last reply  dog 13e1e9d2  chat 57810a5a",
      "2026-12-09T06:36:00Z  cold engine 5 min after the chat's last reply  the home restarted in between  dog 13e1e9d2  chat 57810a5a",
    ]);
  });

  it("fails on an engine restarted for a changed prompt, never for a context reset or changed tools", () => {
    const result = check([
      ...quick(REPLIES_TO_JUDGE),
      reply(minutes(5), { warm: false, restart: "changed system, model" }, "a"),
      reply(minutes(6), { warm: false, restart: "context reset" }, "b"),
      reply(minutes(7), { warm: false, restart: "changed mcpServers" }, "c"),
    ], "reply speed");
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 restart for a changed prompt");
    expect(result.evidence.at(-1)).toContain("engine restarted: changed system, model");
  });
});

describe("printing the checks", () => {
  it("puts each check on one line with its evidence under it, and the failures last", () => {
    const report = checkReport([entry("turn.failed", minutes(1), { stopReason: "exit_before_result" })], now, DAY_MS);
    const lines = checkLines(report, "home checks");
    expect(lines[0]).toBe("home checks");
    expect(lines).toContain("FAIL  turns         1 failed reply");
    expect(lines).toContain("PASS  pings         no pings to send in this window");
    expect(lines.find((line) => line.startsWith("----  nudges"))).toBeTruthy();
    expect(lines.at(-1)).toBe("1 of 8 checks failed: turns");
  });
});
