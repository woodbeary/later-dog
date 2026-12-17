import { describe, expect, it } from "vitest";
import type { NativeActivity, NativeRun } from "./native-runs.ts";
import {
  activityKindOfTool, activityOutcome, activityStep, ageWords, foldedSteps, foldSentence, goingWords, helpersLine, lastMovedWords, liveStep, macTool, outcomeKindOfTool,
  serviceOfTool, sideJobsStillGoing, sideJobsWords, stepLabel, stepNow, stepPhrase, stepTime, type ActivityKind, type LiveStep, type OutcomeKind, type StepFacts,
} from "./step-words.ts";

const EVERY_OUTCOME: Record<OutcomeKind, true> = {
  edit: true, command: true, check: true, cloud: true, read: true, wrote: true, list: true, files: true, search: true, chats: true, web: true, page: true,
  open: true, screen: true, computer: true, team: true, phone: true, delete: true, dog: true, note: true, help: true, plan: true, quiet: true, tool: true,
};
const OUTCOMES = Object.keys(EVERY_OUTCOME) as OutcomeKind[];

describe("tool names", () => {
  const tools: Array<[string, OutcomeKind, ActivityKind]> = [
    ["Bash", "command", "running"],
    ["mcp__agents__run_on_computer", "cloud", "running"],
    ["BashOutput", "check", "running"],
    ["KillShell", "command", "running"],
    ["mac_run_command", "command", "running"],
    ["Read", "read", "reading"],
    ["mac_read_file", "read", "reading"],
    ["Write", "wrote", "writing"],
    ["Edit", "edit", "editing"],
    ["apply_patch", "edit", "editing"],
    ["delete_file", "delete", "editing"],
    ["Grep", "search", "searching"],
    ["Glob", "search", "searching"],
    ["mcp__agents__session_search", "chats", "searching"],
    ["WebSearch", "web", "web"],
    ["WebSearch: pickup times", "web", "web"],
    ["WebFetch", "page", "page"],
    ["browser_navigate", "open", "page"],
    ["mcp__computer__screenshot", "screen", "screen"],
    ["mcp__computer__click", "computer", "computer"],
    ["browser_click", "computer", "computer"],
    ["mcp__agents__shared_computer", "computer", "computer"],
    ["coordinate_bots", "team", "team"],
    ["ListAgents", "team", "team"],
    ["read_phone", "phone", "working"],
    ["create_bot", "dog", "working"],
    ["memory_update", "note", "working"],
    ["TodoWrite", "plan", "working"],
    ["Task", "help", "working"],
    ["Agent", "help", "working"],
    ["send_email", "tool", "working"],
    ["ToolSearch", "quiet", "thinking"],
    ["EnterPlanMode", "quiet", "thinking"],
    ["Native sleep", "quiet", "thinking"],
    ["LS", "list", "searching"],
    ["mcp__agents__folder", "files", "reading"],
    ["mcp__computer__exec", "cloud", "running"],
    ["Terminal input", "check", "running"],
    ["/bin/bash -lc 'pnpm test'", "command", "running"],
    ["File changes", "edit", "editing"],
    ["mcp__agents__start_tasks", "tool", "working"],
    ["mcp__agents__send_message", "tool", "working"],
    ["github.fetch_file", "tool", "working"],
  ];

  it.each(tools)("sorts %s into what it did and what it is doing", (name, outcome, activity) => {
    expect(outcomeKindOfTool(name)).toBe(outcome);
    expect(activityKindOfTool(name)).toBe(activity);
  });
});

