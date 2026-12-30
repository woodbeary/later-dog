import { describe, expect, it } from "vitest";
import type { NativeActivity, NativeActor, NativeRun } from "../../shared/native-runs";
import type { CloudTaskSummary } from "../../shared/cloud-task";
import { helperRows, panelTitle, sideJobCards, sideJobSteps, stepDetail, stepRows, todoRows } from "./work-panel-model";
import { sideJobsGoing } from "./work-line";

const at = (h: number, m: number) => new Date(2026, 10, 17, h, m).getTime();
const NOW = at(9, 41);
const main: NativeActor = { id: "parent", kind: "parent", label: "Juniper", state: "running", startedAt: at(9, 24) } as NativeActor;
const run = (over: Partial<NativeRun> = {}): NativeRun => ({ id: "r1", botId: "b1", threadId: "t1", turnId: "u1", provider: "claudeAgent", revision: 1, startedAt: at(9, 24), state: "running", observation: "live", actors: [main], activityCount: 4, failureCount: 0, limitations: [], nativeActivity: true, ...over });
const act = (id: string, label: string, h: number, m: number, over: Partial<NativeActivity> = {}): NativeActivity => ({ id, actorId: "parent", kind: "tool", label, state: "done", startedAt: at(h, m), endedAt: at(h, m) + 30_000, ...over });

