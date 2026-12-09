import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { entryLine, eventLines, parseArgs, pushReport, replySteps, run, spread, tally, timingReport } from "./home-diagnostics.mjs";

const now = Date.parse("2026-12-07T12:00:00.000Z");
const cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fakeHome(answer) {
  const seen = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    seen.push({ url: req.url, authorization: req.headers.authorization ?? null });
    const [status, body, type = "application/json"] = answer(url);
    res.writeHead(status, { "content-type": type });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  const dir = mkdtempSync(join(tmpdir(), "home-diagnostics-"));
  const session = join(dir, "home.session.json");
  const origin = `http://127.0.0.1:${server.address().port}`;
  writeFileSync(session, JSON.stringify({ url: origin, token: "laterdog_sess_fake-owner" }));
  cleanups.push(() => new Promise((done) => server.close(done)), () => rmSync(dir, { recursive: true, force: true }));
  return { seen, session, origin };
}

async function printed(argv) {
  const lines = [];
  await run(argv, { out: (line) => lines.push(line), now });
  return lines;
}

describe("reading the arguments", () => {
  it("reads the last day of the diagnostics journal from the dev tools' home by default, timings left out", () => {
    const options = parseArgs([], now);
    expect(options).toMatchObject({ what: "diagnostics", all: false, events: false, json: false, count: null, via: null });
    expect(options.session).toMatch(/my-home\.session\.json$/);
    expect(String(options.query)).toBe("skip=timing.");
  });

  it("reads every timing of the last week for the timings view", () => {
    const options = parseArgs(["timings"], now);
    expect(options).toMatchObject({ what: "timings", all: true });
    expect(String(options.query)).toBe("kind=timing.&since=7d&limit=500");
    expect(String(parseArgs(["timings", "--kind", "timing.reply", "--since", "1d"], now).query)).toBe("kind=timing.reply&since=1d&limit=500");
  });

  it("reads every ping decision of the last day for the pushes view", () => {
    const options = parseArgs(["pushes"], now);
    expect(options).toMatchObject({ what: "pushes", all: true });
    expect(String(options.query)).toBe("kind=push.&limit=500");
  });

  it("passes a journal window on as written and turns a log window into a time", () => {
    expect(String(parseArgs(["--since", "3d", "--kind", "account.", "--thread", "t1"], now).query)).toBe("since=3d&kind=account.&thread=t1");
    expect(parseArgs(["log", "--since", "2h", "--contains", "heloc"], now).query.get("since")).toBe("2026-12-07T10:00:00.000Z");
  });

  it("reads every page when counting", () => {
    const options = parseArgs(["--since", "30d", "--count", "cause"], now);
    expect(options).toMatchObject({ all: true, count: "cause" });
    expect(options.query.get("limit")).toBe("500");
  });

  it("says what is wrong with arguments it cannot use", () => {
    expect(parseArgs(["traces"], now)).toMatch(/no traces to read/);
    expect(parseArgs(["--colour"], now)).toMatch(/not an option/);
    expect(parseArgs(["--kind"], now)).toMatch(/needs a value/);
    expect(parseArgs(["log", "--count", "kind"], now)).toMatch(/read the diagnostics journal/);
    expect(parseArgs(["log", "--since", "soon"], now)).toMatch(/span like 30m/);
  });
});