describe("live phrases", () => {
  it.each([
    ["running", "claude-tool-a1", "Checking the result"],
    ["running", "claude-tool-b2", "Checking the result"],
    ["thinking", "claude-block-x", "Thinking it over"],
    ["screen", "claude-tool-c3", "Taking a look"],
    ["reading", "codex:item:7", "Doing some reading"],
    ["editing", "claude-tool-d4", "Tidying it up"],
  ] as Array<[ActivityKind, string, string]>)("picks the same %s phrase for %s every time", (kind, id, phrase) => {
    expect(stepPhrase(kind, id)).toBe(phrase);
    expect(stepPhrase(kind, id)).toBe(stepPhrase(kind, id));
  });

  it.each([
    ["thinking", ["Thinking it over", "Working it out", "Sorting it out"]],
    ["reading", ["Doing some reading", "Reading it through", "Going through it"]],
    ["writing", ["Writing it up", "Putting it into words"]],
    ["editing", ["Making changes", "Tidying it up"]],
    ["running", ["Trying it out", "Checking the result"]],
    ["searching", ["Looking around", "Digging through it"]],
    ["web", ["Looking it up", "Reading up on it"]],
    ["page", ["Looking it up", "Reading up on it"]],
    ["screen", ["Looking at the screen", "Taking a look", "Clicking around"]],
    ["computer", ["Looking at the screen", "Taking a look", "Clicking around"]],
    ["team", ["Checking in with the others"]],
    ["working", ["Working on it"]],
    ["replying", ["Writing back", "Typing a reply"]],
  ] as Array<[ActivityKind, string[]]>)("draws %s phrases only from its own list", (kind, phrases) => {
    const seen = new Set(Array.from({ length: 60 }, (_, index) => stepPhrase(kind, `step-${index}`)));
    expect([...seen].sort()).toEqual([...phrases].sort());
  });
});

describe("times", () => {
  it.each([
    [-5, null], [0, null], [59_999, null], [60_000, "for 1 min"], [3_599_999, "for 59 min"],
    [3_600_000, "for 1 hr"], [3_900_000, "for 1 hr 5 min"], [7_200_000, "for 2 hr"], [7_259_999, "for 2 hr"],
  ] as Array<[number, string | null]>)("says how long a step has gone after %d ms", (ms, words) => {
    expect(ageWords(ms)).toBe(words);
  });

  it.each([
    [0, "just now"], [59_999, "just now"], [60_000, "1 min ago"], [240_000, "4 min ago"],
    [3_599_999, "59 min ago"], [3_600_000, "1 hr ago"], [3 * 3_600_000 + 59 * 60_000, "3 hr ago"],
  ] as Array<[number, string]>)("says when work last moved %d ms ago", (ms, words) => {
    expect(lastMovedWords(ms)).toBe(words);
  });

  it("says how long a side job has been going, in plain units", () => {
    expect(goingWords(59_999)).toBe("Just started");
    expect(goingWords(360_000)).toBe("Going for 6 min");
    expect(goingWords(3_900_000)).toBe("Going for 1 hr 5 min");
    expect(`${goingWords(360_000)} · last moved ${lastMovedWords(60_000)}`).toBe("Going for 6 min · last moved 1 min ago");
  });

  it("gives a start time the way the status bar does, in the device's time zone", () => {
    const now = new Date(2026, 10, 16, 14, 5).getTime();
    expect(stepTime(new Date(2026, 10, 16, 9, 37).getTime(), now)).toBe("9:37");
    expect(stepTime(new Date(2026, 10, 16, 13, 7).getTime(), now)).toBe("1:07");
    expect(stepTime(new Date(2026, 10, 16, 0, 5).getTime(), now)).toBe("12:05");
    expect(stepTime(new Date(2026, 10, 14, 9, 37).getTime(), now)).toBe("Sat 9:37");
    expect(stepTime(new Date(2026, 10, 10, 21, 37).getTime(), now)).toBe("Tue 9:37");
    expect(stepTime(new Date(2026, 10, 9, 9, 37).getTime(), now)).toBe("Nov 9 9:37");
    expect(stepTime(new Date(2026, 10, 3, 9, 37).getTime(), now)).toBe("Nov 3 9:37");
    expect(stepTime(new Date(2025, 11, 30, 9, 37).getTime(), now)).toBe("Dec 30 9:37");
  });
});

