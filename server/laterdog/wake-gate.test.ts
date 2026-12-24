import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WireMessage } from "../../shared/wire.ts";
import { WAKE_CASES } from "../../scripts/decision-eval/wake-cases.ts";
import { createDecider } from "../decider/index.ts";
import { answerInWords, answerOnCard, createTapLabels, readTapLabels, tapLabelsDir } from "./tap-labels.ts";
import { createWakeJournal, readWakeRows, wakeJournalDir } from "./wake-journal.ts";
import { letterWakeGate, markNotWoken, onlyAcknowledges, QUIET_RUN_NOTE, routineWakeGate, settleRoutineGate, shadowVerdict, type RoutineWakeFacts } from "./wake-gate.ts";

const START = Date.parse("2026-03-02T10:00:00.000Z");
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "quiet-wakes-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const line = (id: string, over: Partial<WireMessage>): WireMessage => ({ id, at: START, role: "bot", kind: "text", text: id, ...over });

const quiet: RoutineWakeFacts = {
  trigger: "schedule",
  personStarted: false,
  previous: { status: "completed", finishedAt: START },
  messages: [
    line("before", { role: "user", at: START - 5 }),
    line("card", { kind: "routine.run", at: START + 5 }),
    line("row", { kind: "activity", at: START + 6 }),
  ],
};

describe("routine wake gate", () => {
  it("leaves a scheduled run with nothing new to a decision", () => {
    expect(routineWakeGate(quiet)).toEqual({ verdict: "ask", rule: "nothing-new-here" });
  });

  it.each([
    ["a person ran it", { trigger: "manual" }],
    ["its owner started it", { personStarted: true }],
    ["a webhook arrived", { trigger: "webhook" }],
    ["it never ran", { previous: undefined }],
    ["the last run failed", { previous: { status: "failed", finishedAt: START } }],
    ["the last run was missed", { previous: { status: "missed", finishedAt: START } }],
    ["a person wrote since", { messages: [line("new", { role: "user", at: START + 1 })] }],
    ["a teammate answered since", { messages: [line("answer", { at: START + 1 })] }],
  ] as const)("wakes when %s", (_name, change) => {
    expect(routineWakeGate({ ...quiet, ...change }).verdict).toBe("wake");
  });

  it("skips only on a confident no and wakes on anything else", async () => {
    const gate = routineWakeGate(quiet);
    const job = { name: "Chat digest", instructions: "Summarize new messages here." };
    expect((await settleRoutineGate(gate, job, async () => 0.02)).verdict).toBe("skip");
    expect((await settleRoutineGate(gate, job, async () => 0.3)).verdict).toBe("wake");
    expect((await settleRoutineGate(gate, job, async () => null)).verdict).toBe("wake");
    expect((await settleRoutineGate(gate, job, async () => { throw new Error("down"); })).verdict).toBe("wake");
    const ask = vi.fn(async () => 0);
    expect((await settleRoutineGate(gate, { ...job, instructions: "x".repeat(4_001) }, ask)).verdict).toBe("wake");
    expect((await settleRoutineGate({ verdict: "wake", rule: "first-run" }, job, ask)).rule).toBe("first-run");
    expect(ask).not.toHaveBeenCalled();
  });

  it("asks the decision service with the person's own key and fails open without one", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ answers: { answer: { type: "noul", noul: 0.01 } } })));
    const own = createDecider({ config: () => ({ decider: { enabled: true, key: "fixture-key" } }) as never, fetch: fetchImpl });
    const off = createDecider({ config: () => ({ decider: { enabled: false } }) as never, fetch: fetchImpl });
    const through = (decider: typeof own) => settleRoutineGate(routineWakeGate(quiet), { name: "Digest", instructions: WAKE_CASES[6]!.instructions }, async (state, question) => {
      const answer = await decider.yesNo("wakeGate", state, question);
      return answer.ok ? answer.answers.p : null;
    });
    expect((await through(off)).rule).toBe("no-decision");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await through(own)).verdict).toBe("skip");
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body)).state.job_name).toBe("Digest");
  });

  it("only names a would-skip for what the rule itself settles", () => {
    expect(shadowVerdict({ verdict: "skip", rule: "only-a-thank-you" })).toBe("would-skip");
    expect(shadowVerdict(routineWakeGate(quiet))).toBe("would-ask");
    expect(shadowVerdict({ verdict: "wake", rule: "first-run" })).toBe("woke");
  });
});