describe("printing what the home kept", () => {
  it("puts each entry on one line with its dog, chat, fields and note", () => {
    expect(entryLine({ at: "2026-12-07T21:13:02.481Z", source: "home", kind: "account.benched", botId: "heloc", threadId: "0123456789abcdef", fields: { account: "adam", cause: "refresh failed" }, note: "benched for 30 min" }))
      .toBe('2026-12-07T21:13:02Z  home     account.benched  dog heloc  chat 01234567  account=adam cause="refresh failed"  · benched for 30 min');
  });

  it("lists a trace's events under its entry, timed from the start", () => {
    expect(eventLines([{ t: 0, e: "send.start" }, { t: 912, e: "send.check", f: { off: -23, held: true } }]))
      .toEqual(["    +     0 ms  send.start", "    +   912 ms  send.check  off=-23 held=true"]);
  });

  it("leads replies with first shown and splits the seconds before it into four steps, overall, by engine start and by model and Thinking", () => {
    const reply = (fields) => ({ kind: "timing.reply", fields: { engine: "claudeAgent", model: "claude-opus-5", ok: true, ...fields } });
    const marked = (warm, promptSent, modelAnswered, firstWords, firstShown, more = {}) =>
      reply({ warm, effort: "high", promptSent, engineReady: promptSent, modelAnswered, firstWords, firstShown, done: firstShown + 4, ...more });
    const start = (fields) => ({ kind: "timing.turn-start", fields });
    expect(timingReport([
      marked(true, 0.4, 2.0, 5.0, 6.0, { toolsBeforeText: 1, holdsBeforeText: 1, holdWhy: "reply-first", promptTokens: 30_000, inputTokens: 60_000, cacheRead: 57_000 }),
      marked(true, 0.6, 2.6, 6.6, 7.0, { promptTokens: 32_000, inputTokens: 32_000, cacheRead: 16_000 }),
      marked(false, 3.0, 9.0, 11.0, 12.0, { ok: false }),
      reply({ engine: "codex", model: "gpt-5.5", firstWords: 3.2, done: 9.0 }),
      start({ context: 0.2, folders: 1.5, total: 2.0 }),
      start({ context: 0.4, folders: 6.0, total: 7.1 }),
    ])).toEqual([
      "replies (4): seconds from the message, p50 / p90 / max; each reply's four steps add up to its first shown",
      "  all (4, 1 failed)",
      "    first shown                          3    7.0 / 12.0 / 12.0",
      "      message → prompt sent              3    0.6 /  3.0 /  3.0",
      "      prompt sent → model answered       3    2.0 /  6.0 /  6.0",
      "      model answered → first text        3    3.0 /  4.0 /  4.0",
      "      first text → first shown           3    1.0 /  1.0 /  1.0",
      "    first words                          4    5.0 / 11.0 / 11.0",
      "    done                                 4   10.0 / 16.0 / 16.0",
      "    before any text: 1 with tools, 1 held (reply-first 1)",
      "    prompt 30000 tokens p50, cache read 50% of input p50, 50% at the low end",
      "  warm engine (2)",
      "    first shown                          2    6.0 /  7.0 /  7.0",
      "      message → prompt sent              2    0.4 /  0.6 /  0.6",
      "      prompt sent → model answered       2    1.6 /  2.0 /  2.0",
      "      model answered → first text        2    3.0 /  4.0 /  4.0",
      "      first text → first shown           2    0.4 /  1.0 /  1.0",
      "    first words                          2    5.0 /  6.6 /  6.6",
      "    done                                 2   10.0 / 11.0 / 11.0",
      "    before any text: 1 with tools, 1 held (reply-first 1)",
      "    prompt 30000 tokens p50, cache read 50% of input p50, 50% at the low end",
      "  cold engine (1, 1 failed)",
      "    first shown                          1   12.0 / 12.0 / 12.0",
      "      message → prompt sent              1    3.0 /  3.0 /  3.0",
      "      prompt sent → model answered       1    6.0 /  6.0 /  6.0",
      "      model answered → first text        1    2.0 /  2.0 /  2.0",
      "      first text → first shown           1    1.0 /  1.0 /  1.0",
      "    first words                          1   11.0 / 11.0 / 11.0",
      "    done                                 1   16.0 / 16.0 / 16.0",
      "  engine start not marked (1)",
      "    first shown                          0                  never",
      "    first words                          1    3.2 /  3.2 /  3.2",
      "    done                                 1    9.0 /  9.0 /  9.0",
      "  claudeAgent · claude-opus-5 · Thinking high (3, 1 failed)",
      "    first shown                          3    7.0 / 12.0 / 12.0",
      "      message → prompt sent              3    0.6 /  3.0 /  3.0",
      "      prompt sent → model answered       3    2.0 /  6.0 /  6.0",
      "      model answered → first text        3    3.0 /  4.0 /  4.0",
      "      first text → first shown           3    1.0 /  1.0 /  1.0",
      "    first words                          3    6.6 / 11.0 / 11.0",
      "    done                                 3   11.0 / 16.0 / 16.0",
      "    before any text: 1 with tools, 1 held (reply-first 1)",
      "    prompt 30000 tokens p50, cache read 50% of input p50, 50% at the low end",
      "  codex · gpt-5.5 (1)",
      "    first shown                          0                  never",
      "    first words                          1    3.2 /  3.2 /  3.2",
      "    done                                 1    9.0 /  9.0 /  9.0",
      "",
      "turn-start (2): seconds per step, p50 / p90 / max",
      "  folders                              2    1.5 /  6.0 /  6.0",
      "  context                              2    0.2 /  0.4 /  0.4",
      "  total                                2    2.0 /  7.1 /  7.1",
    ]);
    expect(timingReport([])).toEqual(["No timings in that window."]);
  });

  it("measures a step only when the reply has both of its marks", () => {
    expect(replySteps({ promptSent: 0.4, modelAnswered: 2.15, firstWords: 5, firstShown: 6 })).toEqual([0.4, 1.8, 2.9, 1]);
    expect(replySteps({ promptSent: 0.4, firstWords: 5 })).toEqual([0.4, null, null, null]);
    expect(replySteps({})).toEqual([null, null, null, null]);
  });

  it("counts ping decisions by outcome and reason, then lists receipt problems and the latest decisions", () => {
    const decision = (at, outcome, more = {}) => ({ at, source: "home", kind: "push.decision", botId: "b1", threadId: "thread-123456", fields: { pushKind: "done", outcome, ...more } });
    const entries = [
      decision("2026-12-08T10:03:00.000Z", "sent", { tickets: "x1" }),
      { at: "2026-12-08T10:02:30.000Z", source: "home", kind: "push.receipt", fields: { outcome: "refused", error: "DeviceNotRegistered" } },
      decision("2026-12-08T10:02:00.000Z", "built-null", { why: "nothing-to-say" }),
      decision("2026-12-08T10:01:00.000Z", "not-worthy", { why: "helper-dog" }),
      decision("2026-12-08T10:00:00.000Z", "sent"),
      { at: "2026-12-08T09:00:00.000Z", source: "home", kind: "push.device", fields: { action: "register" } },
    ];
    const lines = pushReport(entries, 2);
    expect(lines.slice(0, 4)).toEqual([
      "ping decisions (4) by outcome",
      "  sent               2",
      "  built-null         1  nothing-to-say 1",
      "  not-worthy         1  helper-dog 1",
    ]);
    expect(lines).toContain("      1  DeviceNotRegistered");
    expect(lines.at(-3)).toBe("latest 2 decisions");
    expect(lines.at(-2)).toContain("outcome=sent tickets=x1");
    expect(lines.at(-1)).toContain("outcome=built-null why=nothing-to-say");
    expect(pushReport([])).toEqual(["No phone pings in that window."]);
    expect(spread([5, 1, 3, null, 2, 4, 6, 7, 8, 9, 10])).toEqual({ n: 10, p50: 5, p90: 9, max: 10 });
  });

  it("tallies entries by kind or by a field, most first", () => {
    const entries = [
      { kind: "account.benched", fields: { cause: "revoked" } },
      { kind: "account.benched", fields: { cause: "refresh-busy" } },
      { kind: "account.benched", fields: { cause: "refresh-busy" } },
      { kind: "folder.busy" },
    ];
    expect(tally(entries, "kind")).toEqual(["     3  account.benched", "     1  folder.busy"]);
    expect(tally(entries, "cause")).toEqual(["     2  refresh-busy", "     1  (none)", "     1  revoked"]);
  });

  it("tallies entries by the dog they came from", () => {
    const nudges = [{ kind: "nudge", botId: "heloc" }, { kind: "nudge", botId: "heloc" }, { kind: "nudge", botId: "kennel" }, { kind: "nudge", fields: { groupId: "crew" } }];
    expect(tally(nudges, "botId")).toEqual(["     2  heloc", "     1  (none)", "     1  kennel"]);
    expect(tally(nudges, "groupId")).toEqual(["     3  (none)", "     1  crew"]);
  });
});