describe("the folded sentence", () => {
  it.each([
    [{ edit: 4, command: 8 }, "Made 4 changes and tried 8 things"],
    [{ edit: 2, command: 2, check: 1 }, "Made 2 changes and tried 2 things"],
    [{ read: 3, wrote: 1 }, "Wrote 1 new thing and looked at 3 things"],
    [{ edit: 1, command: 5, search: 2, web: 1 }, "Tried 5 things and searched twice"],
    [{ read: 2, wrote: 3 }, "Wrote 3 new things and looked at 2 things"],
    [{ plan: 3 }, null],
    [{}, null],
    [{ edit: 0 }, null],
    [{ read: 2, search: 2, edit: 2 }, "Made 2 changes and looked at 2 things"],
    [{ web: 2, delete: 2 }, "Removed 2 things and searched the web twice"],
    [{ read: 1, wrote: 1 }, "Wrote 1 new thing and looked at 1 thing"],
    [{ command: 1, tool: 1 }, "Tried 1 thing"],
    [{ screen: 1, computer: 2 }, "Used the computer 3 times"],
    [{ search: 1, chats: 1, plan: 4 }, "Searched once and looked through past chats once"],
    [{ help: 1 }, "Got help once"],
    [{ team: 2, dog: 1, note: 1, phone: 1 }, "Checked in with other dogs twice and used your iPhone once"],
    [{ command: 84, tool: 24, edit: 12, web: 3 }, "Made 12 changes and tried 84 things"],
    [{ page: 3, open: 2, web: 2 }, "Visited 5 pages and searched the web twice"],
    [{ screen: 10, computer: 20 }, "Used the computer 30 times"],
    [{ tool: 24 }, "Used 24 tools"],
    [{ check: 3 }, "Checked results 3 times"],
    [{ read: 9 }, "Looked at 9 things"],
    [{ edit: 3, command: 12 }, "Made 3 changes and tried 12 things"],
    [{ read: 2, list: 3 }, "Looked at 5 things"],
    [{ files: 2 }, "Worked in its folder twice"],
    [{ quiet: 3 }, null],
    [{ quiet: 3, command: 1 }, "Tried 1 thing"],
  ] as Array<[Partial<Record<OutcomeKind, number>>, string | null]>)("folds %j into one sentence", (counts, sentence) => {
    expect(foldSentence(counts)).toBe(sentence);
  });

  it("never names files or commands, whatever the dog did", () => {
    for (const kind of OUTCOMES) for (const count of [1, 2, 7]) expect(foldSentence({ [kind]: count }) ?? "").not.toMatch(/\b(?:files?|commands?)\b/i);
  });
});

