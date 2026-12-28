import { describe, expect, it } from "vitest";

import { toolDetailPreview } from "../tool-summary.ts";
import { SAME_ANSWER_LIMIT, SAME_ANSWER_NUDGE, SameAnswerLoop, sameAnswerLine, sameAnswerNote } from "./same-answer-loop.ts";
import type { SameAnswerLoopFound } from "./same-answer-loop.ts";
import { toolAnswer, toolInputDigest } from "./tool-answer.ts";

let ids = 0;
function run(loop: SameAnswerLoop, threadId: string, args: string, output: string | undefined, ok = true, shown?: string) {
  const itemId = `item-${++ids}`;
  loop.started(threadId, { itemId, tool: "Bash", args, shown });
  return loop.completed(threadId, { itemId, ok, ...toolAnswer(output) });
}

function call(loop: SameAnswerLoop, tool: string, input: Record<string, unknown>, output: unknown, said?: unknown) {
  const itemId = `item-${++ids}`;
  const args = toolDetailPreview(input);
  const note = loop.started("t1", { itemId, tool, args, inputDigest: toolInputDigest(input, tool), shown: tool });
  return { note, stop: loop.completed("t1", { itemId, ok: true, ...toolAnswer(output, said) }) };
}

const stops = (results: Array<{ stop?: SameAnswerLoopFound }>) => results.flatMap((result) => (result.stop ? [result.stop] : []));
const times = (count: number, step: (index: number) => { note?: SameAnswerLoopFound; stop?: SameAnswerLoopFound }) => Array.from({ length: count }, (_, index) => step(index));
const picture = (data: string) => [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data } }];

