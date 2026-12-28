import { describe, expect, it } from "vitest";

import { SAME_ANSWER_LIMIT, SAME_ANSWER_NUDGE, SameAnswerLoop, sameAnswerLine, sameAnswerNote } from "./same-answer-loop.ts";
import { toolAnswer } from "./tool-answer.ts";

let ids = 0;
function run(loop: SameAnswerLoop, threadId: string, args: string, output: string | undefined, ok = true, shown?: string) {
  const itemId = `item-${++ids}`;
  loop.started(threadId, { itemId, tool: "Bash", args, shown });
  return loop.completed(threadId, { itemId, ok, ...toolAnswer(output) });
}

const picture = (data: string) => [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data } }];
function look(loop: SameAnswerLoop, threadId: string, data: string) {
  const itemId = `item-${++ids}`;
  loop.started(threadId, { itemId, tool: "Read", args: JSON.stringify({ file_path: "/work/img/n.jpg" }, null, 2), shown: "Read" });
  return loop.completed(threadId, { itemId, ok: true, ...toolAnswer(picture(data)) });
}

describe("SameAnswerLoop", () => {
  it("ends a turn once the same call has given the same answer ten times", () => {
    const loop = new SameAnswerLoop();
    const results = Array.from({ length: SAME_ANSWER_LIMIT }, () => run(loop, "t1", '{"command":"gh auth status"}', "You are not logged in", false, "gh auth status"));
    expect(results.flatMap((result, index) => (result ? [[index + 1, result.step]] : []))).toEqual([[SAME_ANSWER_NUDGE, "nudge"], [SAME_ANSWER_LIMIT, "stop"]]);
    expect(results.at(-1)).toEqual({ call: "gh auth status", times: SAME_ANSWER_LIMIT, step: "stop" });
    expect(run(loop, "t1", '{"command":"gh auth status"}', "You are not logged in", false)).toBeUndefined();
  });

  it("sees a new picture under the same file name as a new answer, though both preview alike", () => {
    const loop = new SameAnswerLoop();
    expect(toolAnswer(picture("AAAA")).output).toBe(toolAnswer(picture("BBBB")).output);
    for (let i = 0; i < 30; i++) expect(look(loop, "t1", `frame-${i}`)).toBeUndefined();
  });

  it("names the file when the same picture keeps coming back", () => {
    const loop = new SameAnswerLoop({ limit: 3 });
    look(loop, "t1", "AAAA");
    look(loop, "t1", "AAAA");
    expect(look(loop, "t1", "AAAA")).toEqual({ call: "Read n.jpg", times: 3, step: "stop" });
  });

  it("leaves a dog alone while it keeps trying new things between identical checks", () => {
    const loop = new SameAnswerLoop();
    for (let i = 0; i < 30; i++) {
      expect(run(loop, "t1", `{"command":"edit ${i}"}`, "updated")).toBeUndefined();
      expect(run(loop, "t1", '{"command":"pnpm typecheck"}', "exit 0")).toBeUndefined();
    }
  });

  it("starts over when another call it already made answers differently", () => {
    const loop = new SameAnswerLoop({ limit: 3 });
    for (const clock of ["1", "2", "3", "4", "5", "6"]) {
      expect(run(loop, "t1", '{"command":"date"}', clock)).toBeUndefined();
      expect(run(loop, "t1", '{"command":"gh run view 7"}', "queued")).toBeUndefined();
    }
  });

  it("writes the dog a note that stays one bracketed harness note", () => {
    const note = sameAnswerNote({ call: "rg '[a]'\nmore", times: 6, step: "nudge" });
    expect(note.startsWith("[later.dog note, not typed by the person: ")).toBe(true);
    expect(note.indexOf("]")).toBe(note.length - 1);
    expect(note).not.toContain("\n");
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
    expect(run(loop, "t2", '{"command":"ls"}', "a b")).toEqual({ call: "Bash", times: 3, step: "stop" });
  });

  it("treats a failed answer and a successful one with the same text as different", () => {
    const loop = new SameAnswerLoop({ limit: 3 });
    run(loop, "t1", '{"command":"make"}', "done", true);
    run(loop, "t1", '{"command":"make"}', "done", false);
    expect(run(loop, "t1", '{"command":"make"}', "done", false)).toBeUndefined();
    expect(run(loop, "t1", '{"command":"make"}', "done", false)).toEqual({ call: "Bash", times: 3, step: "stop" });
  });

  it("counts a call's answers across other calls in between, like a wait between checks", () => {
    const loop = new SameAnswerLoop({ limit: 3 });
    run(loop, "t1", '{"command":"wrangler whoami"}', "Not logged in");
    run(loop, "t1", '{"command":"sleep 5"}', "slept");
    run(loop, "t1", '{"command":"wrangler whoami"}', "Not logged in");
    run(loop, "t1", '{"command":"sleep 5"}', "slept");
    expect(run(loop, "t1", '{"command":"wrangler whoami"}', "Not logged in", true, "wrangler whoami")).toEqual({ call: "wrangler whoami", times: 3, step: "stop" });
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
    expect(sameAnswerLine("Patch", { call: "gh auth status", times: 10, step: "stop" })).toBe(
      "Patch stopped: it ran gh auth status 10 times and got the same answer every time, with nothing new in between. Reply when it should try again or do something else.",
    );
    expect(sameAnswerLine(undefined, { call: "x".repeat(100), times: 10, step: "stop" })).toMatch(new RegExp(`^The dog stopped: it ran ${"x".repeat(80)}… 10 times`));
  });
});
