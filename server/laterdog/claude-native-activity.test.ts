import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { NativeObservation } from "../../shared/native-runs.ts";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import { ClaudeNativeActivity, claudeSearchLinks } from "./claude-native-activity.ts";
import { NativeRunProjector } from "./native-run-projector.ts";
import { ensureNativeRuns, NativeRunStore } from "./native-run-store.ts";

const databases: DatabaseSync[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });

function recorded() {
  const database = new DatabaseSync(":memory:");
  databases.push(database);
  ensureNativeRuns(database);
  const store = new NativeRunStore({ read: <T>(fn: (database: DatabaseSync) => T): T => fn(database), write: <T>(fn: (database: DatabaseSync) => T): T => fn(database) });
  const projector = new NativeRunProjector(store, () => undefined);
  let clock = 1_000;
  let sequence = 0;
  const native = new ClaudeNativeActivity(observation => {
    projector.observe({ eventId: `native-${++sequence}`, threadId: "chat", provider: "claude", providerInstanceId: "account-a", turnId: "turn-1", createdAt: new Date(clock).toISOString(), type: "native.observed", observation } as RuntimeEvent);
  }, { version: "2.1.293", sessionId: "session", now: () => clock });
  const helper = (nativeId: string) => store.list("chat").runs[0]!.actors.find(actor => actor.nativeId === nativeId)!;
  return { native, helper, at: (ms: number) => { clock = ms; } };
}

function fixture(now: () => number = () => 100) {
  const observations: NativeObservation[] = [];
  const native = new ClaudeNativeActivity(observation => observations.push(observation), { version: "2.1.293", sessionId: "session", now });
  const actors = () => observations.flatMap(row => row.kind === "actor" ? [row.actor] : []);
  const activities = () => observations.flatMap(row => row.kind === "activity" ? [row.activity] : []);
  const latestActor = (nativeId: string) => actors().filter(actor => actor.nativeId === nativeId).at(-1)!;
  return { native, observations, actors, activities, latestActor };
}

const start = (task = "agent-a", run = "run-01", extra: Record<string, unknown> = {}) => ({ type: "system", subtype: "task_started", task_id: task, run_id: run, task_type: "local_agent", tool_use_id: `spawn-${task}-${run}`, description: "Check the sources", spawn_depth: 1, ...extra });
const assistant = (uuid: string, content: unknown[], extra: Record<string, unknown> = {}) => ({ type: "assistant", uuid, message: { id: `message-${uuid}`, content }, ...extra });

