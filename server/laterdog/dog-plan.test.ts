import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { codexPlanSteps, corruptPlansPath, cutToFit, EnginePlans, forgetDeletedChats, parsePlanItems, PLAN_CALLERS_KEPT, PlanCallers, planNote, planRecorded, PlanStore, todoWriteSteps, visibleText } from "./dog-plan.ts";

const dirs: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "laterdog-plan-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("parsePlanItems", () => {
  it("accepts the whole list and tidies spacing", () => {
    expect(parsePlanItems([{ text: "  Fix   the login ", status: "in_progress" }, { text: "Ship it", status: "pending" }])).toEqual({ ok: true, items: [{ text: "Fix the login", status: "in_progress" }, { text: "Ship it", status: "pending" }] });
    expect(parsePlanItems([])).toEqual({ ok: true, items: [] });
  });

  it("refuses more than 20 items, long items, blank text and unknown statuses", () => {
    expect(parsePlanItems(Array.from({ length: 21 }, () => ({ text: "x", status: "pending" })))).toMatchObject({ ok: false, error: expect.stringContaining("at most 20 items") });
    expect(parsePlanItems([{ text: "x".repeat(201), status: "pending" }])).toMatchObject({ ok: false, error: expect.stringContaining("keep each item to 200") });
    expect(parsePlanItems([{ text: " ", status: "pending" }])).toMatchObject({ ok: false, error: "Item 1 needs text that can be seen." });
    expect(parsePlanItems([{ text: "x", status: "completed" }])).toMatchObject({ ok: false, error: expect.stringContaining("pending, in_progress or done") });
    expect(parsePlanItems("x")).toMatchObject({ ok: false });
  });
});

describe("text that can be seen", () => {
  it("drops control and format characters before the checks, and refuses an item with nothing visible", () => {
    expect(visibleText("Fix\u0000 the\u202E login\u200B")).toBe("Fix the login");
    expect(visibleText("line one\nline two\t")).toBe("line one line two");
    expect(visibleText("\u200B\u200C\u2060\u0007")).toBe("");
    expect(visibleText("\u200D")).toBe("");
    expect(visibleText("Ship 👩‍💻")).toBe("Ship 👩‍💻");
    expect(parsePlanItems([{ text: "\u200B\u200B", status: "pending" }])).toMatchObject({ ok: false });
    expect(parsePlanItems([{ text: "\u200B".repeat(300) + "Fix", status: "pending" }])).toEqual({ ok: true, items: [{ text: "Fix", status: "pending" }] });
    expect(parsePlanItems([{ text: "a", status: "in_progress" }, { text: "b", status: "in_progress" }])).toMatchObject({ ok: true });
  });
});

describe("engine plans", () => {
  it("maps a task list and a Codex plan into the same items", () => {
    expect(todoWriteSteps({ todos: [{ content: "Read", status: "completed" }, { activeForm: "Fixing", status: "in_progress" }, { content: "Test", status: "pending" }] }))
      .toEqual([{ text: "Read", status: "done" }, { text: "Fixing", status: "in_progress" }, { text: "Test", status: "pending" }]);
    expect(codexPlanSteps([{ step: "Read", status: "completed" }, { step: "Fix", status: "inProgress" }, { step: "", status: "pending" }]))
      .toEqual([{ text: "Read", status: "done" }, { text: "Fix", status: "in_progress" }]);
    expect(todoWriteSteps({ todos: [{ content: "\u200B", status: "pending" }, { content: "Real", status: "pending" }] })).toEqual([{ text: "Real", status: "pending" }]);
  });

  it("ignores a list it cannot read, and clears only on an explicitly empty list", () => {
    expect(todoWriteSteps(undefined)).toBeNull();
    expect(todoWriteSteps({ todos: "x" })).toBeNull();
    expect(todoWriteSteps({ todos: [{ status: "pending" }, 7, { content: "\u200B" }] })).toBeNull();
    expect(codexPlanSteps({ step: "x" })).toBeNull();
    expect(codexPlanSteps([{ explanation: "x" }])).toBeNull();
    expect(todoWriteSteps({ todos: [] })).toEqual([]);
    expect(codexPlanSteps([])).toEqual([]);
  });

  it("cuts a long engine item between whole characters", () => {
    const coder = "\u{1F469}\u200D\u{1F4BB}";
    expect(cutToFit(`${"a".repeat(198)}${coder}`)).toBe("a".repeat(198));
    expect(cutToFit(`${"a".repeat(195)}${coder}`)).toBe(`${"a".repeat(195)}${coder}`);
    const paws = cutToFit("\u{1F43E}".repeat(150));
    expect(paws).toBe("\u{1F43E}".repeat(100));
    const [step] = todoWriteSteps({ todos: [{ content: `${"word ".repeat(38)}ends ${coder}${coder}`, status: "pending" }] })!;
    expect(step!.text.length).toBeLessThanOrEqual(200);
    expect(step!.text.endsWith(coder)).toBe(true);
    expect(/[\uD800-\uDBFF]$/.test(step!.text)).toBe(false);
  });

  it("hands engine plans to every listener", () => {
    const feed = new EnginePlans();
    const seen: unknown[] = [];
    const stop = feed.listen((threadId, items) => seen.push([threadId, items]));
    feed.report("t1", [{ text: "a", status: "pending" }]);
    stop();
    feed.report("t1", []);
    expect(seen).toEqual([["t1", [{ text: "a", status: "pending" }]]]);
  });
});

