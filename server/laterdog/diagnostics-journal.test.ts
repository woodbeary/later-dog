import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  bindDiagnostics,
  clientDiagnostic,
  DIAGNOSTICS_DIR,
  diagnosticLine,
  diagnosticsDropped,
  flushDiagnostics,
  noteDiagnostic,
  parseDiagnosticsQuery,
  readDiagnostics,
  recordDiagnostic,
} from "./diagnostics-journal.ts";

const made: string[] = [];
const dataDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "laterdog-diagnostics-"));
  made.push(dir);
  return dir;
};
afterEach(() => {
  bindDiagnostics(null);
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const everything = { since: 0, limit: 100 };

describe("the diagnostics journal", () => {
  it("keeps entries as one JSON line each in a file for their month and reads them back newest first", async () => {
    const dir = dataDir();
    await recordDiagnostic(dir, { at: "2026-12-07T10:00:00.000Z", source: "home", kind: "account.benched", botId: "heloc", fields: { account: "adam", cause: "token-revoked" } });
    await recordDiagnostic(dir, { at: "2026-12-07T10:05:00.000Z", source: "phone", kind: "chat.send-drift", threadId: "t1", events: [{ t: 0, e: "send" }, { t: 16, e: "glide", f: { room: 485 } }] });
    expect(readdirSync(join(dir, DIAGNOSTICS_DIR))).toEqual(["2026-12.ndjson"]);
    const lines = readFileSync(join(dir, DIAGNOSTICS_DIR, "2026-12.ndjson"), "utf8").trim().split("\n");
    expect(JSON.parse(lines[0]!)).toEqual({ at: "2026-12-07T10:00:00.000Z", source: "home", kind: "account.benched", botId: "heloc", fields: { account: "adam", cause: "token-revoked" } });
    const read = await readDiagnostics(dir, everything);
    expect(read.map((entry) => entry.kind)).toEqual(["chat.send-drift", "account.benched"]);
    expect(read[0]!.events).toHaveLength(2);
  });

  it("filters by the start of a kind, by source, by thread and by time, and stops at the limit", async () => {
    const dir = dataDir();
    for (const [minute, source, kind, threadId] of [[1, "home", "account.benched", "a"], [2, "home", "account.switched", "a"], [3, "phone", "chat.send-drift", "b"], [4, "home", "folder.busy", "b"]] as const) {
      await recordDiagnostic(dir, { at: `2026-12-07T10:0${minute}:00.000Z`, source, kind, threadId });
    }
    expect((await readDiagnostics(dir, { ...everything, kind: "account." })).map((entry) => entry.kind)).toEqual(["account.switched", "account.benched"]);
    expect((await readDiagnostics(dir, { ...everything, skip: "account." })).map((entry) => entry.kind)).toEqual(["folder.busy", "chat.send-drift"]);
    expect((await readDiagnostics(dir, { ...everything, source: "phone" })).map((entry) => entry.kind)).toEqual(["chat.send-drift"]);
    expect((await readDiagnostics(dir, { ...everything, threadId: "b" })).map((entry) => entry.kind)).toEqual(["folder.busy", "chat.send-drift"]);
    expect((await readDiagnostics(dir, { since: Date.parse("2026-12-07T10:02:30.000Z"), limit: 100 })).map((entry) => entry.kind)).toEqual(["folder.busy", "chat.send-drift"]);
    expect((await readDiagnostics(dir, { since: 0, limit: 1 })).map((entry) => entry.kind)).toEqual(["folder.busy"]);
  });

  it("reads back from a time so a reader can page through more than one read's limit", async () => {
    const dir = dataDir();
    for (const minute of [1, 2, 3, 4]) await recordDiagnostic(dir, { at: `2026-12-07T10:0${minute}:00.000Z`, source: "home", kind: `step.m${minute}` });
    expect((await readDiagnostics(dir, { since: 0, until: Date.parse("2026-12-07T10:03:00.000Z"), limit: 2 })).map((entry) => entry.kind)).toEqual(["step.m3", "step.m2"]);
  });

  it("reads across months and skips months that ended before the window", async () => {
    const dir = dataDir();
    await recordDiagnostic(dir, { at: "2026-10-30T10:00:00.000Z", source: "home", kind: "old.one" });
    await recordDiagnostic(dir, { at: "2026-11-30T10:00:00.000Z", source: "home", kind: "last.month" });
    await recordDiagnostic(dir, { at: "2026-12-01T10:00:00.000Z", source: "home", kind: "this.month" });
    expect((await readDiagnostics(dir, { since: Date.parse("2026-11-15T00:00:00.000Z"), limit: 100 })).map((entry) => entry.kind)).toEqual(["this.month", "last.month"]);
  });

  it("masks secrets before anything is written", async () => {
    const dir = dataDir();
    await recordDiagnostic(dir, { at: "2026-12-07T10:00:00.000Z", source: "home", kind: "account.check", fields: { authorization: "Bearer abc123def456", account: "adam" } });
    const text = readFileSync(join(dir, DIAGNOSTICS_DIR, "2026-12.ndjson"), "utf8");
    expect(text).not.toContain("abc123def456");
    expect(text).toContain("adam");
  });

  it("stops writing a month that reached its size and counts what it dropped", async () => {
    const dir = dataDir();
    const before = diagnosticsDropped();
    await recordDiagnostic(dir, { at: "2026-12-07T10:00:00.000Z", source: "home", kind: "first" }, { monthBytes: 120 });
    await recordDiagnostic(dir, { at: "2026-12-07T10:01:00.000Z", source: "home", kind: "second" }, { monthBytes: 120 });
    expect((await readDiagnostics(dir, everything)).map((entry) => entry.kind)).toEqual(["first"]);
    expect(diagnosticsDropped()).toBe(before + 1);
  });

  it("stops taking timings at two thirds of a month's size, keeping the rest for what went wrong", async () => {
    const dir = dataDir();
    await recordDiagnostic(dir, { at: "2026-12-07T10:00:00.000Z", source: "home", kind: "timing.reply" }, { monthBytes: 180 });
    await recordDiagnostic(dir, { at: "2026-12-07T10:01:00.000Z", source: "home", kind: "timing.reply" }, { monthBytes: 180 });
    await recordDiagnostic(dir, { at: "2026-12-07T10:02:00.000Z", source: "home", kind: "folder.busy" }, { monthBytes: 180 });
    expect((await readDiagnostics(dir, everything)).map((entry) => entry.kind)).toEqual(["folder.busy", "timing.reply"]);
  });

  it("removes months past the 90 days it keeps", async () => {
    const dir = dataDir();
    mkdirSync(join(dir, DIAGNOSTICS_DIR), { recursive: true });
    writeFileSync(join(dir, DIAGNOSTICS_DIR, "2026-06.ndjson"), "{}\n");
    await recordDiagnostic(dir, { at: "2026-12-07T10:00:00.000Z", source: "home", kind: "now" });
    expect(readdirSync(join(dir, DIAGNOSTICS_DIR))).toEqual(["2026-12.ndjson"]);
  });

  it("writes the home's own notes only once it knows its data folder", async () => {
    const dir = dataDir();
    noteDiagnostic("account.benched", { fields: { account: "adam" } });
    bindDiagnostics(dir);
    noteDiagnostic("account.switched", { botId: "heloc", fields: { from: "adam", to: "daniel" } });
    await flushDiagnostics(dir);
    const read = await readDiagnostics(dir, everything);
    expect(read.map(({ source, kind, botId }) => ({ source, kind, botId }))).toEqual([{ source: "home", kind: "account.switched", botId: "heloc" }]);
  });
});

describe("what a phone or desktop may send", () => {
  const trace = { source: "phone", kind: "chat.send-drift", app: "1.4.2 (91)", threadId: "t1", note: "held message off by 23 px", fields: { drift: 23, room: 508 }, events: [{ t: 0, e: "send", f: { off: -285 } }] };

  it("takes a short trace of named events with plain values", () => {
    expect(clientDiagnostic.safeParse(trace).success).toBe(true);
    expect(clientDiagnostic.safeParse({ source: "desktop", kind: "viewport.send-placed" }).success).toBe(true);
  });

  it("refuses unknown fields, other sources, odd names, long text, nested values and long traces", () => {
    expect(clientDiagnostic.safeParse({ ...trace, at: "2026-12-07" }).success).toBe(false);
    expect(clientDiagnostic.safeParse({ ...trace, source: "home" }).success).toBe(false);
    expect(clientDiagnostic.safeParse({ ...trace, kind: "Chat Drift" }).success).toBe(false);
    expect(clientDiagnostic.safeParse({ ...trace, note: "x".repeat(241) }).success).toBe(false);
    expect(clientDiagnostic.safeParse({ ...trace, fields: { nested: { a: 1 } } }).success).toBe(false);
    expect(clientDiagnostic.safeParse({ ...trace, events: Array.from({ length: 401 }, (_, t) => ({ t, e: "tick" })) }).success).toBe(false);
  });

  it("is summed up in one log line", () => {
    expect(diagnosticLine({ source: "phone", kind: "chat.send-drift", threadId: "0123456789abcdef", events: [{ t: 0, e: "send" }], note: "held message off by 23 px" }))
      .toBe("diagnostics: phone chat.send-drift; thread 01234567; 1 trace events; held message off by 23 px");
  });
});

describe("the diagnostics query", () => {
  const now = Date.parse("2026-12-07T12:00:00.000Z");
  const parse = (query: string) => parseDiagnosticsQuery(new URLSearchParams(query), now);

  it("reads a window as a span or a date, the last day by default", () => {
    expect(parse("")).toEqual({ since: now - 24 * 60 * 60_000, limit: 100 });
    expect(parse("since=30m")).toMatchObject({ since: now - 30 * 60_000 });
    expect(parse("since=2h")).toMatchObject({ since: now - 2 * 60 * 60_000 });
    expect(parse("since=3d")).toMatchObject({ since: now - 3 * 24 * 60 * 60_000 });
    expect(parse("since=2026-12-07T10:00:00Z")).toMatchObject({ since: Date.parse("2026-12-07T10:00:00Z") });
  });

  it("passes on a kind, a source, a thread and a limit", () => {
    expect(parse("kind=account.&source=home&thread=t1&limit=5")).toEqual({ since: now - 24 * 60 * 60_000, kind: "account.", source: "home", threadId: "t1", limit: 5 });
    expect(parse("until=2026-12-07T10:00:00.000Z")).toMatchObject({ until: Date.parse("2026-12-07T10:00:00.000Z") });
    expect(parse("skip=timing.")).toMatchObject({ skip: "timing." });
  });

  it("says what is wrong with a query it cannot read", () => {
    for (const query of ["since=yesterday", "until=soon", "limit=0", "limit=501", "source=watch", "kind=Account Benched"]) expect(typeof parse(query)).toBe("string");
  });
});