describe("step labels", () => {
  it.each([
    [{ outcome: "edit", subject: "order form" }, "Changed the order form"],
    [{ outcome: "read", subject: "spring menu" }, "Read the spring menu"],
    [{ outcome: "wrote", subject: "spring menu" }, "Wrote the spring menu"],
    [{ outcome: "delete", subject: "old menu" }, "Removed the old menu"],
    [{ outcome: "command", subject: "Run the order form tests" }, "Ran the order form tests"],
    [{ outcome: "check", subject: "Check the build output" }, "Checked the build output"],
    [{ outcome: "cloud", subject: "Build the app" }, "Built the app"],
    [{ outcome: "command", subject: "run the tests" }, "Ran the tests"],
    [{ outcome: "command", subject: "deploy a preview" }, "Deploy a preview"],
    [{ outcome: "command", subject: "Running the tests" }, "Running the tests"],
    [{ outcome: "help", subject: "Check the spring menu" }, "Asked a puppy to check the spring menu"],
    [{ outcome: "help", subject: "API review of the order form" }, "Asked a puppy to API review of the order form"],
    [{ outcome: "team", subject: "Check the order form", helperName: "Otis" }, "Asked Otis to check the order form"],
    [{ outcome: "team", subject: "Check the order form" }, "Checked in with another dog"],
    [{ outcome: "search", subject: "pickup" }, "Searched for “pickup”"],
    [{ outcome: "chats", subject: "spring menu" }, "Searched for “spring menu”"],
    [{ outcome: "web", subject: "stripe.com" }, "Looked up stripe.com"],
    [{ outcome: "page", subject: "stripe.com" }, "Looked up stripe.com"],
    [{ outcome: "open", subject: "stripe.com" }, "Looked up stripe.com"],
    [{ outcome: "screen" }, "Looked at the screen"],
    [{ outcome: "computer", subject: "stripe.com" }, "Used the computer"],
    [{ outcome: "command" }, "Ran a command"],
    [{ outcome: "cloud" }, "Ran a command on its computer"],
    [{ outcome: "check" }, "Checked on a command"],
    [{ outcome: "edit", subject: "  " }, "Changed a file"],
    [{ outcome: "read" }, "Read a file"],
    [{ outcome: "wrote" }, "Wrote a file"],
    [{ outcome: "delete" }, "Removed a file"],
    [{ outcome: "list" }, "Looked in a folder"],
    [{ outcome: "list", subject: "components" }, "Looked in the components folder"],
    [{ outcome: "files" }, "Worked in its folder"],
    [{ outcome: "search" }, "Searched the files"],
    [{ outcome: "chats" }, "Looked back through chats"],
    [{ outcome: "web" }, "Searched the web"],
    [{ outcome: "page" }, "Opened a page"],
    [{ outcome: "open" }, "Opened a page"],
    [{ outcome: "team", helperName: "Otis" }, "Checked in with another dog"],
    [{ outcome: "phone" }, "Used your iPhone"],
    [{ outcome: "dog" }, "Made a new dog"],
    [{ outcome: "note" }, "Made a note"],
    [{ outcome: "help" }, "Got some help"],
    [{ outcome: "tool" }, "Used a tool"],
    [{ outcome: "plan" }, "Updated the plan"],
  ] as Array<[{ outcome: OutcomeKind; subject?: string; helperName?: string }, string]>)("labels %j", (step, label) => {
    expect(stepLabel({ state: "done", ...step })).toBe(label);
  });

  it("turns each listed first word to the past tense", () => {
    const words = [["Run", "Ran"], ["Check", "Checked"], ["Test", "Tested"], ["Build", "Built"], ["Install", "Installed"], ["Start", "Started"],
      ["Open", "Opened"], ["Make", "Made"], ["Add", "Added"], ["Remove", "Removed"], ["Update", "Updated"], ["Fix", "Fixed"], ["Find", "Found"],
      ["List", "Listed"], ["Show", "Showed"], ["Get", "Got"], ["Look", "Looked"], ["Create", "Created"]];
    for (const [now, past] of words) expect(stepLabel({ outcome: "command", state: "done", subject: `${now} the order form` })).toBe(`${past} the order form`);
  });

  it("words a failed step the same way", () => {
    expect(stepLabel({ outcome: "command", state: "failed", subject: "Run the tests" })).toBe("Ran the tests");
  });
});

describe("no row is a shrug", () => {
  it("says what the dog did for every kind of step, with or without a subject", () => {
    for (const outcome of OUTCOMES) for (const subject of [undefined, "order form"]) for (const onMac of [false, true]) {
      const label = stepLabel({ outcome, state: "done", subject, onMac });
      expect(label).not.toMatch(/\b(?:something|tried|one thing)\b/i);
      expect(label).toMatch(/^[A-Z]/);
    }
  });

  it.each([
    ["mcp__agents__send_email", "Sent an email"],
    ["mcp__agents__send_message", "Sent you a message"],
    ["mcp__agents__start_tasks", "Started some tasks"],
    ["mcp__laterdog__delegate_cloud_job", "Started a cloud task"],
    ["vault_secret:list", "Used your vault"],
    ["Native imageView", "Looked at a picture"],
    ["ScheduleWakeup", "Planned to check back"],
    ["github.fetch_file", "Used GitHub"],
    ["gmail.get_profile", "Used Gmail"],
    ["mcp__claude_ai_Linear__list_issues", "Used Linear"],
    ["mcp__composio__GOOGLECALENDAR_LIST_EVENTS", "Used Google Calendar"],
    ["mcp__cloudflare__workers_list", "Used Cloudflare"],
    ["mcp__agents__made_up_tool", "Used a tool"],
  ])("words the %s tool as %s", (tool, label) => {
    expect(stepLabel({ outcome: outcomeKindOfTool(tool), state: "done", tool })).toBe(label);
  });

  it("reads a tool name only as a tool, never a command or a search that happens to share it", () => {
    expect(stepLabel({ outcome: "command", state: "done", tool: "react" })).toBe("Ran a command");
    expect(stepLabel({ outcome: "web", state: "done", tool: "send_email" })).toBe("Searched the web");
  });

  it("says when a step ran on the person's Mac", () => {
    expect(stepLabel({ outcome: "computer", state: "done", onMac: true })).toBe("Used your Mac");
    expect(stepLabel({ outcome: "screen", state: "done", onMac: true })).toBe("Looked at your Mac's screen");
    expect(stepLabel({ outcome: "command", state: "done", onMac: true })).toBe("Ran a command on your Mac");
    expect(stepLabel({ outcome: "command", state: "done", onMac: true, subject: "Run the tests" })).toBe("Ran the tests on your Mac");
    expect(stepLabel({ outcome: "read", state: "done", onMac: true, subject: "order form" })).toBe("Read the order form on your Mac");
    expect(stepLabel({ outcome: "list", state: "done", onMac: true })).toBe("Looked in a folder on your Mac");
    expect(stepLabel({ outcome: "help", state: "done", onMac: true, subject: "Check the menu" })).toBe("Asked a puppy to check the menu");
  });
});