describe("asking the home", () => {
  it("sends the session only as a header and prints the entries", async () => {
    const home = await fakeHome(() => [200, { entries: [{ at: "2026-12-07T11:00:00.000Z", source: "phone", kind: "chat.send-drift", note: "off by 23 px" }] }]);
    expect(await printed(["--session", home.session, "--kind", "chat."])).toEqual(["2026-12-07T11:00:00Z  phone    chat.send-drift  · off by 23 px"]);
    expect(home.seen).toEqual([{ url: "/api/diagnostics?kind=chat.", authorization: "Bearer laterdog_sess_fake-owner" }]);
  });

  it("pages back through a long window without losing or repeating an entry", async () => {
    const kept = Array.from({ length: 1200 }, (_, index) => ({
      at: new Date(now - (index === 500 ? 499 : index) * 1000).toISOString(),
      source: "home",
      kind: index % 2 ? "folder.busy" : "account.benched",
      fields: { n: index },
    }));
    const home = await fakeHome((url) => {
      const until = url.searchParams.get("until");
      const within = until ? kept.filter((entry) => Date.parse(entry.at) <= Date.parse(until)) : kept;
      return [200, { entries: within.slice(0, Number(url.searchParams.get("limit"))) }];
    });
    expect(await printed(["--session", home.session, "--since", "30d", "--count", "kind"])).toEqual(["   600  account.benched", "   600  folder.busy", "1200 entries"]);
    expect(home.seen.map((request) => new URL(request.url, home.origin).searchParams.get("until"))).toEqual([null, kept[499].at, kept[998].at]);
  });

  it("reads the server log as text through a running proxy", async () => {
    const home = await fakeHome(() => [200, "line one\nline two\n", "text/plain"]);
    expect(await printed(["log", "--via", home.origin, "--lines", "2"])).toEqual(["line one\nline two"]);
    expect(home.seen).toEqual([{ url: "/api/home-log?lines=2", authorization: null }]);
  });

  it("says plainly when the home is older than the journal", async () => {
    const home = await fakeHome(() => [404, { error: "not found" }]);
    await expect(printed(["--via", home.origin])).rejects.toThrow("this home keeps no diagnostics yet");
  });
});