describe("Claude native activity", () => {
  it("coalesces streamed snapshots by time or growth, flushes completion and stops repeating a clipped preview", () => {
    let at = 100;
    const f = fixture(() => at);
    const frame = (event: Record<string, unknown>) => f.native.receive({ type: "stream_event", event });
    const delta = (value: string) => frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: value } });
    frame({ type: "message_start", message: { id: "streamed" } });
    frame({ type: "content_block_start", index: 0, content_block: { type: "text" } });
    delta("a");
    for (let index = 0; index < 999; index++) delta("a");
    expect(f.activities()).toHaveLength(1);
    at += 150;
    delta("b");
    expect(f.activities()).toHaveLength(2);
    delta("c".repeat(1_024));
    expect(f.activities()).toHaveLength(3);
    delta("d".repeat(25_000));
    expect(f.activities()).toHaveLength(4);
    for (let index = 0; index < 100; index++) { at += 200; delta("e"); }
    expect(f.activities()).toHaveLength(4);
    frame({ type: "content_block_stop", index: 0 });
    expect(f.activities()).toHaveLength(5);
    expect(f.activities().at(-1)).toMatchObject({ state: "done", truncated: true, text: ("a".repeat(1_000) + "b" + "c".repeat(1_024) + "d".repeat(25_000)).slice(0, 24_000) });
  });

  it("flushes the complete final text even when the last tokens were coalesced", () => {
    const f = fixture();
    const delta = (value: string) => f.native.receive({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: value } } });
    delta("First");
    delta(" and last");
    expect(f.activities()).toHaveLength(1);
    f.native.receive({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
    expect(f.activities().at(-1)).toMatchObject({ text: "First and last", state: "done" });
  });

  it("records warnings as settled notices without claiming work is waiting", () => {
    const f = fixture();
    f.native.receive(assistant("tool", [{ type: "tool_use", id: "search", name: "WebSearch", input: { query: "sources" } }]));
    f.native.receive({ type: "system", subtype: "warning", uuid: "warning", message: "A plugin was skipped" });
    expect(f.activities().at(-1)).toMatchObject({ kind: "notice", label: "Claude warning", state: "done", endedAt: 100 });
    expect(f.activities().find(activity => activity.kind === "search")?.state).toBe("running");
  });

  it("correlates nested child transcripts, reasoning and searches with their task runs", () => {
    const f = fixture();
    f.native.receive(start());
    const parent = f.latestActor("agent-a");
    f.native.receive(start("agent-b", "run-01", { parent_task_id: "agent-a", spawn_depth: 2, prompt: "Check official documentation against the implementation." }));
    const child = f.latestActor("agent-b");
    expect(child).toMatchObject({ parentId: parent.id, kind: "subagent", generation: "run-01", state: "running" });
    const scope = { agent_id: "agent-b", parent_tool_use_id: "spawn-agent-b-run-01" };
    f.native.receive(assistant("child", [{ type: "thinking", thinking: "Compare official sources" }, { type: "text", text: "I found the specification" }, { type: "tool_use", id: "search", name: "WebSearch", input: { query: "native session protocol" } }], scope));
    f.native.receive({ type: "user", uuid: "search-result", ...scope, message: { content: [{ type: "tool_result", tool_use_id: "search", content: [{ type: "text", text: "Found it" }] }] }, tool_use_result: { query: "native session protocol", results: [{ content: [{ title: "Specification", url: "https://example.com/spec" }] }] } });
    expect(f.activities()).toEqual(expect.arrayContaining([
      expect.objectContaining({ actorId: child.id, kind: "reasoning", text: "Compare official sources" }),
      expect.objectContaining({ actorId: child.id, kind: "message", text: "I found the specification" }),
      expect.objectContaining({ actorId: child.id, kind: "search", state: "done", links: [{ title: "Specification", url: "https://example.com/spec" }] }),
    ]));
    expect(f.native.actorForRequest({ toolUseId: "search" })).toBe(child.id);
    expect(f.activities().some(activity => activity.actorId === "parent")).toBe(false);
    f.native.receive({ type: "system", subtype: "task_progress", task_id: "agent-b", run_id: "run-01", description: "Reading the specification" });
    expect(f.latestActor("agent-b")).toMatchObject({ task: "Check official documentation against the implementation.", activity: "Reading the specification" });
  });

  it("uses the SDK-guaranteed lexical run order to open resumes and ignore older-run state", () => {
    const f = fixture();
    f.native.receive(start());
    const first = f.latestActor("agent-a").id;
    f.native.receive({ type: "system", subtype: "task_notification", task_id: "agent-a", run_id: "run-01", status: "completed" });
    f.native.receive(start("agent-a", "run-02"));
    const second = f.latestActor("agent-a");
    expect(second.id).not.toBe(first);
    expect(second).toMatchObject({ state: "running", generation: "run-02" });
    expect(second.endedAt).toBeUndefined();
    f.native.receive({ type: "system", subtype: "task_notification", task_id: "agent-a", run_id: "run-01", status: "failed" });
    expect(f.latestActor("agent-a")).toEqual(second);
    f.native.receive(assistant("late-message", [{ type: "text", text: "Previous run detail" }], { agent_id: "agent-a", parent_tool_use_id: "spawn-agent-a-run-01" }));
    expect(f.activities().at(-1)?.actorId).toBe(first);
  });

  it("keeps agent_id-only messages uncertain because persistent agent identity does not identify their run", () => {
    const f = fixture();
    f.native.receive(start());
    f.native.receive(assistant("uncertain", [{ type: "text", text: "Native child detail" }], { agent_id: "agent-a" }));
    const uncertain = f.actors().at(-1)!;
    expect(uncertain.id).not.toBe(f.actors()[0]!.id);
    expect(uncertain.activity).toContain("attribution unavailable");
    expect(f.activities().at(-1)?.actorId).toBe(uncertain.id);
  });

  it("uses the exact spawning invocation when a nested child's parent has since resumed", () => {
    const f = fixture();
    f.native.receive(start("parent-task", "run-01"));
    const firstParent = f.latestActor("parent-task");
    f.native.receive(assistant("spawn-child", [{ type: "tool_use", id: "spawn-child-run-01", name: "Agent", input: { description: "Child work" } }], { agent_id: "parent-task", parent_tool_use_id: "spawn-parent-task-run-01" }));
    f.native.receive({ type: "system", subtype: "task_notification", task_id: "parent-task", run_id: "run-01", status: "completed" });
    f.native.receive(start("parent-task", "run-02"));
    f.native.receive(start("child", "run-01", { parent_task_id: "parent-task", spawn_depth: 2 }));
    expect(f.latestActor("child").parentId).toBe(firstParent.id);
    expect(f.latestActor("child").parentId).not.toBe(f.latestActor("parent-task").id);
    f.native.receive({ type: "system", subtype: "task_progress", task_id: "child", run_id: "run-01", parent_task_id: "parent-task", description: "Finishing child work" });
    expect(f.latestActor("child").parentId).toBe(firstParent.id);
  });

  it("deduplicates wrapper UUIDs without dropping distinct blocks sharing a model message ID", () => {
    const f = fixture();
    const one = { ...assistant("one", [{ type: "text", text: "First block" }]), message: { id: "same", content: [{ type: "text", text: "First block" }] } };
    f.native.receive(one);
    f.native.receive(one);
    f.native.receive({ ...one, uuid: "two", message: { id: "same", content: [{ type: "text", text: "Second block" }] } });
    expect(f.activities().map(row => row.text)).toEqual(["First block", "Second block"]);
    expect(new Set(f.activities().map(row => row.id)).size).toBe(2);
  });

  it("reconciles streamed parent reasoning with its final block and retains withheld reasoning as unavailable", () => {
    const f = fixture();
    const send = (event: unknown) => f.native.receive({ type: "stream_event", event });
    send({ type: "message_start", message: { id: "message" } });
    send({ type: "content_block_start", index: 0, content_block: { type: "thinking" } });
    send({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Checking " } });
    send({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "results" } });
    send({ type: "content_block_stop", index: 0 });
    f.native.receive({ type: "assistant", uuid: "final", message: { id: "message", content: [{ type: "thinking", thinking: "Checking results" }, { type: "redacted_thinking", data: "never-render-this" }] } });
    const reasoning = f.activities().filter(row => row.text === "Checking results");
    expect(new Set(reasoning.map(row => row.id)).size).toBe(1);
    expect(reasoning.at(-1)?.state).toBe("done");
    expect(f.activities().at(-1)?.label).toBe("Thinking unavailable");
    expect(JSON.stringify(f.observations)).not.toContain("never-render-this");
  });

  it("separates paused, killed and non-agent task identities and does not invent snapshot outcomes", () => {
    const f = fixture();
    f.native.receive(start("shell", "01", { task_type: "local_bash", is_backgrounded: false }));
    expect(f.latestActor("shell").kind).toBe("task");
    f.native.receive({ type: "system", subtype: "task_updated", task_id: "shell", run_id: "01", patch: { status: "paused", is_backgrounded: true } });
    expect(f.latestActor("shell")).toMatchObject({ state: "paused", background: true });
    f.native.receive({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "shell", run_id: "01", task_type: "local_bash" }] });
    f.native.receive({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    expect(f.actors().at(-1)).toMatchObject({ state: "waiting", activity: expect.stringContaining("outcome not reported") });
    f.native.receive({ type: "system", subtype: "task_updated", task_id: "shell", run_id: "01", patch: { status: "killed" } });
    expect(f.latestActor("shell").state).toBe("stopped");
    f.native.receive(start("shell", "01", { task_type: "local_bash" }));
    expect(f.latestActor("shell").state).toBe("stopped");
  });

  it("stops every helper still open when its session ends and keeps finished outcomes", () => {
    const f = fixture();
    f.native.receive(start("agent-a", "run-01", { is_backgrounded: true }));
    f.native.receive(start("agent-b", "run-01", { is_backgrounded: true }));
    f.native.receive(start("agent-c", "run-01"));
    f.native.receive({ type: "system", subtype: "task_notification", task_id: "agent-c", run_id: "run-01", status: "completed", summary: "Found it" });
    f.native.receive({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "agent-a", run_id: "run-01", task_type: "local_agent" }, { task_id: "agent-b", run_id: "run-01", task_type: "local_agent" }] });
    f.native.receive({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "agent-a", run_id: "run-01", task_type: "local_agent" }] });
    expect(f.latestActor("agent-b").state).toBe("waiting");
    f.native.stopAll();
    expect(f.latestActor("agent-a")).toMatchObject({ state: "stopped", background: true, endedAt: 100 });
    expect(f.latestActor("agent-b")).toMatchObject({ state: "stopped", endedAt: 100 });
    expect(f.latestActor("agent-c")).toMatchObject({ state: "done", summary: "Found it" });
    expect(f.actors().filter(row => row.nativeId === "agent-c")).toHaveLength(2);
  });

  it("keeps startup failures, retries and hook progress observable", () => {
    const f = fixture();
    f.native.receive({ type: "system", subtype: "init", uuid: "init", model: "test", plugin_errors: [{ plugin: "review", message: "Dependency missing" }], mcp_server_errors: [{ name: "search", message: "Invalid config" }] });
    f.native.receive({ type: "system", subtype: "api_retry", uuid: "retry", attempt: 2, retry_delay_ms: 100, error: "overloaded" });
    f.native.receive({ type: "system", subtype: "hook_started", uuid: "hook-start", hook_id: "h1", hook_name: "SessionStart" });
    f.native.receive({ type: "system", subtype: "hook_response", uuid: "hook-finish", hook_id: "h1", hook_name: "SessionStart", exit_code: 1, stderr: "Hook failed" });
    expect(f.activities().filter(row => row.state === "failed")).toHaveLength(3);
    expect(new Set(f.activities().filter(row => row.kind === "hook").map(row => row.id)).size).toBe(1);
    expect(f.activities().find(row => row.label === "Claude retry 2")?.state).toBe("waiting");
  });

  it("preserves native workflow agents and task usage without claiming total tokens are output tokens", () => {
    const f = fixture();
    f.native.receive(start("workflow", "01", { task_type: "local_workflow", workflow_progress: [{ type: "workflow_agent", agentId: "checker", label: "Checker", state: "running", phaseTitle: "Review", lastToolName: "Read" }], usage: { total_tokens: 42, tool_uses: 2 } }));
    const parent = f.latestActor("workflow");
    expect(f.actors().at(-1)).toMatchObject({ kind: "subagent", parentId: parent.id, nativeId: "checker", task: "Review" });
    expect(f.activities().at(-1)).toMatchObject({ actorId: parent.id, label: "Reported task usage", output: "42 total tokens · 2 tool uses" });
    expect(parent.usage?.output).toBeUndefined();
  });

  it("closes out the workflow's own agents when the workflow is stopped without a last report from them", () => {
    const f = fixture();
    f.native.receive(start("workflow", "01", { task_type: "local_workflow", workflow_progress: [{ type: "workflow_agent", agentId: "checker", label: "Checker", state: "running" }] }));
    f.native.receive({ type: "system", subtype: "task_updated", task_id: "workflow", patch: { status: "killed" } });
    expect(f.actors().filter(actor => actor.label === "Checker").at(-1)).toMatchObject({ state: "stopped", endedAt: expect.any(Number) });
  });

  it("ends parent retries and thinking estimates only when parent work resumes", () => {
    const f = fixture();
    f.native.receive({ type: "system", subtype: "api_retry", uuid: "retry", attempt: 1 });
    f.native.receive({ type: "system", subtype: "thinking_tokens", estimated_tokens: 42, user_message_uuid: "turn" });
    f.native.receive(assistant("child", [{ type: "text", text: "Child progress" }], { agent_id: "child" }));
    expect(f.activities().filter(row => row.actorId === "parent").map(row => row.state)).toEqual(["waiting", "running"]);
    f.native.receive(assistant("parent", [{ type: "text", text: "Parent resumed" }]));
    const parent = [...new Map(f.activities().filter(row => row.actorId === "parent").map(row => [row.id, row])).values()];
    expect(parent.every(row => row.state === "done")).toBe(true);
    const firstThinking = parent.find(row => row.kind === "reasoning")!;
    expect(firstThinking.text).toBe("42 estimated thinking tokens");
    f.native.receive({ type: "system", subtype: "thinking_tokens", estimated_tokens: 64, user_message_uuid: "turn" });
    expect(f.activities().at(-1)?.id).not.toBe(firstThinking.id);
    f.native.receive({ type: "result", is_error: false });
    expect(f.activities().at(-1)?.state).toBe("done");
  });

  it("bounds search structures and excludes executable and credential-bearing URLs", () => {
    const links = claudeSearchLinks({ results: [{ url: "javascript:alert(1)", title: "Bad" }, { url: "https://user:password@example.com", title: "Private" }, ...Array.from({ length: 80 }, (_, index) => ({ title: `Result ${index}`, url: `https://example.com/${index}` }))] });
    expect(links).toHaveLength(30);
    expect(links.every(link => link.url.startsWith("https://example.com/"))).toBe(true);
    const f = fixture();
    f.native.receive(assistant("large", [{ type: "text", text: "x".repeat(30_000) }]));
    expect(f.activities()[0]).toMatchObject({ truncated: true, text: "x".repeat(24_000) });
  });
});