describe("what the home says about a step", () => {
  const step = (over: Partial<NativeActivity>): NativeActivity => ({ id: "s1", actorId: "parent", kind: "tool", label: "Bash", state: "done", startedAt: 1, ...over });

  it("takes the home's kind over the tool name, and falls back to the name for steps recorded before the home said", () => {
    expect(activityOutcome(step({ label: "mcp__agents__folder", outcome: "edit" }))).toBe("edit");
    expect(activityOutcome(step({ label: "mcp__agents__folder" }))).toBe("files");
    expect(activityOutcome(step({ label: "Bash" }))).toBe("command");
  });

  it("reads a search by what it was for when the home did not say", () => {
    expect(activityOutcome(step({ kind: "search", label: "pickup times" }))).toBe("web");
    expect(activityOutcome(step({ kind: "search", label: "https://example.test/docs" }))).toBe("page");
    expect(activityOutcome(step({ kind: "search", label: "WebFetch: https://example.test/docs" }))).toBe("page");
    expect(activityOutcome(step({ kind: "search", label: "WebSearch: pickup" }))).toBe("web");
  });

  it("knows the Mac from the tool's name, and from the home for a command sent to the Mac", () => {
    expect(macTool("mcp__agents__shared_computer")).toBe(true);
    expect(macTool("mac_read_file")).toBe(true);
    expect(macTool("mcp__agents__run_on_computer")).toBe(false);
    expect(stepLabel(activityStep(step({ label: "mcp__agents__shared_computer", outcome: "read", subject: "menu" })))).toBe("Read the menu on your Mac");
    expect(stepLabel(activityStep(step({ label: "mcp__agents__run_on_computer", outcome: "command", onMac: true })))).toBe("Ran a command on your Mac");
    expect(stepLabel(activityStep(step({ label: "mcp__agents__run_on_computer" })))).toBe("Ran a command on its computer");
  });

  it("names the service behind an app's tool, and none for later.dog's own", () => {
    expect(serviceOfTool("mcp__claude_ai_Gmail__search_threads")).toBe("Gmail");
    expect(serviceOfTool("mcp__composio__GITHUB_GET_ISSUE")).toBe("GitHub");
    expect(serviceOfTool("github.fetch_pr")).toBe("GitHub");
    expect(serviceOfTool("mcp__agents__send_email")).toBeNull();
    expect(serviceOfTool("mcp__laterdog__delegate_cloud_job")).toBeNull();
    expect(serviceOfTool("Native imageView")).toBeNull();
    expect(serviceOfTool("Bash")).toBeNull();
  });
});

