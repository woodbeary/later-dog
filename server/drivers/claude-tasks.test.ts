import { describe, expect, it } from "vitest";
import { ClaudeTasks, HELPER_STEP_LIMIT, helperStep, mapClaudeTask } from "./claude-tasks.ts";
import type { Helper } from "../../shared/helpers.ts";

const start = { subtype: "task_started", task_id: "a", task_type: "local_agent", description: "Check the outline", is_backgrounded: true };

describe("Claude helpers", () => {
  it("counts a finished helper as unreported until its result has been handed back", () => {
    let now = 100;
    const tasks = new ClaudeTasks(() => {}, () => now);
    tasks.receive(start);
    now = 200;
    tasks.receive({ ...start, task_id: "b" });
    tasks.receive({ subtype: "task_updated", task_id: "b", patch: { status: "completed" } });
    expect(tasks.unreportedSince()).toBe(200);
    tasks.markReported();
    expect(tasks.unreportedSince()).toBe(100);
  });

  it("tells helpers and background commands apart when the turn stops them", () => {
    const tasks = new ClaudeTasks(() => {}, () => 0);
    tasks.receive(start);
    tasks.receive({ subtype: "background_tasks_changed", tasks: [{ task_id: "a", task_type: "local_agent" }, { task_id: "shell", task_type: "local_bash" }] });
    expect(tasks.stopAll()).toEqual({ helpers: 1, commands: 1 });
    expect(tasks.stopAll()).toEqual({ helpers: 0, commands: 0 });
    expect(tasks.stop()).toBe(0);
  });

  it("keeps one helper when its run id first arrives after it started, so a stop ends the helper the dog shows", () => {
    const emitted: Helper[] = [];
    const tasks = new ClaudeTasks(helper => emitted.push(helper), () => 0);
    tasks.receive(start);
    tasks.receive({ subtype: "background_tasks_changed", tasks: [{ task_id: "a", task_type: "local_agent", run_id: "01" }] });
    expect(new Set(emitted.map(helper => helper.id))).toEqual(new Set(["a"]));
    expect(tasks.stopAll()).toEqual({ helpers: 1, commands: 0 });
    expect(emitted.at(-1)).toMatchObject({ id: "a", state: "stopped" });
    expect(tasks.running()).toBe(false);
    tasks.receive({ ...start, run_id: "02" });
    expect(emitted.at(-1)).toMatchObject({ id: "a:run:02", state: "running" });
  });

  it("collects each helper's own tool calls under it, newest last, without prompts", () => {
    const emitted: Helper[] = [];
    const tasks = new ClaudeTasks(helper => emitted.push(helper), () => 0);
    tasks.receive({ ...start, tool_use_id: "toolu_1" });
    expect(tasks.noteStep("toolu_1", helperStep("Bash", { command: "git  status", description: "Check the tree" }))).toBe(true);
    expect(tasks.noteStep("toolu_1", helperStep("Agent", { prompt: "secret plan" }))).toBe(true);
    expect(tasks.noteStep("toolu_other", helperStep("Read", { file_path: "/a" }))).toBe(false);
    expect(emitted.at(-1)?.steps).toEqual([{ tool: "Bash", summary: "Check the tree" }, { tool: "Agent" }]);
    for (let i = 0; i < HELPER_STEP_LIMIT + 5; i += 1) tasks.noteStep("toolu_1", helperStep("Read", { file_path: `/f${i}` }));
    expect(emitted.at(-1)?.steps).toHaveLength(HELPER_STEP_LIMIT);
    expect(emitted.at(-1)?.steps?.at(-1)).toEqual({ tool: "Read", summary: `/f${HELPER_STEP_LIMIT + 4}` });
  });

  it("tracks resumed generations separately and ignores late older-run completion", () => {
    const emitted: Helper[] = [];
    const tasks = new ClaudeTasks(helper => emitted.push(helper));
    tasks.receive({ ...start, run_id: "01" });
    tasks.receive({ subtype: "task_notification", task_id: "a", run_id: "01", status: "completed" });
    expect(tasks.takeContinuation()).toBe(true);
    tasks.receive({ ...start, run_id: "02" });
    expect(tasks.backgroundRunning()).toBe(true);
    expect(emitted.at(-1)).toMatchObject({ id: "a:run:02", state: "running" });
    tasks.receive({ subtype: "task_notification", task_id: "a", run_id: "01", status: "failed" });
    expect(tasks.backgroundRunning()).toBe(true);
    tasks.receive({ subtype: "task_notification", task_id: "a", run_id: "02", status: "completed" });
    expect(tasks.takeContinuation()).toBe(true);
  });

  it("accepts background patches, excludes ambient watches and marks paused legacy rows explicitly", () => {
    const before = mapClaudeTask(undefined, { ...start, is_backgrounded: false })!;
    const paused = mapClaudeTask(before, { task_id: "a", subtype: "task_updated", patch: { status: "paused", is_backgrounded: true } })!;
    expect(paused).toMatchObject({ state: "stopped", activity: "Paused", background: true });
    expect(mapClaudeTask(paused, { task_id: "a", subtype: "task_updated", patch: { status: "running" } })?.state).toBe("running");
    expect(mapClaudeTask(before, { task_id: "a", subtype: "task_updated", patch: { status: "killed" } })?.state).toBe("stopped");
    const tasks = new ClaudeTasks(() => {});
    tasks.receive({ ...start, ambient: true });
    expect(tasks.running()).toBe(false);
    expect(tasks.backgroundRunning()).toBe(false);
  });

  it("maps foreground agents, workflow phases and usage without prompts or output paths", () => {
    expect(mapClaudeTask(undefined, { ...start, is_backgrounded: false }, 10)).toMatchObject({ kind: "agent", background: false, startedAt: 10 });
    const flow = mapClaudeTask(undefined, { ...start, task_type: "local_workflow", prompt: "private", output_file: "/private" }, 10)!;
    const progress = mapClaudeTask(flow, { task_id: "a", subtype: "task_progress", description: "Checking the draft", usage: { total_tokens: 42, tool_uses: 2, duration_ms: 40 }, workflow_progress: [{ type: "workflow_agent", agentId: "b", label: "Checker", phaseTitle: "Check", state: "progress", toolCalls: 3 }] }, 20)!;
    expect(progress).toMatchObject({ activity: "Checking the draft", tokens: 42, toolUses: 2, members: [{ id: "b", phase: "Check", state: "running", toolUses: 3 }] });
    expect(progress).not.toHaveProperty("prompt");
    expect(progress).not.toHaveProperty("output_file");
  });

  it("throttles progress but publishes state and new members immediately", () => {
    let now = 0;
    const emitted: Helper[] = [];
    const tasks = new ClaudeTasks(helper => emitted.push(helper), () => now);
    tasks.receive(start);
    tasks.receive({ subtype: "task_progress", task_id: "a", description: "Reading" });
    expect(emitted).toHaveLength(1);
    now = 750;
    tasks.receive({ subtype: "task_progress", task_id: "a", description: "Comparing" });
    tasks.receive({ subtype: "task_notification", task_id: "a", status: "completed" });
    tasks.receive(start);
    expect(emitted).toHaveLength(3);
    expect(emitted.at(-1)?.state).toBe("done");
  });

  it("continues once after all background helpers settle despite reordered snapshots and duplicates", () => {
    const tasks = new ClaudeTasks(() => {});
    tasks.receive(start);
    tasks.receive({ ...start, task_id: "b" });
    tasks.receive({ subtype: "background_tasks_changed", tasks: [] });
    expect(tasks.backgroundRunning()).toBe(false);
    tasks.receive({ subtype: "task_notification", task_id: "a", status: "completed" });
    tasks.receive({ subtype: "task_notification", task_id: "b", status: "failed" });
    expect(tasks.takeContinuation()).toBe(true);
    tasks.receive({ subtype: "task_notification", task_id: "b", status: "failed" });
    expect(tasks.takeContinuation()).toBe(false);
    tasks.receive({ ...start, task_id: "foreground", is_backgrounded: false });
    expect(tasks.backgroundRunning()).toBe(false);
    expect(tasks.stop()).toBe(1);
    expect(tasks.running()).toBe(false);
  });
});