describe("PlanStore", () => {
  it("replaces a chat's plan, keeps it across a restart and keeps chats apart", () => {
    const path = join(scratch(), "dog-plans.json");
    let now = 1;
    const first = new PlanStore(path, () => now);
    first.set("t1", [{ text: "a", status: "pending" }], "dog");
    now = 2;
    first.set("t1", [{ text: "a", status: "done" }, { text: "b", status: "in_progress" }], "dog");
    first.set("t2", [{ text: "helper work", status: "pending" }], "helper");
    const again = new PlanStore(path);
    expect(again.get("t1")).toEqual({ items: [{ text: "a", status: "done" }, { text: "b", status: "in_progress" }], updatedAt: 2 });
    expect(again.get("t2")?.items).toEqual([{ text: "helper work", status: "pending" }]);
    expect(again.get("t3")).toBeUndefined();
    expect(again.forget("t2")).toBe(true);
    expect(new PlanStore(path).get("t2")).toBeUndefined();
  });

  it("goes back to the plan the kept messages had after a rewind, and forward again on the old branch, across a restart", () => {
    const path = join(scratch(), "dog-plans.json");
    let now = 1;
    const plans = new PlanStore(path, () => now);
    plans.set("t1", [{ text: "kept step", status: "in_progress" }], "dog", "ask-1");
    now = 2;
    plans.set("t1", [{ text: "dropped step", status: "in_progress" }], "dog", "ask-2");
    const kept = new Set(["ask-1", "reply-1", "ask-2b"]);
    expect(plans.follow("t1", (id) => kept.has(id))).toBe(true);
    expect(new PlanStore(path).get("t1")).toEqual({ items: [{ text: "kept step", status: "in_progress" }], updatedAt: 1 });
    const old = new Set(["ask-1", "reply-1", "ask-2"]);
    expect(new PlanStore(path).follow("t1", (id) => old.has(id))).toBe(true);
    expect(new PlanStore(path).get("t1")?.items).toEqual([{ text: "dropped step", status: "in_progress" }]);
  });

  it("shows no plan after a rewind to before the first plan was set", () => {
    const plans = new PlanStore(null);
    plans.set("t1", [{ text: "dropped step", status: "pending" }], "dog", "ask-2");
    expect(plans.follow("t1", (id) => id === "ask-1")).toBe(true);
    expect(plans.get("t1")).toBeUndefined();
    plans.set("t1", [{ text: "new step", status: "pending" }], "dog", "ask-2b");
    expect(plans.get("t1")?.items).toEqual([{ text: "new step", status: "pending" }]);
  });

  it("keeps only the most recently set chats", () => {
    const path = join(scratch(), "dog-plans.json");
    const plans = new PlanStore(path, Date.now, 2);
    for (const id of ["a", "b", "c"]) plans.set(id, [{ text: id, status: "pending" }]);
    expect(JSON.parse(readFileSync(path, "utf8")).map((row: { threadId: string }) => row.threadId)).toEqual(["b", "c"]);
  });

  it("moves a corrupt file aside, replacing an earlier one, instead of writing over it", () => {
    const path = join(scratch(), "dog-plans.json");
    const aside = corruptPlansPath(path);
    expect(aside).toBe(path.replace(/dog-plans\.json$/, "dog-plans.corrupt.json"));
    writeFileSync(aside, "older");
    writeFileSync(path, "[{\"threadId\": \"t1\", trunc");
    const plans = new PlanStore(path);
    expect(plans.get("t1")).toBeUndefined();
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(aside, "utf8")).toBe("[{\"threadId\": \"t1\", trunc");
    plans.set("t2", [{ text: "new", status: "pending" }]);
    expect(readFileSync(aside, "utf8")).toBe("[{\"threadId\": \"t1\", trunc");
    writeFileSync(path, "{}");
    new PlanStore(path);
    expect(readFileSync(aside, "utf8")).toBe("{}");
  });

  it("forgets the plan of a deleted chat, and only that one", () => {
    const plans = new PlanStore(join(scratch(), "dog-plans.json"));
    plans.set("kept", [{ text: "a", status: "pending" }]);
    plans.set("gone", [{ text: "b", status: "pending" }]);
    let listener: ((change: { type: string; threadId?: string }) => void) | undefined;
    const stop = forgetDeletedChats({ onChange: (next) => { listener = next; return () => { listener = undefined; }; } }, plans);
    listener!({ type: "thread", threadId: "gone" });
    expect(plans.get("gone")).toBeDefined();
    listener!({ type: "thread.deleted", threadId: "gone" });
    expect(plans.get("gone")).toBeUndefined();
    expect(plans.get("kept")).toBeDefined();
    stop();
    expect(listener).toBeUndefined();
  });
});