describe("folding like steps together", () => {
  const facts = (outcome: OutcomeKind, over: Partial<StepFacts> = {}): StepFacts => ({ outcome, state: "done", ...over });
  const fold = (steps: StepFacts[]) => foldedSteps(steps, step => step).map(group => [group.label, group.steps.length]);

  it("folds neighbours that would say the same words into one counted row", () => {
    expect(fold([facts("command"), facts("command"), facts("command")])).toEqual([["Ran 3 commands", 3]]);
    expect(fold([facts("check"), facts("check")])).toEqual([["Checked on commands twice", 2]]);
    expect(fold([facts("read"), facts("read"), facts("edit")])).toEqual([["Read 2 files", 2], ["Changed a file", 1]]);
  });

  it("counts a batch of three or more reads, searches or changes even when each has a name, and keeps two named ones apart", () => {
    const read = (subject: string) => facts("read", { subject });
    expect(fold([read("order form"), read("price list"), read("menu page")])).toEqual([["Read 3 files", 3]]);
    expect(fold([read("order form"), read("price list")])).toEqual([["Read the order form", 1], ["Read the price list", 1]]);
    expect(fold([facts("edit", { subject: "order form" }), facts("edit"), facts("edit", { subject: "menu page" })])).toEqual([["Changed 3 files", 3]]);
  });

  it("reads a file named only by a machine id as a file, so it counts with its neighbours", () => {
    expect(stepLabel(facts("read", { subject: "225229c3 8c5f 46d4 b599 5afb40980655" }))).toBe("Read a file");
    expect(stepLabel(facts("read", { subject: "a1b2c3d4-e5f6-7890-abcd-ef1234567890" }))).toBe("Read a file");
    expect(stepLabel(facts("read", { subject: "order form 2026" }))).toBe("Read the order form 2026");
    expect(fold([facts("read", { subject: "225229c3 8c5f 46d4 b599 5afb40980655" }), facts("read")])).toEqual([["Read 2 files", 2]]);
  });

  it("joins a failed try to the same named step that worked right after it, and keeps a failure nothing made up for", () => {
    const ask = (state: "done" | "failed") => facts("help", { subject: "Research the portal", state });
    const rows = foldedSteps([ask("done"), ask("failed")], step => step);
    expect(rows.map(row => [row.label, row.steps.length, row.failed])).toEqual([["Asked a puppy to research the portal", 2, false]]);
    expect(foldedSteps([ask("failed"), ask("done")], step => step).map(row => row.failed)).toEqual([true, false]);
    expect(foldedSteps([ask("failed")], step => step).map(row => row.failed)).toEqual([true]);
    expect(foldedSteps([facts("command"), facts("command", { state: "failed" })], step => step).map(row => [row.label, row.failed])).toEqual([["Ran a command", false], ["Ran a command", true]]);
  });

  it("keeps a step with a subject, and a failed step, on a row of its own", () => {
    expect(fold([facts("command"), facts("command", { subject: "Run the tests" }), facts("command")])).toEqual([["Ran a command", 1], ["Ran the tests", 1], ["Ran a command", 1]]);
    expect(fold([facts("command"), facts("command", { state: "failed" }), facts("command")])).toEqual([["Ran a command", 1], ["Ran a command", 1], ["Ran a command", 1]]);
  });

  it("folds looking at the screen into using the computer, and opening a page into pages", () => {
    expect(fold([facts("screen"), facts("computer"), facts("computer"), facts("screen")])).toEqual([["Used the computer 4 times", 4]]);
    expect(fold([facts("page"), facts("open")])).toEqual([["Opened 2 pages", 2]]);
    expect(fold([facts("screen")])).toEqual([["Looked at the screen", 1]]);
  });

  it("folds tools by their words, never two different things", () => {
    expect(fold([facts("tool", { tool: "propose_routine" }), facts("tool", { tool: "propose_routine_action" })])).toEqual([["Suggested 2 routines", 2]]);
    expect(fold([facts("tool", { tool: "send_email" }), facts("tool", { tool: "send_text" })])).toEqual([["Sent an email", 1], ["Sent a text", 1]]);
    expect(fold([facts("tool", { tool: "github.fetch_file" }), facts("tool", { tool: "github.fetch_pr" })])).toEqual([["Used GitHub twice", 2]]);
  });

  it("never folds the Mac in with the dog's own work", () => {
    expect(fold([facts("command", { onMac: true }), facts("command", { onMac: true }), facts("command")])).toEqual([["Ran 2 commands on your Mac", 2], ["Ran a command", 1]]);
    expect(fold([facts("check", { onMac: true }), facts("check", { onMac: true }), facts("check", { onMac: true })])).toEqual([["Checked on commands on your Mac 3 times", 3]]);
    expect(fold([facts("computer", { onMac: true }), facts("screen", { onMac: true })])).toEqual([["Used your Mac twice", 2]]);
  });

  it("keeps every step, in order, under the row it folded into", () => {
    const steps = ["a", "b", "c", "d"].map(id => ({ id, fact: facts(id === "c" ? "edit" : "command") }));
    expect(foldedSteps(steps, step => step.fact).map(group => group.steps.map(step => step.id))).toEqual([["a", "b"], ["c"], ["d"]]);
  });
});

