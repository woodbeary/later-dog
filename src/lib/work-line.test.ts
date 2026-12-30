import { describe, expect, it } from "vitest";
import type { NativeActor, NativeRun } from "../../shared/native-runs";
import { helperNoteNow, sideJobCount, sideJobsGoing, workLine } from "./work-line";
import { LINE_WORDS, linePhrase, stepLinePhrase, type LineKind } from "./line-words";
import { en } from "@/locales";

const parent: NativeActor = { id: "parent", kind: "parent", label: "Juniper", state: "running", startedAt: 0 };

const run = (fields: Partial<NativeRun> = {}): NativeRun => ({
  id: "run-1", threadId: "t", turnId: "turn-1", provider: "fake", revision: 1, startedAt: 0, state: "running",
  observation: "live", actors: [parent], activityCount: 3, failureCount: 0, limitations: [],
  currentActivity: { id: "act-7", actorId: "parent", kind: "tool", label: "Bash", state: "running", startedAt: 1_000 },
  ...fields,
});

const command = (id: string) => ({ id, words: "pnpm build", startedAt: 0 });

describe("the working line under the last message", () => {
  it("says the same phrase the panel's live row and the sidebar take from the live step", () => {
    const live = run();
    const line = workLine({ working: true, run: live, sideJobs: 0, now: 2_000 });
    expect(line).toEqual({ kind: "step", stepId: "act-7", phrase: "Running a command", age: null, sideJobs: null });
  });

  it("keeps its phrase while the step id stays and changes it only with the step", () => {
    const first = workLine({ working: true, run: run(), sideJobs: 0, now: 2_000 });
    const later = workLine({ working: true, run: run({ lastActivityAt: 50_000 }), sideJobs: 0, now: 55_000 });
    expect(later?.kind === "step" && later.phrase).toBe(first?.kind === "step" && first.phrase);
    const next = workLine({ working: true, run: run({ currentActivity: { id: "act-8", actorId: "parent", kind: "tool", label: "Read", state: "running", startedAt: 60_000 } }), sideJobs: 0, now: 61_000 });
    expect(next).toMatchObject({ stepId: "act-8", phrase: "Reading files" });
  });

  it("adds the age only after a minute on the same step", () => {
    expect(workLine({ working: true, run: run(), sideJobs: 0, now: 60_999 })).toMatchObject({ age: null });
    expect(workLine({ working: true, run: run(), sideJobs: 0, now: 61_000 })).toMatchObject({ age: "for 1 min" });
    expect(workLine({ working: true, run: run(), sideJobs: 0, now: 181_000 })).toMatchObject({ age: "for 3 min" });
  });

  it("says the dog is writing back from the moment the home reports its reply, ahead of the run's own step", () => {
    const replying = { id: "reply:t:5000", kind: "replying" as const, startedAt: 5_000, lastActivityAt: 5_000 };
    const line = workLine({ working: true, run: run({ currentActivity: undefined }), step: replying, sideJobs: 0, now: 6_000 });
    expect(line).toEqual({ kind: "step", stepId: replying.id, phrase: "Typing", age: null, sideJobs: null });
    const other = { id: "s-1", kind: "editing" as const, startedAt: 0, lastActivityAt: 0 };
    expect(workLine({ working: true, run: run(), step: other, sideJobs: 0, now: 2_000 })).toMatchObject({ stepId: "act-7" });
  });

  it("falls back to the home's step when the chat has no live run", () => {
    const line = workLine({ working: true, step: { id: "s-1", kind: "editing", startedAt: 0, lastActivityAt: 0 }, sideJobs: 2, now: 1_000 });
    expect(line).toEqual({ kind: "step", stepId: "s-1", phrase: "Editing files", age: null, sideJobs: "2 side jobs" });
  });

  it("names a dog it asked only when that dog needs the person's answer, never just because it is working", () => {
    const line = workLine({ working: true, run: run(), work: { kind: "waiting-on-dog", dogs: [{ id: "otis", name: "Otis", ask: "Which photo?" }, { id: "pip", name: "Pip" }] }, sideJobs: 0, now: 0 });
    expect(line).toEqual({ kind: "helpers", text: "Otis needs your answer", needsYou: true, open: "otis" });
    const working = workLine({ working: true, work: { kind: "waiting-on-dog", dogs: [{ id: "b", name: "Biscuit" }, { id: "p", name: "Pip" }, { id: "o", name: "Otis" }] }, sideJobs: 0, now: 0 });
    expect(working).toBeNull();
  });

  it("says what holds the turn when the dog itself is waiting", () => {
    const waiting = run({ actors: [{ ...parent, state: "waiting" }], currentActivity: undefined });
    const words = en as Record<string, string>;
    expect(words["workLine.usage"]).toBe("Waiting for usage");
    expect(words["workLine.computer"]).toBe("Waiting for its computer");
    expect(words["workLine.files"]).toBe("Bringing this chat's files back");
    expect(words["workLine.retrying"]).toBe("Trying again");
    expect(words["workLine.sideJobs"]).toBe("Waiting on {sideJobs}");
    expect(workLine({ working: true, run: waiting, sideJobs: 2, now: 0 })).toEqual({ kind: "waiting", text: "Waiting on 2 side jobs" });
    expect(workLine({ working: true, work: { kind: "waiting-for-usage" }, sideJobs: 0, now: 0 })).toEqual({ kind: "waiting", text: "Waiting for usage" });
    expect(workLine({ working: true, work: { kind: "waiting-for-computer" }, sideJobs: 0, now: 0 })).toEqual({ kind: "waiting", text: "Waiting for its computer" });
    expect(workLine({ working: true, work: { kind: "waiting-for-files" }, sideJobs: 0, now: 0 })).toEqual({ kind: "waiting", text: "Bringing this chat's files back" });
    expect(workLine({ working: true, work: { kind: "retrying" }, sideJobs: 0, now: 0 })).toEqual({ kind: "waiting", text: "Trying again" });
  });

  it("shows nothing while the dog waits on a card, writes its answer, has stopped or is idle", () => {
    expect(workLine({ working: true, run: run(), work: { kind: "needs-you" }, sideJobs: 0, now: 0 })).toBeNull();
    expect(workLine({ working: true, run: run(), work: { kind: "stopped", cause: "you" }, sideJobs: 0, now: 0 })).toBeNull();
    expect(workLine({ working: false, run: run(), sideJobs: 0, now: 0 })).toBeNull();
    expect(workLine({ working: true, work: { kind: "idle" }, sideJobs: 0, now: 0 })).toBeNull();
  });

  it("says Thinking from the moment a message is sent until the home reports the turn, whatever the last turn left behind", () => {
    const stale = run({ currentActivity: { id: "act-old", actorId: "parent", kind: "tool", label: "Bash", state: "running", startedAt: 1_000 } });
    expect(workLine({ working: false, sent: true, sideJobs: 0, now: 2_000 })).toEqual({ kind: "step", stepId: null, phrase: "Thinking", age: null, sideJobs: null });
    expect(workLine({ working: false, sent: true, run: stale, work: { kind: "stopped", cause: "you" }, sideJobs: 2, helperNote: "old note", turnStartedAt: 0, now: 9_000_000 })).toMatchObject({ phrase: "Thinking", age: null, sideJobs: null });
    expect(workLine({ working: false, sent: true, work: { kind: "idle" }, sideJobs: 0, now: 2_000 })).toMatchObject({ phrase: LINE_WORDS.thinking });
  });

  it("says Thinking when the run has no current step, and names the kind of step the run is on", () => {
    expect(workLine({ working: true, run: run({ currentActivity: undefined }), sideJobs: 0, now: 2_000 })).toMatchObject({ phrase: "Thinking" });
    const on = (kind: NonNullable<NativeRun["currentActivity"]>["kind"], label: string) => workLine({ working: true, run: run({ currentActivity: { id: "act-9", actorId: "parent", kind, label, state: "running", startedAt: 1_000 } }), sideJobs: 0, now: 2_000 });
    expect(on("reasoning", "")).toMatchObject({ phrase: "Thinking" });
    expect(on("message", "")).toMatchObject({ phrase: "Typing" });
    expect(on("tool", "Write")).toMatchObject({ phrase: "Writing files" });
    expect(on("tool", "Edit")).toMatchObject({ phrase: "Editing files" });
    expect(on("tool", "Grep")).toMatchObject({ phrase: "Searching files" });
    expect(on("search", "web_search")).toMatchObject({ phrase: "Searching the web" });
    expect(on("search", "web_fetch")).toMatchObject({ phrase: "Reading a web page" });
    expect(on("tool", "screenshot")).toMatchObject({ phrase: "Looking at the screen" });
    expect(on("tool", "computer")).toMatchObject({ phrase: "Using its computer" });
    expect(on("tool", "ask_bot")).toMatchObject({ phrase: "Talking with other dogs" });
    expect(on("tool", "session_search")).toMatchObject({ phrase: "Looking through past chats" });
    expect(on("tool", "Task")).toMatchObject({ phrase: "Starting a helper" });
    expect(on("plan", "update_plan")).toMatchObject({ phrase: "Making a plan" });
    expect(on("compaction", "")).toMatchObject({ phrase: "Catching up on the chat" });
    expect(on("tool", "some_new_tool")).toMatchObject({ phrase: "Working" });
  });

  it("gives each kind of step one phrase, whatever the step's id", () => {
    const kinds = Object.keys(LINE_WORDS) as LineKind[];
    for (const kind of kinds) expect(linePhrase(kind)).toBe(LINE_WORDS[kind]);
    for (const kind of ["thinking", "replying", "reading", "writing", "editing", "running", "searching", "web", "page", "screen", "computer", "team", "working"] as const) {
      const phrases = new Set(["a", "run-1:tool-3", "codex:item:7", "reply:t:5", "x".repeat(40)].map(id => stepLinePhrase({ id, kind })));
      expect([...phrases]).toEqual([LINE_WORDS[kind]]);
      const lines = new Set(["s-1", "s-2", "s-3", "s-4"].map(id => workLine({ working: true, step: { id, kind, startedAt: 0, lastActivityAt: 0 }, sideJobs: 0, now: 1_000 })));
      expect([...lines].map(line => line?.kind === "step" && line.phrase)).toEqual([LINE_WORDS[kind], LINE_WORDS[kind], LINE_WORDS[kind], LINE_WORDS[kind]]);
    }
  });

  it("says Working with the turn's age while busy with no step, the helper's note when one runs, or the side jobs it waits on", () => {
    expect(workLine({ working: true, sideJobs: 0, now: 1_000 })).toEqual({ kind: "step", stepId: null, phrase: "Working", age: null, sideJobs: null });
    expect(workLine({ working: true, sideJobs: 0, turnStartedAt: 0, now: 125_000 })).toMatchObject({ phrase: "Working", age: "for 2 min" });
    expect(workLine({ working: true, sideJobs: 2, now: 1_000 })).toEqual({ kind: "waiting", text: "Waiting on 2 side jobs" });
    expect(workLine({ working: true, sideJobs: 2, helperNote: " Reading the logs ", now: 1_000 })).toEqual({ kind: "waiting", text: "Helper: Reading the logs" });
    const held = run({ actors: [{ ...parent, state: "waiting" }], currentActivity: undefined });
    expect(workLine({ working: true, run: held, sideJobs: 1, helperNote: "Checking the build", now: 0 })).toEqual({ kind: "waiting", text: "Helper: Checking the build" });
    expect(workLine({ working: false, sideJobs: 0, now: 1_000 })).toBeNull();
  });

  it("takes the newest note of a helper still running in a live run", () => {
    const helper = (id: string, over: Partial<NativeActor> = {}): NativeActor => ({ id, parentId: "parent", kind: "subagent", label: id, state: "running", startedAt: 0, background: true, ...over });
    expect(helperNoteNow([run({ actors: [parent, helper("a", { note: { text: "Older", at: 1 } }), helper("b", { note: { text: " Newer ", at: 2 } })] })])).toBe("Newer");
    expect(helperNoteNow([run({ actors: [parent, helper("a", { state: "done", note: { text: "Finished", at: 1 } })] })])).toBeNull();
    expect(helperNoteNow([run({ observation: "complete", actors: [parent, helper("a", { note: { text: "Old run", at: 1 } })] })])).toBeNull();
    expect(helperNoteNow([run({ actors: [parent, helper("a", { note: { text: "   ", at: 1 } })] })])).toBeNull();
    expect(helperNoteNow([run({ actors: [parent, helper("a", { background: false, note: { text: "Inline", at: 1 } })] })])).toBeNull();
  });

  it("counts running background work and background computer jobs as side jobs", () => {
    const background: NativeActor = { id: "bg", parentId: "parent", kind: "task", label: "Check", state: "running", startedAt: 0, background: true };
    const done: NativeActor = { ...background, id: "bg2", state: "done" };
    expect(sideJobCount(run({ actors: [parent, background, done] }), [command("job-1")])).toBe(2);
    expect(sideJobCount(undefined, undefined)).toBe(0);
  });

  it("counts the helpers of the dog's newest run and every command still on its computer", () => {
    const helper: NativeActor = { id: "bg", parentId: "parent", kind: "task", label: "Check", state: "running", startedAt: 0, background: true };
    const older = run({ id: "run-1", botId: "juniper", actors: [parent, helper, { ...helper, id: "bg2" }] });
    const newer = run({ id: "run-2", botId: "juniper", actors: [parent, helper] });
    const other = run({ id: "run-3", botId: "otis", actors: [parent] });
    expect(sideJobsGoing([other, newer, older], "juniper", [command("job-1"), command("job-2")])).toBe(3);
    expect(sideJobsGoing([other, newer, older], "juniper", undefined)).toBe(1);
    expect(sideJobsGoing([], "juniper", [command("job-1")])).toBe(1);
  });
});