describe("what a Claude step is about", () => {
  it("names each step in plain words when the call starts and keeps the raw tool name as its label", () => {
    const f = fixture();
    f.native.receive(assistant("tools", [
      { type: "tool_use", id: "bash", name: "Bash", input: { command: "pnpm test order-form", description: "Run the order form tests" } },
      { type: "tool_use", id: "bare", name: "Bash", input: { command: "rm -rf build" } },
      { type: "tool_use", id: "task", name: "Task", input: { description: "Check the spring menu", prompt: "Read every menu file" } },
      { type: "tool_use", id: "read", name: "Read", input: { file_path: "/srv/shop/src/OrderForm.tsx" } },
      { type: "tool_use", id: "write", name: "Write", input: { file_path: "/srv/shop/server/order-store.ts", content: "x" } },
      { type: "tool_use", id: "edit", name: "Edit", input: { file_path: "docs/spring-menu.md", old_string: "a", new_string: "b" } },
      { type: "tool_use", id: "readme", name: "Read", input: { file_path: "README.md" } },
      { type: "tool_use", id: "grep", name: "Grep", input: { pattern: "pickup" } },
      { type: "tool_use", id: "search", name: "WebSearch", input: { query: "pickup times" } },
      { type: "tool_use", id: "fetch", name: "WebFetch", input: { url: "https://www.stripe.com/docs", prompt: "Read it" } },
      { type: "tool_use", id: "plan", name: "TodoWrite", input: { todos: [] } },
    ]));
    expect(f.activities().map(activity => [activity.label, activity.subject])).toEqual([
      ["Bash", "Run the order form tests"],
      ["Bash", undefined],
      ["Task", "Check the spring menu"],
      ["Read", "order form"],
      ["Write", "order store"],
      ["Edit", "spring menu"],
      ["Read", "readme"],
      ["Grep", "pickup"],
      ["WebSearch: pickup times", "pickup times"],
      ["WebFetch: https://www.stripe.com/docs", "stripe.com"],
      ["TodoWrite", undefined],
    ]);
    expect(f.activities()[1]).not.toHaveProperty("subject");
    f.native.receive({ type: "user", uuid: "bash-result", message: { content: [{ type: "tool_result", tool_use_id: "bash", content: "ok" }] } });
    expect(f.activities().at(-1)).toMatchObject({ label: "Bash", state: "done", subject: "Run the order form tests" });
  });

  it("marks a step that ran and failed as failed, and a step later.dog held back as not failed", () => {
    const f = fixture();
    f.native.receive(assistant("two", [
      { type: "tool_use", id: "missing", name: "Read", input: { file_path: "/work/missing.md" } },
      { type: "tool_use", id: "held", name: "Read", input: { file_path: "/work/notes.md" } },
    ]));
    f.native.receive({ type: "user", uuid: "missing-result", message: { content: [{ type: "tool_result", tool_use_id: "missing", is_error: true, content: "File does not exist." }] } });
    expect(f.activities().at(-1)).toMatchObject({ label: "Read", state: "failed" });
    f.native.receive({ type: "user", uuid: "held-result", message: { content: [{ type: "tool_result", tool_use_id: "held", is_error: true, content: "PreToolUse:Read hook error: Not run yet: the person has not heard from you in this turn. Send them one short line now, the answer or what you are doing, then call this tool again." }] } });
    expect(f.activities().at(-1)).toMatchObject({ label: "Read", state: "done" });
  });

  it("says what kind of step each call is from its whole input, and when it ran on the person's Mac", () => {
    const f = fixture();
    f.native.receive(assistant("kinds", [
      { type: "tool_use", id: "bash", name: "Bash", input: { command: "pnpm test" } },
      { type: "tool_use", id: "folder", name: "mcp__agents__folder", input: { action: "edit", path: "menus/spring-menu.md", old_text: "a", new_text: "b" } },
      { type: "tool_use", id: "list", name: "mcp__agents__folder", input: { action: "list", path: "menus" } },
      { type: "tool_use", id: "mac-read", name: "mcp__agents__shared_computer", input: { action: "read_file", path: "/Users/me/Desktop/order-form.txt" } },
      { type: "tool_use", id: "mac-screen", name: "mcp__agents__shared_computer", input: { action: "computer_call", tool: "screenshot" } },
      { type: "tool_use", id: "mac-run", name: "mcp__agents__run_on_computer", input: { computer: "mac", command: "ls" } },
      { type: "tool_use", id: "cloud-run", name: "mcp__agents__run_on_computer", input: { command: "ls" } },
      { type: "tool_use", id: "github", name: "mcp__claude_ai_GitHub__get_issue", input: { number: 4 } },
    ]));
    expect(f.activities().map(activity => [activity.outcome, activity.onMac ?? false, activity.subject])).toEqual([
      ["command", false, undefined],
      ["edit", false, "spring menu"],
      ["list", false, "menus"],
      ["read", true, "order form"],
      ["computer", true, undefined],
      ["command", true, undefined],
      ["cloud", false, undefined],
      ["tool", false, undefined],
    ]);
  });

  it("gives no subject to a description holding a secret-looking token and cuts a long one to 120 characters", () => {
    const f = fixture();
    const description = "Run the order form tests again ".repeat(10).slice(0, 300);
    f.native.receive(assistant("described", [
      { type: "tool_use", id: "deploy", name: "Bash", input: { command: "deploy", description: "Deploy with key sk-test-notarealkey0000000000 to staging" } },
      { type: "tool_use", id: "long", name: "Bash", input: { command: "pnpm test", description } },
    ]));
    const [deploy, long] = f.activities();
    expect(deploy).not.toHaveProperty("subject");
    expect(long!.subject).toBe(description.slice(0, 120));
  });
});