describe("checks against a stand-in home", () => {
  it("reads each kind it checks over the last day, prints the checks and reports a failure", async () => {
    const journal = [
      { at: "2026-12-07T11:30:00.000Z", source: "home", kind: "push.decision", botId: "13e1e9d2-9beb", fields: { pushKind: "done", outcome: "no-device", why: "2 saved token(s) never said they are the later.dog app" } },
      { at: "2026-12-07T11:00:00.000Z", source: "home", kind: "timing.loop-held", fields: { held: 0.4, during: "no turn starting" } },
    ];
    const home = await fakeHome((url) => [200, { entries: journal.filter((entry) => entry.kind.startsWith(url.searchParams.get("kind"))) }]);
    const lines = [];
    const result = await run(["checks", "--via", home.origin], { out: (line) => lines.push(line), now });
    expect(result).toEqual({ failed: 1 });
    expect(home.seen.map((request) => new URL(request.url, home.origin).searchParams.get("kind"))).toEqual(["push.", "phone.pings", "turn.failed", "timing.loop-held", "account.sign-in-checked", "computer.left-running", "nudge", "folder.", "timing.reply", "timing.server-start"]);
    expect(home.seen.every((request) => new URL(request.url, home.origin).searchParams.get("since") === "24h")).toBe(true);
    expect(lines[0]).toBe("home checks from 2026-12-06T12:00:00Z to 2026-12-07T12:00:00Z, 2 entries read");
    expect(lines).toContain("FAIL  pings         1 of 1 pings reached no phone");
    expect(lines).toContain("PASS  freezes       no hold of 1 s or more");
    expect(lines).toContain("PASS  folders       no folder stopped answering in this window");
    expect(lines.at(-1)).toBe("1 of 8 checks failed: pings");
  });

  it("prints the checks as JSON and passes a healthy home", async () => {
    const home = await fakeHome(() => [200, { entries: [] }]);
    const lines = [];
    expect(await run(["checks", "--via", home.origin, "--since", "3d", "--json"], { out: (line) => lines.push(line), now })).toEqual({ failed: 0 });
    const printed = JSON.parse(lines.join("\n"));
    expect(printed).toMatchObject({ since: "2026-12-04T12:00:00.000Z", complete: true });
    expect(printed.checks.find((check) => check.name === "folders")).toMatchObject({ status: "pass", summary: "no folder stopped answering in this window" });
    expect(printed.checks.map((check) => [check.name, check.status])).toEqual([
      ["pings", "pass"], ["turns", "pass"], ["freezes", "pass"], ["sign-ins", "pass"], ["left running", "pass"], ["nudges", "not measured"], ["folders", "pass"], ["reply speed", "not measured"],
    ]);
  });

  it("turns away options that do not fit the checks", () => {
    expect(parseArgs(["checks", "--kind", "push."], now)).toBe("checks reads its own kinds; use --since, --json, --via or --session");
    expect(String(parseArgs(["checks"], now).query)).toBe("since=24h&limit=500");
  });
});