describe("side jobs and helpers", () => {
  it("counts side jobs", () => {
    expect(sideJobsWords(1)).toBe("1 side job");
    expect(sideJobsWords(2)).toBe("2 side jobs");
    expect(sideJobsStillGoing(1)).toBe("1 side job still going");
    expect(sideJobsStillGoing(2)).toBe("2 side jobs still going");
  });

  it("puts a helper that needs an answer first", () => {
    expect(helpersLine([{ name: "Pip", state: "running" }, { name: "Otis", state: "needsYou" }])).toEqual({ text: "Otis needs your answer", needsYou: true });
    expect(helpersLine([{ name: "Otis", state: "needsYou" }, { name: "Wren", state: "needsYou" }])).toEqual({ text: "Otis and Wren need your answer", needsYou: true });
    expect(helpersLine([{ name: "Otis", state: "needsYou" }, { name: "Wren", state: "needsYou" }, { name: "Pip", state: "needsYou" }])).toEqual({ text: "Otis, Wren and Pip need your answer", needsYou: true });
  });

  it("names the helpers at work, queued ones included", () => {
    expect(helpersLine([])).toBeNull();
    expect(helpersLine([{ name: "Pip" }])).toEqual({ text: "Pip is working", needsYou: false });
    expect(helpersLine([{ name: "Pip", state: "running" }, { name: "Otis", state: "queued" }])).toEqual({ text: "Pip and Otis are working", needsYou: false });
    expect(helpersLine([{ name: "Biscuit" }, { name: "Pip" }, { name: "Otis" }])).toEqual({ text: "Biscuit, Pip and Otis are working", needsYou: false });
    expect(helpersLine([{ name: "Biscuit" }, { name: "Pip" }, { name: "Otis" }, { name: "Wren" }])).toEqual({ text: "Biscuit, Pip and 2 more are working", needsYou: false });
  });

  it("never says waiting on", () => {
    const lines = [[{ name: "Otis", state: "queued" as const }], [{ name: "Otis", state: "needsYou" as const }]].map(helpers => helpersLine(helpers)?.text ?? "");
    for (const line of lines) expect(line).not.toMatch(/waiting/i);
  });
});