describe("when a Claude helper last moved", () => {
  it("moves on the helper's task progress and updates, and not on a background list that only names it", () => {
    let clock = 1_000;
    const f = fixture(() => clock);
    f.native.receive(start());
    expect(f.latestActor("agent-a").lastActivityAt).toBeUndefined();
    clock = 5_000;
    f.native.receive({ type: "system", subtype: "task_progress", task_id: "agent-a", run_id: "run-01", description: "Reading the specification" });
    expect(f.latestActor("agent-a").lastActivityAt).toBe(5_000);
    clock = 9_000;
    f.native.receive({ type: "system", subtype: "task_updated", task_id: "agent-a", run_id: "run-01", patch: { is_backgrounded: true } });
    expect(f.latestActor("agent-a").lastActivityAt).toBe(9_000);
    clock = 12_000;
    f.native.receive({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "agent-a", run_id: "run-01", status: "running" }] });
    expect(f.latestActor("agent-a").lastActivityAt).toBe(9_000);
  });

  it("moves when the helper's own step starts or ends, and a later report about the helper cannot move it back", () => {
    const f = recorded();
    f.native.receive(start());
    expect(f.helper("agent-a").lastActivityAt).toBeUndefined();
    f.at(5_000);
    f.native.receive({ type: "system", subtype: "task_progress", task_id: "agent-a", run_id: "run-01", description: "Reading" });
    expect(f.helper("agent-a").lastActivityAt).toBe(5_000);
    const scope = { agent_id: "agent-a", parent_tool_use_id: "spawn-agent-a-run-01" };
    f.at(8_000);
    f.native.receive(assistant("child-read", [{ type: "tool_use", id: "read", name: "Read", input: { file_path: "/srv/menu/spring-menu.md" } }], scope));
    expect(f.helper("agent-a").lastActivityAt).toBe(8_000);
    f.at(11_000);
    f.native.receive({ type: "user", uuid: "read-result", ...scope, message: { content: [{ type: "tool_result", tool_use_id: "read", content: "Spring menu" }] } });
    expect(f.helper("agent-a").lastActivityAt).toBe(11_000);
    f.at(14_000);
    f.native.receive(assistant("parent-text", [{ type: "text", text: "Waiting for the helper" }]));
    f.native.receive({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "agent-a", run_id: "run-01", status: "running" }] });
    expect(f.helper("agent-a").lastActivityAt).toBe(11_000);
  });
});