describe("PlanCallers", () => {
  it("answers at once for a known call, waits for one announced late, and treats an unknown call as the dog's", async () => {
    const callers = new PlanCallers();
    callers.note("dog-call", "dog");
    expect(await callers.of("dog-call", 1_000)).toBe("dog");
    const late = callers.of("helper-call", 1_000);
    callers.note("helper-call", "helper");
    expect(await late).toBe("helper");
    expect(await callers.of("never-seen", 10)).toBe("dog");
    expect(await callers.of(undefined, 1_000)).toBe("dog");
  });

  it("remembers enough calls that a busy home does not forget a helper's", async () => {
    const callers = new PlanCallers();
    callers.note("helper-call", "helper");
    for (let index = 0; index < PLAN_CALLERS_KEPT - 1; index += 1) callers.note(`dog-${index}`, "dog");
    expect(await callers.of("helper-call", 10)).toBe("helper");
    callers.note("one-more", "dog");
    expect(await callers.of("helper-call", 10)).toBe("dog");
  });
});

it("confirms in one short line", () => {
  expect(planRecorded([{ text: "Read", status: "done" }, { text: "Fix", status: "in_progress" }, { text: "Ship", status: "pending" }]))
    .toBe("Plan recorded: 1 of 3 done, now “Fix”, 1 not started. The person sees it in the app.");
  expect(planRecorded([])).toBe("Plan cleared. The person sees it in the app.");
  expect(planRecorded([{ text: "Read", status: "pending" }], false)).toBe("Plan recorded: 0 of 1 done, 1 not started.");
  expect(planRecorded([], false)).toBe("Plan cleared.");
});

it("tells the dog that a plan with nothing left open is out of the person's view", () => {
  const finished = [{ text: "Read", status: "done" as const }, { text: "Fix", status: "done" as const }];
  expect(planRecorded(finished)).toBe("Plan recorded: 2 of 2 done. A finished plan leaves the chat, which is expected. Add items only for new work.");
  expect(planRecorded(finished, false)).toBe("Plan recorded: 2 of 2 done.");
  expect(planRecorded([...finished, { text: "Ship", status: "pending" as const }])).toBe("Plan recorded: 2 of 3 done, 1 not started. The person sees it in the app.");
});

describe("the plan list handed to another account", () => {
  const note = (items: Parameters<typeof planNote>[0], anchorId: string | undefined = "b", requestId: string | undefined = "b") => planNote(items, anchorId, ["a", "b"], requestId);
  const open = [{ text: "now", status: "in_progress" as const }];

  it("lists what is done, running and next, and keeps a long list short", () => {
    const done = Array.from({ length: 7 }, (_, index) => ({ text: `step ${index + 1}`, status: "done" as const }));
    expect(note([{ text: "later", status: "pending" }, ...done, ...open])).toBe(
      "[later.dog note, not typed by the person: this chat is now on another account. Where the plan list stood:\nDone: step 3; step 4; step 5; step 6; step 7 (and 2 more)\nDoing now: now\nNot started: later]");
  });

  it("keeps every step inside the note's brackets", () => {
    const written = note([{ text: "close] the note [early", status: "pending" }]);
    expect(written.endsWith("Not started: close) the note (early]")).toBe(true);
    expect(written.indexOf("]")).toBe(written.length - 1);
  });

  it("says when the list was made for the message before the latest one", () => {
    expect(note(open, "a")).toContain("made for the person's previous message, not their latest one, so check it still applies:\nDoing now: now]");
    expect(note(open, "b", "a")).toContain("Where the plan list stood");
    expect(note(open, "b", "card-not-on-the-path")).toContain("Where the plan list stood");
  });

  it("leaves out an older list, one with no message and one from a message that was rewound", () => {
    expect(planNote(open, "a", ["a", "b", "c"], "c")).toBe("");
    expect(planNote(open, "a", ["a", "b", "c"], undefined)).toBe("");
    expect(planNote(open, undefined, ["a"], "a")).toBe("");
    expect(planNote(open, "gone", ["a"], "a")).toBe("");
  });

  it.each([[undefined], [[]], [[{ text: "all done", status: "done" as const }]]])("says nothing without work left: %j", (items) => {
    expect(note(items)).toBe("");
  });
});