describe("the live step", () => {
  const run = (extra: Partial<NativeRun> = {}): NativeRun => ({
    id: "run-1", threadId: "chat", turnId: "turn-1", provider: "claude", revision: 3, startedAt: 1_000, state: "running", observation: "live",
    actors: [], activityCount: 4, failureCount: 0, limitations: [], ...extra,
  });
  const current = (kind: NonNullable<NativeRun["currentActivity"]>["kind"], label: string, startedAt?: number): NativeRun["currentActivity"] =>
    ({ id: "claude-tool-a1", actorId: "parent", kind, label, state: "running", ...(startedAt === undefined ? {} : { startedAt }) });

  it("is nothing when no run is live", () => {
    expect(liveStep(undefined)).toBeNull();
    expect(liveStep(run({ observation: "complete", currentActivity: current("tool", "Bash", 5_000) }))).toBeNull();
    expect(liveStep(run({ observation: "partial" }))).toBeNull();
    expect(liveStep(run({ observation: "interrupted" }))).toBeNull();
  });

  it("follows the current step", () => {
    expect(liveStep(run({ lastActivityAt: 7_000, currentActivity: current("tool", "Bash", 5_000) }))).toEqual({ id: "claude-tool-a1", kind: "running", startedAt: 5_000, lastActivityAt: 7_000 });
    expect(liveStep(run({ currentActivity: current("tool", "Bash", 5_000) }))).toEqual({ id: "claude-tool-a1", kind: "running", startedAt: 5_000, lastActivityAt: 5_000 });
    expect(liveStep(run({ lastActivityAt: 7_000, currentActivity: current("tool", "Bash") }))).toEqual({ id: "claude-tool-a1", kind: "running", startedAt: 7_000, lastActivityAt: 7_000 });
    expect(liveStep(run({ currentActivity: current("tool", "Bash") }))).toEqual({ id: "claude-tool-a1", kind: "running", startedAt: 1_000, lastActivityAt: 1_000 });
  });

  it.each([
    ["reasoning", "Thinking", "thinking"],
    ["search", "WebSearch: pickup", "web"],
    ["search", "https://example.com/menu", "page"],
    ["tool", "Read", "reading"],
    ["tool", "mcp__agents__shared_computer", "computer"],
    ["tool", "npm test", "working"],
    ["message", "Reply", "replying"],
    ["request", "Approval needed", "working"],
    ["notice", "Retrying", "working"],
  ] as Array<[NonNullable<NativeRun["currentActivity"]>["kind"], string, ActivityKind]>)("reads a %s step labelled %s as %s", (kind, label, expected) => {
    expect(liveStep(run({ currentActivity: current(kind, label, 5_000) }))?.kind).toBe(expected);
  });

  it("reads the live step by the home's kind when it gave one", () => {
    const folder = { id: "claude-tool-a1", actorId: "parent", kind: "tool" as const, label: "mcp__agents__folder", state: "running" as const, startedAt: 5_000 };
    expect(liveStep(run({ currentActivity: folder }))?.kind).toBe("reading");
    expect(liveStep(run({ currentActivity: { ...folder, outcome: "edit" } }))?.kind).toBe("editing");
    expect(liveStep(run({ currentActivity: { ...folder, label: "ToolSearch" } }))?.kind).toBe("thinking");
  });

  it("thinks between steps under one id until a new step arrives", () => {
    const between = liveStep(run({ lastActivityAt: 7_000 }));
    expect(between).toEqual({ id: "run-1:thinking:4", kind: "thinking", startedAt: 7_000, lastActivityAt: 7_000 });
    expect(liveStep(run({ lastActivityAt: 7_000, revision: 9 }))?.id).toBe(between!.id);
    expect(liveStep(run({ lastActivityAt: 9_000, activityCount: 5 }))?.id).toBe("run-1:thinking:5");
    expect(liveStep(run())).toEqual({ id: "run-1:thinking:4", kind: "thinking", startedAt: 1_000, lastActivityAt: 1_000 });
  });
});

describe("the step to show", () => {
  const run = { id: "run-1", observation: "live", startedAt: 100, lastActivityAt: 400, activityCount: 3 } as NativeRun;
  const reading = { ...run, currentActivity: { id: "read-1", actorId: "parent", kind: "tool", label: "Read", state: "running", startedAt: 300 } } as NativeRun;
  const replying: LiveStep = { id: "reply:chat:500", kind: "replying", startedAt: 500, lastActivityAt: 500 };
  const homeReading: LiveStep = { id: "read-0", kind: "reading", startedAt: 200, lastActivityAt: 200 };

  it("takes the home's word that the dog is replying, since a run cannot see a reply being typed", () => {
    expect(liveStep(run)?.kind).toBe("thinking");
    expect(stepNow(run, replying)).toBe(replying);
    expect(stepNow(reading, replying)).toBe(replying);
    expect(stepNow(undefined, replying)).toBe(replying);
  });

  it("otherwise reads the run first and the home's step after it, as before", () => {
    expect(stepNow(reading, homeReading)).toEqual(liveStep(reading));
    expect(stepNow(run, homeReading)?.kind).toBe("thinking");
    expect(stepNow(undefined, homeReading)).toBe(homeReading);
    expect(stepNow(undefined, null)).toBeNull();
    expect(stepNow(undefined, undefined)).toBeNull();
  });
});