describe("letter wake gate", () => {
  it.each(["Thanks!", "ok", "Got it, thank you.", "Great, thanks 🙏", "Noted.", "You're welcome!"])("reads %j as only a thank-you", (text) => {
    expect(onlyAcknowledges(text)).toBe(true);
  });

  it.each(["done", "Thanks, the build failed.", "ok?", "Thanks! Can you also send the file?", "No", "Yes", "stop", "All good, but one test is red", ""])("treats %j as news", (text) => {
    expect(onlyAcknowledges(text)).toBe(false);
  });

  it("never skips what a person asked for or what wants a reply", () => {
    const thanks = { text: "Thanks!", wantsReply: false, personAsked: false };
    expect(letterWakeGate(thanks).verdict).toBe("skip");
    expect(letterWakeGate({ ...thanks, personAsked: true }).verdict).toBe("wake");
    expect(letterWakeGate({ ...thanks, wantsReply: true }).verdict).toBe("wake");
  });
});

describe("wake journal", () => {
  it("records what each wake produced without any message text", () => {
    const threads = new Map<string, WireMessage[]>([["t1", [line("old", { text: "earlier" })]], ["t2", []], ["t3", []]]);
    let at = START;
    const journal = createWakeJournal({ dir: wakeJournalDir(dir), messages: (threadId) => threads.get(threadId)!, now: () => at });
    journal.woke({ source: "job", botId: "b", threadId: "t1", rule: "result-waited-for" });
    threads.get("t1")!.push(line("prompt", { role: "user" }), line("answer", { text: "secret words" }));
    journal.settled("t1", true);
    journal.woke({ source: "routine", botId: "b", threadId: "t2", routineId: "r", trigger: "schedule" });
    threads.get("t2")!.push(line("row", { kind: "activity" }), line("empty", { text: "  " }));
    journal.settled("t2", true);
    at += 1_000;
    journal.woke({ source: "letter", botId: "b", threadId: "t3" });
    journal.settled("t3", false);
    journal.woke({ source: "helper-report", botId: "b", threadId: "t3" });
    journal.notStarted("t3");
    journal.skipped({ source: "routine", botId: "b", threadId: "t3", verdict: "skipped", rule: "nothing-to-check" });
    journal.settled("t3", true);
    expect(readWakeRows(dir).map((row) => [row.source, row.verdict, row.result])).toEqual([
      ["job", "woke", "something"],
      ["routine", "woke", "nothing"],
      ["letter", "woke", "failed"],
      ["helper-report", "woke", "not-started"],
      ["routine", "skipped", undefined],
    ]);
    expect(readFileSync(join(wakeJournalDir(dir), "2026-03.ndjson"), "utf8")).not.toContain("secret words");
  });
});

describe("tap labels", () => {
  it("keeps each approve and not now with its question and no secret", () => {
    const labels = createTapLabels({ dir: tapLabelsDir(dir), now: () => START });
    const card = { title: "Run a command?", subtitle: "curl -H 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456' https://files.example.test/a?signature=topsecretvalue", options: [], requestId: "r1", tool: "Bash" };
    labels.record("approve", line("m1", { kind: "options", card }), { botId: "b1", threadId: "t1" });
    labels.record("not-now", line("m2", { kind: "secret", secret: { label: "Weather key" } as never }), { botId: "b1", threadId: "t1" });
    labels.record("not-now", line("m3", { kind: "text" }));
    const rows = readTapLabels(dir);
    expect(rows.map((row) => [row.answer, row.kind])).toEqual([["approve", "approval"], ["not-now", "secret"]]);
    expect(rows[0]).toMatchObject({ tool: "Bash", botId: "b1", threadId: "t1" });
    expect(rows[0]!.question).toContain("Run a command?");
    expect(JSON.stringify(rows)).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
    expect(JSON.stringify(rows)).not.toContain("topsecretvalue");
    expect(rows[1]!.question).toBe("Weather key");
  });

  it("reads only approve and not now from a card", () => {
    const card = { title: "", subtitle: "", options: [] };
    expect(answerOnCard({ ...card, answered: "allow" })).toBe("approve");
    expect(answerOnCard({ ...card, answered: "deny" })).toBe("not-now");
    expect(answerOnCard({ ...card, dismissed: true })).toBe("not-now");
    expect(answerOnCard({ ...card, answered: "answer", dismissed: true })).toBeNull();
    expect(answerInWords("Not now")).toBe("not-now");
    expect(answerInWords(undefined)).toBeNull();
    expect(answerInWords("Start them again")).toBeNull();
  });

  it("keeps the not-woken note on a run card after the server forgot it skipped that run", () => {
    const run = { runId: "run", routineId: "r", routineName: "Digest", status: "completed" as const };
    const first = { ...run };
    expect(markNotWoken(first, true)).toBe(true);
    const again = { ...run };
    expect(markNotWoken(again, false, first)).toBe(true);
    expect(again).toEqual({ ...run, notWoken: true, summary: QUIET_RUN_NOTE });
    const ordinary = { ...run };
    expect(markNotWoken(ordinary, false, run)).toBe(false);
    expect(ordinary).toEqual(run);
  });
});