describe("SameAnswerLoop", () => {
  it("ends a turn once the same call has given the same answer ten times, after telling the dog at six", () => {
    const loop = new SameAnswerLoop();
    const results = times(SAME_ANSWER_LIMIT + 2, () => call(loop, "Bash", { command: "gh auth status" }, "You are not logged in"));
    expect(results.flatMap((result, index) => (result.note ? [[index + 1, result.note.times]] : []))).toEqual([[SAME_ANSWER_NUDGE + 1, SAME_ANSWER_NUDGE]]);
    expect(results.flatMap((result, index) => (result.stop ? [[index + 1, result.stop.times]] : []))).toEqual([[SAME_ANSWER_LIMIT, SAME_ANSWER_LIMIT]]);
  });

  it("keeps polling a build whose answer changes, however many times it asks", () => {
    const loop = new SameAnswerLoop();
    for (let i = 0; i < 60; i++) {
      expect(run(loop, "t1", '{"command":"gh run view 42"}', `in progress, step ${Math.floor(i / 3)} of 20`)).toBeUndefined();
    }
  });

  it("does not count calls with different arguments, different threads, or no answer", () => {
    const loop = new SameAnswerLoop({ limit: 3 });
    for (let i = 0; i < 5; i++) expect(run(loop, "t1", `{"command":"cat part-${i}.txt"}`, "same text")).toBeUndefined();
    for (let i = 0; i < 2; i++) run(loop, "t1", '{"command":"ls"}', "a b");
    for (let i = 0; i < 2; i++) run(loop, "t2", '{"command":"ls"}', "a b");
    expect(run(loop, "t1", '{"command":"ls"}', undefined)).toBeUndefined();
    expect(run(loop, "t1", '{"command":"ls"}', "a b")).toBeUndefined();
    expect(run(loop, "t2", '{"command":"ls"}', "a b")).toEqual({ call: "Bash", times: 3 });
  });

  it("treats a failed answer and a successful one with the same text as different", () => {
    const loop = new SameAnswerLoop({ limit: 3 });
    run(loop, "t1", '{"command":"make"}', "done", true);
    run(loop, "t1", '{"command":"make"}', "done", false);
    expect(run(loop, "t1", '{"command":"make"}', "done", false)).toBeUndefined();
    expect(run(loop, "t1", '{"command":"make"}', "done", false)).toEqual({ call: "Bash", times: 3 });
  });

  it("counts a call's answers across bare waits, in any shell", () => {
    for (const wait of ['{"command":"sleep 5"}', '{"command":"/bin/zsh -lc \'sleep 30\'","cwd":"/work"}', '{"command":"bash -c \\"sleep 2m\\""}']) {
      const loop = new SameAnswerLoop({ limit: 3 });
      run(loop, "t1", '{"command":"wrangler whoami"}', "Not logged in");
      run(loop, "t1", wait, "slept");
      run(loop, "t1", '{"command":"wrangler whoami"}', "Not logged in");
      run(loop, "t1", wait, "slept");
      expect(run(loop, "t1", '{"command":"wrangler whoami"}', "Not logged in", true, "wrangler whoami")).toEqual({ call: "wrangler whoami", times: 3 });
    }
  });

  it("never counts waiting longer on a run that is still going, and takes its new output as news", () => {
    const loop = new SameAnswerLoop();
    expect(stops(times(30, () => call(loop, "mcp__agents__run_on_computer", { run_id: "r1" }, "still running")))).toEqual([]);
    expect(stops(times(40, (i) => (i % 2 ? call(loop, "mcp__agents__run_on_computer", { run_id: "r1" }, `deploy step ${i}`) : call(loop, "Bash", { command: "curl -s https://site.example/health" }, "503"))))).toEqual([]);
  });

  it("sees a new picture under the same file name as a new answer, though both preview alike", () => {
    const loop = new SameAnswerLoop();
    expect(toolAnswer(picture("AAAA")).output).toBe(toolAnswer(picture("BBBB")).output);
    expect(stops(times(30, (i) => call(loop, "Read", { file_path: "/work/img/n.jpg" }, picture(`frame-${i}`))))).toEqual([]);
  });

  it("names the file when the same picture keeps coming back", () => {
    const loop = new SameAnswerLoop({ limit: 3 });
    expect(stops(times(3, () => call(loop, "Read", { file_path: "/work/img/n.jpg" }, picture("AAAA"))))).toEqual([{ call: "Read n.jpg", times: 3 }]);
  });

  it("tells calls apart by their whole input when their previews are alike", () => {
    const loop = new SameAnswerLoop({ limit: 3 });
    const keys = ["Tab", "Enter", "Escape", "Down", "Up"];
    expect(stops(keys.map((key) => call(loop, "press_key", { key }, "ok")))).toEqual([]);
    const long = "x".repeat(7_000);
    expect(stops(times(5, (i) => call(loop, "Write", { content: `${long}${i}` }, "written")))).toEqual([]);
  });

  it("keeps a command the same call however it is described", () => {
    const loop = new SameAnswerLoop();
    const found = stops(times(SAME_ANSWER_LIMIT, (i) => call(loop, "Bash", { command: "gh auth status", description: `Check sign-in, try ${i}` }, "no")));
    expect(found).toHaveLength(1);
  });

  it("reads a description as part of the call for any tool that is not a shell", () => {
    const loop = new SameAnswerLoop();
    expect(stops(times(30, (i) => call(loop, "mcp__board__tasks", { command: "add", description: `item ${i}` }, "Added")))).toEqual([]);
  });

  it("keeps ids that are part of the answer apart", () => {
    const loop = new SameAnswerLoop();
    expect(stops(times(30, (i) => call(loop, "Bash", { command: "tail -n 1 worker.log" }, `Processed job with ID: ${1041 + i}`)))).toEqual([]);
    expect(stops(times(30, (i) => call(loop, "Bash", { command: "ls -t tasks" }, `tasks/job-${i}.output`)))).toEqual([]);
  });

  it("leaves a dog alone while it keeps trying new things between identical checks", () => {
    const loop = new SameAnswerLoop();
    for (let i = 0; i < 30; i++) {
      expect(call(loop, "Edit", { file_path: "a.ts", new_string: `${i}` }, "updated").stop).toBeUndefined();
      expect(call(loop, "Bash", { command: "pnpm typecheck" }, "exit 0").stop).toBeUndefined();
    }
  });

  it("takes a new answer from a call with no arguments as news, and never counts such a call", () => {
    const loop = new SameAnswerLoop();
    expect(stops(times(30, (i) => (i % 2 ? call(loop, "screenshot", {}, picture(`page-${i}`)) : call(loop, "click", { x: 900, y: 700 }, "clicked"))))).toEqual([]);
    expect(stops(times(30, () => call(loop, "get_next", {}, "nothing")))).toEqual([]);
  });

  it("takes a new call that gives no answer as news", () => {
    const loop = new SameAnswerLoop();
    for (let i = 0; i < 30; i++) {
      expect(call(loop, "Edit", { new_string: `${i}` }, undefined).stop).toBeUndefined();
      expect(call(loop, "Bash", { command: "pnpm test" }, "passed").stop).toBeUndefined();
    }
  });

  it("starts over when another call it already made answers differently", () => {
    const loop = new SameAnswerLoop({ limit: 3 });
    for (const clock of ["1", "2", "3", "4", "5", "6"]) {
      expect(run(loop, "t1", '{"command":"date"}', clock)).toBeUndefined();
      expect(run(loop, "t1", '{"command":"gh run view 7"}', "queued")).toBeUndefined();
    }
  });

  it("is not fooled by ids, temp paths and timings that differ on every run", () => {
    const answers = [
      (i: number) => `Command did not complete within its 600s timeout and was moved to the background (ID: bg${i}x). Output is being written to: /tmp/s/tasks/bg${i}x.output`,
      (i: number) => `Command running in background with ID: bq${i}z. Output is being written to: /tmp/s/tasks/bq${i}z.output.`,
      (i: number) => `[Showing lines 1-2 of 9. Full output: /var/folders/t/pi-bash-${String(i).padStart(16, "0")}.log]`,
      (i: number) => `Nothing changed on screen in 1.${i % 2 ? 6 : 7} s`,
    ];
    for (const answer of answers) {
      const loop = new SameAnswerLoop();
      expect(stops(times(SAME_ANSWER_LIMIT, (i) => call(loop, "Bash", { command: "gh auth login" }, answer(i))))).toHaveLength(1);
    }
  });

  it("sends the note with the next call, and tells the dog again in a later stretch of repeats", () => {
    const loop = new SameAnswerLoop();
    const check = () => call(loop, "Bash", { command: "gh auth status" }, "no");
    times(SAME_ANSWER_NUDGE, check);
    expect(call(loop, "Read", { file_path: "notes.md" }, "a plan").note).toBeDefined();
    times(SAME_ANSWER_NUDGE, check);
    expect(check().note).toEqual({ call: "Bash", times: SAME_ANSWER_NUDGE });
  });

  it("drops a note when news arrives before the dog's next call", () => {
    const loop = new SameAnswerLoop({ limit: 4, nudge: 2 });
    const start = (itemId: string, args: string) => loop.started("t1", { itemId, tool: "Bash", args });
    const done = (itemId: string, answerDigest: string) => loop.completed("t1", { itemId, ok: true, answerDigest });
    start("a", "status");
    done("a", "no");
    start("b", "date");
    start("c", "status");
    done("c", "no");
    done("b", "noon");
    expect(start("d", "status")).toBeUndefined();
  });

  it("forgets a thread when its turn settles and ignores results it never saw start", () => {
    const loop = new SameAnswerLoop({ limit: 2 });
    run(loop, "t1", '{"command":"ls"}', "a");
    loop.settle("t1");
    expect(run(loop, "t1", '{"command":"ls"}', "a")).toBeUndefined();
    expect(loop.completed("t1", { itemId: "never-started", ok: true, answerDigest: "a" })).toBeUndefined();
    loop.started("t1", { tool: "Bash", args: "ls" });
    expect(loop.completed("t1", { ok: true, answerDigest: "a" })).toBeUndefined();
  });

  it("rejects a limit that would end a turn on its first call", () => {
    expect(() => new SameAnswerLoop({ limit: 1 })).toThrow(/at least 2/);
  });
});

describe("sameAnswerLine", () => {
  it("says plainly what the dog ran and why it was stopped", () => {
    expect(sameAnswerLine("Patch", { call: "gh auth status", times: 10 })).toBe(
      "Patch stopped: it ran gh auth status 10 times and got the same answer every time, with nothing new in between. Reply when it should try again or do something else.",
    );
    expect(sameAnswerLine(undefined, { call: "x".repeat(100), times: 10 })).toMatch(new RegExp(`^The dog stopped: it ran ${"x".repeat(80)}… 10 times`));
  });

  it("writes the dog a note that stays one bracketed harness note", () => {
    const note = sameAnswerNote({ call: "rg '[a]'\nmore", times: 6 });
    expect(note.startsWith("[later.dog note, not typed by the person: ")).toBe(true);
    expect(note.indexOf("]")).toBe(note.length - 1);
    expect(note).not.toContain("\n");
  });
});