describe("a tool call the model is still writing", () => {
  const frame = (f: ReturnType<typeof fixture>, event: Record<string, unknown>, extra: Record<string, unknown> = {}) => f.native.receive({ type: "stream_event", event, ...extra });
  const begins = (f: ReturnType<typeof fixture>, toolId: string, name: string, extra: Record<string, unknown> = {}) =>
    frame(f, { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: toolId, name, input: {} } }, extra);

  it("opens the step when the call starts in the stream, and keeps that start when the whole call and its result arrive", () => {
    let at = 100;
    const f = fixture(() => at);
    frame(f, { type: "message_start", message: { id: "m1" } });
    begins(f, "toolu_1", "Write");
    const opened = f.activities().at(-1)!;
    expect(opened).toMatchObject({ actorId: "parent", kind: "tool", label: "Write", outcome: "wrote", state: "running", startedAt: 100 });
    at = 9_000;
    f.native.receive(assistant("a1", [{ type: "tool_use", id: "toolu_1", name: "Write", input: { file_path: "/site/menu.html", content: "<h1>Menu</h1>" } }]));
    const whole = f.activities().at(-1)!;
    expect(whole).toMatchObject({ id: opened.id, state: "running", startedAt: 100 });
    expect(whole.input).toContain("menu.html");
    at = 9_500;
    f.native.receive({ type: "user", uuid: "u1", message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "saved" }] } });
    expect(f.activities().at(-1)).toMatchObject({ id: opened.id, state: "done", startedAt: 100, endedAt: 9_500 });
    frame(f, { type: "message_start", message: { id: "m2" } });
    expect(f.activities().at(-1)).toMatchObject({ id: opened.id, state: "done" });
  });

  it("knows a web search from its first frame", () => {
    const f = fixture();
    begins(f, "toolu_2", "WebSearch");
    expect(f.activities().at(-1)).toMatchObject({ kind: "search", label: "WebSearch", outcome: "web", state: "running" });
  });

  it("puts away, out of the step list, a call that never arrived when the next message starts or the turn ends", () => {
    const f = fixture();
    begins(f, "toolu_3", "Bash");
    const opened = f.activities().at(-1)!;
    frame(f, { type: "message_start", message: { id: "m2" } });
    expect(f.activities().at(-1)).toMatchObject({ id: opened.id, outcome: "quiet", state: "stopped", endedAt: 100 });
    begins(f, "toolu_4", "Bash");
    const second = f.activities().at(-1)!;
    f.native.receive({ type: "result", uuid: "r1", subtype: "success", is_error: false });
    expect(f.activities().at(-1)).toMatchObject({ id: second.id, outcome: "quiet", state: "stopped" });
  });

  it("leaves a helper's stream to the helper's own finished blocks", () => {
    const f = fixture();
    begins(f, "toolu_5", "Read", { parent_tool_use_id: "spawn-1" });
    expect(f.activities()).toEqual([]);
  });
});