describe("steps", () => {
  const activities = [
    act("a1", "Read", 9, 25, { subject: "order form" }),
    act("a2", "Grep", 9, 25, { subject: "pickup", startedAt: at(9, 25) + 10_000 }),
    act("a3", "Bash", 9, 31, { subject: "Run the order form tests", state: "failed" }),
    act("a4", "Edit", 9, 38, { subject: "order form" }),
    act("a5", "TodoWrite", 9, 39),
    act("a6", "", 9, 39, { kind: "reasoning" }),
    act("a7", "", 9, 39, { kind: "message" }),
    act("a8", "Bash", 9, 38, { subject: "Run the order form tests", state: "running", startedAt: at(9, 38) }),
  ];
  const live = run({ currentActivity: { id: "a8", actorId: "parent", kind: "tool", label: "Bash", state: "running", startedAt: at(9, 38) }, lastActivityAt: at(9, 40) });

  it("lists the live step first, then finished steps newest first, leaving out plans, words and thoughts", () => {
    const { rows } = stepRows(live, activities, NOW);
    expect(rows.map(row => row.label)).toEqual(["Running a command", "Changed the order form", "Ran the order form tests", "Searched for “pickup”", "Read the order form"]);
    expect(rows.map(row => row.glyph)).toEqual(["spinner", "pencil", "play", "magnifier", "page"]);
  });

  it("shows the dog writing back as the live step, the same words as the working line, once the home reports its reply", () => {
    const replying = { id: "reply:t1:9", kind: "replying" as const, startedAt: at(9, 40), lastActivityAt: at(9, 40) };
    const thinking = run({ lastActivityAt: at(9, 40) });
    const { rows } = stepRows(thinking, activities, NOW, replying);
    expect(rows[0]).toMatchObject({ id: replying.id, label: "Typing", glyph: "spinner", live: true, time: "for 1 min" });
    expect(stepRows(live, activities, NOW, null).rows[0]!.id).toBe("a8");
  });

  it("times the live step now, then for 3 min, and finished ones by the clock", () => {
    expect(stepRows(live, activities, at(9, 38) + 20_000).rows[0]!.time).toBe("now");
    expect(stepRows(live, activities, NOW).rows[0]!.time).toBe("for 3 min");
    expect(stepRows(live, activities, NOW).rows[1]!.time).toBe("9:38");
  });

  it("marks a failed step and gives it the danger glyph", () => {
    const failed = stepRows(live, activities, NOW).rows.find(row => row.id === "a3")!;
    expect(failed.failed).toBe(true);
  });

  it("falls back to the kind's own words when a step has no subject, and never shows a tool name, count or path", () => {
    const { rows } = stepRows(run({ observation: "complete", state: "done" }), [act("b1", "Bash", 9, 30), act("b2", "mcp__agents__run_on_computer", 9, 31), act("b3", "Edit", 9, 32)], NOW);
    expect(rows.map(row => row.label)).toEqual(["Changed a file", "Ran a command on its computer", "Ran a command"]);
    for (const row of rows) expect(row.label).not.toMatch(/Bash|Edit|mcp__|run_on_computer|\d+ (?:steps|tokens)|\//);
  });

  it("folds neighbouring steps that say the same thing into one row that holds the oldest one's place and time", () => {
    const steps = [act("c1", "Bash", 9, 30), act("c2", "Bash", 9, 31), act("c3", "Bash", 9, 32), act("c4", "Edit", 9, 33, { subject: "menu" }), act("c5", "mcp__computer__screenshot", 9, 34), act("c6", "mcp__computer__click", 9, 35)];
    const { rows } = stepRows(run({ observation: "complete", state: "done" }), steps, NOW);
    expect(rows.map(row => [row.id, row.label, row.time, row.stepIds])).toEqual([
      ["c5", "Used the computer twice", "9:34", ["c6", "c5"]],
      ["c4", "Changed the menu", "9:33", ["c4"]],
      ["c1", "Ran 3 commands", "9:30", ["c3", "c2", "c1"]],
    ]);
    const more = stepRows(run({ observation: "complete", state: "done" }), [...steps.slice(0, 3), act("c0", "Bash", 9, 29)], NOW).rows;
    expect(more.map(row => [row.id, row.label])).toEqual([["c0", "Ran 4 commands"]]);
  });

  it("folds across steps the details leave out, and keeps steps apart around a note", () => {
    const steps = [act("d1", "Bash", 9, 30), act("d2", "ToolSearch", 9, 31), act("d3", "TodoWrite", 9, 31), act("d4", "Bash", 9, 32), act("d5", "Bash", 9, 34)];
    const note = { id: "n1", title: "Left the dev server running", text: "It is still running.", at: at(9, 33) };
    const { rows } = stepRows(run({ observation: "complete", state: "done" }), steps, NOW, null, [note]);
    expect(rows.map(row => [row.id, row.label])).toEqual([["d5", "Ran a command"], ["n1", "Left the dev server running"], ["d1", "Ran 2 commands"]]);
  });

  it("says when a step ran on the person's Mac, and never folds it in with the dog's own", () => {
    const steps = [act("m1", "mcp__agents__shared_computer", 9, 30, { outcome: "computer" }), act("m2", "mcp__agents__shared_computer", 9, 31, { outcome: "computer" }), act("m3", "mcp__agents__run_on_computer", 9, 32, { outcome: "command", onMac: true }), act("m4", "Bash", 9, 33)];
    const { rows } = stepRows(run({ observation: "complete", state: "done" }), steps, NOW);
    expect(rows.map(row => row.label)).toEqual(["Ran a command", "Ran a command on your Mac", "Used your Mac twice"]);
  });

  it("says earlier steps aren't kept when the run was trimmed", () => {
    expect(stepRows(run({ truncated: true }), activities, NOW).trimmed).toBe(true);
    expect(stepRows(live, activities, NOW).trimmed).toBe(false);
  });

  it("leaves a helper's own steps out of its dog's list", () => {
    const { rows } = stepRows(live, [...activities, act("p1", "Edit", 9, 40, { actorId: "puppy-1", subject: "menu" })], NOW);
    expect(rows.some(row => row.id === "p1")).toBe(false);
  });
});

describe("the to-do list", () => {
  const plan = { updatedAt: 1, items: [
    { text: "Add a pickup time field", status: "done" as const },
    { text: "Check the form on a small phone", status: "in_progress" as const },
    { text: "Tell you what changed", status: "pending" as const },
  ] };
  it("marks done, current and next, with a spinner only while the dog works", () => {
    expect(todoRows(plan, true).map(row => row.mark)).toEqual(["done", "working", "next"]);
    expect(todoRows(plan, false).map(row => row.mark)).toEqual(["done", "current", "next"]);
    expect(todoRows(null, true)).toEqual([]);
  });

  it("leaves out a plan from an earlier turn while the dog works on a new ask, and shows it again once the dog updates it or rests", () => {
    const earlier = { ...plan, updatedAt: at(8, 0) };
    expect(todoRows(earlier, true, at(9, 30))).toEqual([]);
    expect(todoRows(earlier, false, at(9, 30)).map(row => row.mark)).toEqual(["done", "current", "next"]);
    expect(todoRows({ ...plan, updatedAt: at(9, 31) }, true, at(9, 30)).map(row => row.mark)).toEqual(["done", "working", "next"]);
    expect(todoRows(earlier, true, null).map(row => row.mark)).toEqual(["done", "working", "next"]);
  });
});

describe("dogs helping", () => {
  it("shows each helping dog's phrase with its age after a minute, or that it needs an answer", () => {
    const rows = helperRows([
      { botId: "o", name: "Otis", state: "running", step: { id: "s1", kind: "reading", startedAt: NOW - 2 * 60_000, lastActivityAt: NOW } },
      { botId: "w", name: "Wren", state: "running", step: { id: "s2", kind: "running", startedAt: NOW - 20_000, lastActivityAt: NOW } },
      { botId: "p", name: "Pip", state: "needsYou" },
    ], NOW);
    expect(rows.map(row => row.phrase)).toEqual(["Reading files · for 2 min", "Running a command", "Needs your answer"]);
    expect(rows[2]!.needsYou).toBe(true);
  });
});

describe("side jobs", () => {
  const puppy: NativeActor = { id: "puppy-1", parentId: "parent", kind: "subagent", label: "Checking the order form on three phone sizes", state: "running", startedAt: NOW - 4 * 60_000, lastActivityAt: NOW - 10_000, background: true } as NativeActor;
  const job = { id: "j1", title: "Keeping the order form open to look at it", state: "running", startedAt: new Date(NOW - 6 * 60_000).toISOString(), updatedAt: new Date(NOW - 60_000).toISOString(), stoppable: true } as unknown as CloudTaskSummary;
  it("lists running background work with how long it has gone and when it last moved, and only coding jobs can stop", () => {
    const cards = sideJobCards(run({ actors: [main, puppy] }), [job], NOW);
    expect(cards.running.map(card => [card.title, card.meta, card.canStop])).toEqual([
      ["Keeping the order form open to look at it", "Going for 6 min · last moved 1 min ago", true],
      ["Checking the order form on three phone sizes", "Going for 4 min · last moved just now", false],
    ]);
  });
  it("counts a background task as a side job even when the engine could not say which actor started it", () => {
    const orphan = { ...puppy, id: "task-1", kind: "task", parentId: undefined, label: "Watching the build" } as NativeActor;
    expect(sideJobCards(run({ actors: [main, orphan] }), [], NOW).running.map(card => card.title)).toEqual(["Watching the build"]);
    expect(stepRows(run({ actors: [main, orphan] }), [act("o1", "Edit", 9, 40, { actorId: "task-1", subject: "menu" })], NOW).rows.some(row => row.id === "o1")).toBe(false);
  });

  it("shows a running helper's latest progress note and its age instead of the bare timing", () => {
    const noted = { ...puppy, note: { text: "40 searches in 52 s", at: NOW - 3 * 60_000 } };
    expect(sideJobCards(run({ actors: [main, noted] }), [], NOW).running[0]!.meta).toBe("40 searches in 52 s · 3 min ago");
    expect(sideJobCards(run({ actors: [main, { ...noted, state: "done", endedAt: NOW }] }), [], NOW).finished[0]!.meta).not.toContain("40 searches");
  });

  it("says just started under a minute", () => {
    const fresh = { ...puppy, startedAt: NOW - 20_000 };
    expect(sideJobCards(run({ actors: [main, fresh] }), [], NOW).running[0]!.meta).toBe("Just started");
  });
});

describe("one step and the titles", () => {
  it("names what went in by the step's kind, and what came back", () => {
    expect(stepDetail(act("x", "Bash", 9, 30, { input: "pnpm test", output: "ok" })).inputLabel).toBe("What it ran");
    expect(stepDetail(act("x", "Read", 9, 30)).inputLabel).toBe("What it read");
    expect(stepDetail(act("x", "Edit", 9, 30)).inputLabel).toBe("What it changed");
    expect(stepDetail(act("x", "Write", 9, 30)).inputLabel).toBe("What it wrote");
    expect(stepDetail(act("x", "Grep", 9, 30)).inputLabel).toBe("What it looked for");
    expect(stepDetail(act("x", "Task", 9, 30)).inputLabel).toBe("What it asked");
    expect(stepDetail(act("x", "mystery", 9, 30)).inputLabel).toBe("What it sent");
    expect(stepDetail(act("x", "Bash", 9, 30)).outputLabel).toBe("What came back");
  });
  it("titles the page by what the dog is doing, did, or the page's own name", () => {
    expect(panelTitle({ kind: "work", threadId: "t1" }, "Juniper")).toBe("What Juniper is doing");
    expect(panelTitle({ kind: "work", threadId: "t1", runId: "r1" }, "Juniper")).toBe("What Juniper did");
    expect(panelTitle({ kind: "side-jobs", threadId: "t1" }, "Juniper")).toBe("Side jobs");
  });
});

describe("finished side jobs", () => {
  it("never says a finished job is still going", () => {
    const done = { id: "j2", title: "Built the preview", state: "ready", changes: { files: 0, additions: 0, deletions: 0 }, startedAt: new Date(NOW - 46 * 60_000).toISOString(), updatedAt: new Date(NOW - 40 * 60_000).toISOString(), finishedAt: new Date(NOW - 40 * 60_000).toISOString(), stoppable: false } as unknown as CloudTaskSummary;
    const card = sideJobCards(run(), [done], NOW).finished[0]!;
    expect(card.meta).not.toMatch(/Going/);
    expect(card.meta).toBe("Done · 40 min ago");
  });
  it("does not list a job that stopped without an end time as still running", () => {
    const ended = (state: string) => ({ id: state, title: state, state, createdAt: new Date(NOW - 2 * 3_600_000).toISOString(), updatedAt: new Date(NOW - 2 * 3_600_000 + 60_000).toISOString(), stoppable: false }) as unknown as CloudTaskSummary;
    const cards = sideJobCards(run(), [ended("cancelled"), ended("needs_attention"), ended("submission_unknown")], NOW);
    expect(cards.running).toEqual([]);
    expect(cards.finished.map(card => card.title).sort()).toEqual(["cancelled", "needs_attention", "submission_unknown"]);
  });
  it("times a finished job by when it ended, not by a later change to it", () => {
    const built = (id: string, endedAt: number) => ({ id, title: id, state: "ready", changes: { files: 0, additions: 0, deletions: 0 }, startedAt: new Date(endedAt - 60_000).toISOString(), finishedAt: new Date(endedAt).toISOString(), updatedAt: new Date(NOW).toISOString(), stoppable: false }) as unknown as CloudTaskSummary;
    const cards = sideJobCards(run(), [built("this morning", NOW - 3 * 3_600_000), built("yesterday", NOW - 24 * 3_600_000)], NOW).finished;
    expect(cards.map(card => [card.title, card.meta])).toEqual([["this morning", "Done · 3 hr ago"]]);
  });
  it("says on each finished row how it ended and how long ago", () => {
    const helper = (id: string, state: NativeActor["state"], minute: number) => ({ id, parentId: "parent", kind: "subagent", label: id, state, startedAt: at(9, 0), lastActivityAt: at(9, minute), background: true }) as NativeActor;
    const cards = sideJobCards(run({ actors: [main, helper("h1", "done", 50), helper("h2", "failed", 40), helper("h3", "stopped", 30)] }), [], at(9, 55)).finished;
    expect(cards.map(card => card.meta)).toEqual(["Done · 5 min ago", "Didn't work · 15 min ago", "Stopped · 25 min ago"]);
  });
});

describe("step glyphs", () => {
  it("gives a command on the dog's computer the play glyph and a coding job the cloud", () => {
    const rows = stepRows(run({ observation: "complete", state: "done" }), [act("c1", "mcp__agents__run_on_computer", 9, 30), act("c2", "mcp__laterdog__delegate_cloud_job", 9, 31)], NOW).rows;
    expect(Object.fromEntries(rows.map(row => [row.id, row.glyph]))).toEqual({ c1: "play", c2: "cloud" });
  });
});

describe("the title once the dog has finished", () => {
  it("says what the dog did when it is no longer working", () => {
    expect(panelTitle({ kind: "work", threadId: "t1" }, "Juniper", undefined, false)).toBe("What Juniper did");
  });
});

describe("a puppy's own page", () => {
  const asked = "Find three interpreting portals and compare how each one takes a booking.";
  const puppy = { id: "p1", parentId: "parent", kind: "subagent", label: "Research interpreting portals", state: "running", startedAt: at(9, 30), lastActivityAt: at(9, 40), background: true, task: asked, activity: "Comparing the booking steps" } as NativeActor;
  const nested = { id: "p2", parentId: "p1", kind: "subagent", label: "Check one portal", state: "done", startedAt: at(9, 33) } as NativeActor;
  const live = run({ actors: [main, puppy, nested] });
  const steps = [
    act("s1", "WebSearch", 9, 31, { actorId: "p1", kind: "search", subject: "interpreting portals" }),
    act("s2", "Read", 9, 32, { actorId: "p1", subject: "notes" }),
    act("s3", "Read", 9, 33, { actorId: "p2", subject: "225229c3 8c5f 46d4 b599 5afb40980655" }),
    act("s4", "Read", 9, 34, { actorId: "p1", subject: "price list" }),
    act("s5", "WebFetch", 9, 40, { actorId: "p1", kind: "search", state: "running", endedAt: undefined }),
    act("own", "Bash", 9, 35, { subject: "Run the tests" }),
  ];

  it("says what it was asked and what it is doing, and lists its own steps and its helpers', never the dog's", () => {
    const [card] = sideJobCards(live, [], NOW).running;
    expect(card).toMatchObject({ actorId: "p1", asked, doing: "Comparing the booking steps" });
    expect(card?.cameBack).toBeUndefined();
    expect(sideJobSteps(live, steps, card!, NOW).map(row => [row.label, row.live, row.stepIds.length])).toEqual([
      ["Reading a web page", true, 1],
      ["Read 3 files", false, 3],
      ["Looked up interpreting portals", false, 1],
    ]);
  });

  it("says what came back once it has finished, and no longer what it is doing", () => {
    const done = { ...puppy, state: "done", endedAt: at(9, 40), summary: "The second portal is the quickest to book on." } as NativeActor;
    const [card] = sideJobCards(run({ actors: [main, done] }), [], NOW).finished;
    expect(card).toMatchObject({ asked, cameBack: "The second portal is the quickest to book on." });
    expect(card?.doing).toBeUndefined();
  });

  it("does not repeat the title as what it was asked", () => {
    const plain = { ...puppy, task: puppy.label, activity: undefined } as NativeActor;
    const [card] = sideJobCards(run({ actors: [main, plain] }), [], NOW).running;
    expect(card?.asked).toBeUndefined();
    expect(card?.doing).toBe(puppy.label);
  });

  it("has no steps for a cloud job, which is not one of the run's helpers", () => {
    expect(sideJobSteps(live, steps, {}, NOW)).toEqual([]);
  });
});

describe("a step tried again", () => {
  const ask = (id: string, m: number, state: "done" | "failed") => act(id, "Task", 9, m, { subject: "Research the portal", state });
  it("shows one row with no Didn't work when the same named step worked on the next try", () => {
    const { rows } = stepRows(run(), [ask("t1", 30, "failed"), ask("t2", 31, "done")], NOW);
    expect(rows.filter(row => !row.live).map(row => [row.label, row.failed, row.stepIds])).toEqual([["Asked a puppy to research the portal", false, ["t2", "t1"]]]);
  });
  it("still says Didn't work when nothing made up for it", () => {
    const { rows } = stepRows(run(), [ask("t1", 30, "failed")], NOW);
    expect(rows.filter(row => !row.live).map(row => row.failed)).toEqual([true]);
  });
});

describe("a command still going on the dog's computer", () => {
  it("is listed as a running side job, as many as the chat line counts", () => {
    const commands = [{ id: "job-1", words: "pnpm build", startedAt: NOW - 5 * 60_000 }, { id: "job-2", words: "pnpm serve", startedAt: NOW - 1_000 }];
    const { running, finished } = sideJobCards(undefined, [], NOW, commands);
    expect(running.map((card) => [card.id, card.title, card.glyph, card.canStop])).toEqual([["command:job-1", "pnpm build", "play", false], ["command:job-2", "pnpm serve", "play", false]]);
    expect(running[0]!.meta).toContain("5 min");
    expect(running[0]!.lastActivityAt).toBeUndefined();
    expect(finished).toEqual([]);
    expect(sideJobsGoing([], "juniper", commands)).toBe(running.length);
  });
});
