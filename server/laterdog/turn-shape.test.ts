import { describe, expect, it } from "vitest";

import {
  DECIDE_YOURSELF,
  HAND_OFF_NOW,
  HAND_OFF_NOW_AFTER_REPLY,
  HAND_OFF_NOW_SWARM,
  HAND_OFF_NOW_SWARM_AFTER_REPLY,
  HELPER_IN_BACKGROUND,
  HELPER_IN_BACKGROUND_AFTER_REPLY,
  HELPER_WORKING_AFTER_REPLY,
  HELPER_WORKING_STOP,
  REPLY_FIRST_HELD,
  TurnShape,
} from "./turn-shape.ts";

const pre = (tool_name: string, tool_input: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({ event: "PreToolUse", payload: { tool_name, tool_input, ...extra } });
const post = (extra: Record<string, unknown> = {}) => ({ event: "PostToolUse", payload: { tool_name: "Read", tool_response: "ok", ...extra } });
const reason = (hold: ReturnType<TurnShape["beforeTool"]>) => hold?.output.permissionDecisionReason ?? null;

describe("the shape of a turn the person started", () => {
  it("holds every tool, a plan included, until the person has had a reply, and lets a tapback through", () => {
    const shape = new TurnShape();
    shape.begin("t", { replyFirst: true, handOff: false });
    expect(shape.awaitsReply("t", pre("mcp__agents__set_plan"))).toBe(true);
    expect(reason(shape.beforeTool("t", pre("mcp__agents__set_plan")))).toBe(REPLY_FIRST_HELD);
    expect(reason(shape.beforeTool("t", pre("Bash", { command: "ls" })))).toBe(REPLY_FIRST_HELD);
    expect(shape.beforeTool("t", pre("mcp__agents__react"))).toBeNull();
    expect(shape.beforeTool("t", pre("mcp__agents__send_message"))).toBeNull();
    shape.replied("t");
    expect(shape.awaitsReply("t", pre("Bash"))).toBe(false);
    expect(shape.beforeTool("t", pre("Bash", { command: "ls" }))).toBeNull();
    expect(shape.facts("t")).toMatchObject({ replied: true, held: 2 });
  });

  it("never holds a helper's own tools, a routine's turn or a turn that has ended", () => {
    const shape = new TurnShape();
    shape.begin("t", { replyFirst: true, handOff: true });
    expect(shape.beforeTool("t", pre("Bash", {}, { agent_id: "helper-1" }))).toBeNull();
    shape.begin("r", { replyFirst: false, handOff: false });
    expect(shape.beforeTool("r", pre("Bash"))).toBeNull();
    shape.end("t");
    expect(shape.beforeTool("t", pre("Bash"))).toBeNull();
  });

  it("lets two rounds of the dog's own tool calls run, holds the third, and frees the turn once a background helper has the work", () => {
    const shape = new TurnShape();
    shape.begin("t", { replyFirst: true, handOff: true });
    shape.replied("t");
    expect(shape.beforeTool("t", pre("Read"))).toBeNull();
    expect(shape.beforeTool("t", pre("Grep"))).toBeNull();
    shape.afterTool("t", post());
    shape.afterTool("t", post());
    expect(shape.beforeTool("t", pre("Read"))).toBeNull();
    shape.afterTool("t", post());
    expect(shape.beforeTool("t", pre("mcp__agents__set_plan"))).toBeNull();
    expect(shape.beforeTool("t", pre("Bash", { command: "pnpm test", run_in_background: true }))).toBeNull();
    expect(reason(shape.beforeTool("t", pre("Edit")))).toBe(HAND_OFF_NOW_AFTER_REPLY);
    expect(reason(shape.beforeTool("t", pre("Edit")))).toBe(HAND_OFF_NOW_AFTER_REPLY);
    expect(reason(shape.beforeTool("t", pre("Agent", { prompt: "fix it" })))).toBe(HELPER_IN_BACKGROUND_AFTER_REPLY);
    expect(shape.beforeTool("t", pre("Agent", { prompt: "fix it", run_in_background: true }))).toBeNull();
    expect(shape.beforeTool("t", pre("Edit"))).toBeNull();
    expect(shape.facts("t")).toMatchObject({ handedOff: true, rounds: 3 });
  });

  it("never holds a message to a helper as a third round of its own, and counts it as the work being handed on", () => {
    const shape = new TurnShape();
    shape.begin("t", { replyFirst: true, handOff: true });
    shape.replied("t");
    for (const tool of ["Read", "Grep"]) {
      expect(shape.beforeTool("t", pre(tool))).toBeNull();
      shape.afterTool("t", post());
    }
    expect(shape.beforeTool("t", pre("SendMessage", { to: "helper-1", message: "carry on" }))).toBeNull();
    expect(shape.facts("t")).toMatchObject({ handedOff: true, rounds: 2, held: 0 });
    expect(shape.beforeTool("t", pre("SendMessage", { to: "helper-2", message: "carry on" }))).toBeNull();
    expect(shape.beforeTool("t", pre("Edit"))).toBeNull();
  });

  it("still asks for the first reply before a message to a helper", () => {
    const shape = new TurnShape();
    shape.begin("t", { replyFirst: true, handOff: true, resumesHelpers: true });
    expect(reason(shape.beforeTool("t", pre("SendMessage", { to: "helper-1" })))).toBe(REPLY_FIRST_HELD);
    shape.replied("t");
    expect(shape.beforeTool("t", pre("SendMessage", { to: "helper-1" }))).toBeNull();
  });

  it("asks for a line about the hand-off only while the person has not heard from the dog in this turn", () => {
    const quiet = new TurnShape();
    quiet.begin("t", { replyFirst: false, handOff: true });
    for (const tool of ["Read", "Grep"]) {
      expect(quiet.beforeTool("t", pre(tool))).toBeNull();
      quiet.afterTool("t", post());
    }
    expect(reason(quiet.beforeTool("t", pre("Edit")))).toBe(HAND_OFF_NOW);
    expect(reason(quiet.beforeTool("t", pre("Agent", { prompt: "fix it" })))).toBe(HELPER_IN_BACKGROUND);
    quiet.replied("t");
    expect(reason(quiet.beforeTool("t", pre("Edit")))).toBe(HAND_OFF_NOW_AFTER_REPLY);
    expect(reason(quiet.beforeTool("t", pre("Agent", { prompt: "fix it" })))).toBe(HELPER_IN_BACKGROUND_AFTER_REPLY);
    for (const spoken of [HAND_OFF_NOW_AFTER_REPLY, HELPER_IN_BACKGROUND_AFTER_REPLY]) {
      expect(spoken).toMatch(/end your turn without another message/);
      expect(spoken).not.toMatch(/one line/);
    }
  });

  it("ends the turn of a dog the person has heard from once a helper has the work", () => {
    const shape = new TurnShape();
    shape.begin("t", { replyFirst: true, handOff: true });
    const quiet = { why: "helper-working", output: { hookEventName: "PostToolUse", additionalContext: HELPER_WORKING_AFTER_REPLY }, stopReason: HELPER_WORKING_STOP };
    const started = post({ tool_name: "Agent", tool_input: { prompt: "set up the phone line", run_in_background: true } });
    const followUp = post({ tool_name: "SendMessage", tool_input: { to: "helper-1", message: "use the new voice" } });
    expect(shape.afterTool("t", started)).toBeNull();
    expect(shape.afterTool("t", followUp)).toBeNull();
    shape.replied("t");
    expect(shape.afterTool("t", post())).toBeNull();
    expect(shape.afterTool("t", post({ tool_name: "Agent", tool_input: { prompt: "read the logs" } }))).toBeNull();
    expect(shape.afterTool("t", post({ tool_name: "Bash", tool_input: { command: "pnpm test", run_in_background: true } }))).toBeNull();
    expect(shape.afterTool("t", started)).toEqual(quiet);
    expect(shape.afterTool("t", post({ tool_name: "Task", tool_input: { prompt: "check it", run_in_background: true } }))).toEqual(quiet);
    expect(shape.afterTool("t", followUp)).toEqual(quiet);
    expect(shape.afterTool("t", post({ tool_name: "Agent", tool_input: { run_in_background: true }, agent_id: "helper-1" }))).toBeNull();
    expect(HELPER_WORKING_AFTER_REPLY).toMatch(/end your turn now without another message/i);
    shape.end("t");
    expect(shape.afterTool("t", started)).toBeNull();
  });

  it("keeps the turn going after a follow-up while the person's newest message has no answer", () => {
    const shape = new TurnShape();
    shape.begin("t", { replyFirst: true, handOff: true });
    const followUp = post({ tool_name: "SendMessage", tool_input: { to: "helper-1", message: "make it blue" }, tool_response: { success: true } });
    shape.replied("t");
    shape.personWrote("t");
    expect(shape.afterTool("t", followUp)).toBeNull();
    shape.replied("t");
    expect(shape.afterTool("t", followUp)?.stopReason).toBe(HELPER_WORKING_STOP);
    shape.personWrote("t");
    expect(shape.afterTool("t", post({ tool_name: "mcp__agents__attach_file" }))).toBeNull();
    expect(shape.afterTool("t", followUp)?.stopReason).toBe(HELPER_WORKING_STOP);
  });

  it("keeps the turn going when the follow-up never reached the helper", () => {
    const shape = new TurnShape();
    shape.begin("t", { replyFirst: true, handOff: true });
    shape.replied("t");
    const lost = post({ tool_name: "SendMessage", tool_input: { to: "gone", message: "stop at ten" }, tool_response: { success: false, message: "not delivered" } });
    expect(shape.afterTool("t", lost)).toBeNull();
  });

  it("keeps a turn a dog wrote going once a helper has the work, so its opening line is not the whole answer", () => {
    const shape = new TurnShape();
    shape.begin("task", { replyFirst: false, handOff: false, questions: false, dogWrote: true });
    shape.replied("task");
    expect(shape.afterTool("task", post({ tool_name: "Agent", tool_input: { run_in_background: true } }))).toBeNull();
  });

  it("lets a turn that is told to resume stopped helpers reach every one without a hand-off hold or an early end", () => {
    const shape = new TurnShape();
    shape.begin("t", { replyFirst: true, handOff: true, questions: false, resumesHelpers: true });
    shape.replied("t");
    for (const tool of ["Read", "Grep", "Bash", "Edit"]) {
      expect(shape.beforeTool("t", pre(tool))).toBeNull();
      expect(shape.afterTool("t", post({ tool_name: tool }))).toBeNull();
    }
    for (const to of ["helper-1", "helper-2"]) {
      expect(shape.beforeTool("t", pre("SendMessage", { to }))).toBeNull();
      expect(shape.afterTool("t", post({ tool_name: "SendMessage", tool_input: { to, message: "carry on" } }))).toBeNull();
    }
    expect(shape.beforeTool("t", pre("Agent", { prompt: "finish it", run_in_background: true }))).toBeNull();
    expect(shape.afterTool("t", post({ tool_name: "Agent", tool_input: { prompt: "finish it", run_in_background: true } }))).toBeNull();
    expect(shape.beforeTool("t", pre("Agent", { prompt: "check it" }))).toBeNull();
    expect(shape.facts("t")).toMatchObject({ held: 0, rounds: 0 });
  });

  it("leaves a turn that only carries a routine without the note", () => {
    const shape = new TurnShape();
    shape.begin("r", { replyFirst: false, handOff: false });
    shape.replied("r");
    expect(shape.afterTool("r", post({ tool_name: "Agent", tool_input: { run_in_background: true } }))).toBeNull();
  });

  it("takes a file the dog attaches as its reply and never counts attaching as a round", () => {
    const shape = new TurnShape();
    shape.begin("t", { replyFirst: true, handOff: true });
    const attach = pre("mcp__agents__attach_file", { path: "samples/voicemail-1.mp3" });
    expect(shape.awaitsReply("t", attach)).toBe(false);
    expect(shape.beforeTool("t", attach)).toBeNull();
    expect(shape.facts("t")?.replied).toBe(false);
    shape.afterTool("t", post({ tool_name: "mcp__agents__attach_file" }));
    expect(shape.facts("t")).toMatchObject({ replied: true, rounds: 0, held: 0 });
    for (const tool of ["Read", "Grep"]) {
      expect(shape.beforeTool("t", pre(tool))).toBeNull();
      shape.afterTool("t", post());
    }
    for (let file = 0; file < 6; file += 1) expect(shape.beforeTool("t", attach)).toBeNull();
    expect(shape.facts("t")).toMatchObject({ rounds: 2, held: 0 });
  });

  it("leaves the turn unreplied when a helper attaches a file", () => {
    const shape = new TurnShape();
    shape.begin("t", { replyFirst: true, handOff: true });
    shape.afterTool("t", post({ tool_name: "mcp__agents__attach_file", agent_id: "helper-1" }));
    expect(shape.facts("t")?.replied).toBe(false);
    expect(reason(shape.beforeTool("t", pre("Read")))).toBe(REPLY_FIRST_HELD);
  });

  it("names why it held each tool, so the home's log tells the holds apart", () => {
    const shape = new TurnShape();
    shape.begin("t", { replyFirst: true, handOff: true, questions: false });
    expect(shape.beforeTool("t", pre("AskUserQuestion"))?.why).toBe("question");
    expect(shape.beforeTool("t", pre("Read"))?.why).toBe("reply-first");
    shape.replied("t");
    expect(shape.beforeTool("t", pre("Agent", { prompt: "fix it" }))?.why).toBe("foreground-helper");
    for (const tool of ["Read", "Grep"]) {
      expect(shape.beforeTool("t", pre(tool))).toBeNull();
      shape.afterTool("t", post());
    }
    expect(shape.beforeTool("t", pre("Edit"))?.why).toBe("hand-off");
    expect(shape.facts("t")).toMatchObject({ held: 4, rounds: 3 });
  });

  it("does not count a helper's results as the dog's rounds", () => {
    const shape = new TurnShape();
    shape.begin("t", { replyFirst: false, handOff: true });
    expect(shape.beforeTool("t", pre("Read"))).toBeNull();
    shape.afterTool("t", post({ agent_id: "helper-1" }));
    expect(shape.beforeTool("t", pre("Read"))).toBeNull();
    expect(shape.facts("t")?.rounds).toBe(1);
  });
});

describe("questions the dog asks the person", () => {
  it("holds a question card outside dog setup and lets it through while a new dog is being set up", () => {
    const shape = new TurnShape();
    shape.begin("t", { replyFirst: false, handOff: false, questions: false });
    expect(reason(shape.beforeTool("t", pre("AskUserQuestion")))).toBe(DECIDE_YOURSELF);
    expect(reason(shape.beforeTool("t", pre("mcp__codex__request_user_input")))).toBe(DECIDE_YOURSELF);
    expect(shape.beforeTool("t", pre("Bash"))).toBeNull();
    shape.begin("new", { replyFirst: false, handOff: false, questions: true });
    expect(shape.beforeTool("new", pre("AskUserQuestion"))).toBeNull();
  });
});

describe("work handed to a swarm or to tasks", () => {
  const atThirdRound = (swarm: boolean) => {
    const shape = new TurnShape();
    shape.begin("t", { replyFirst: false, handOff: true, swarm });
    for (const tool of ["Read", "Grep"]) {
      expect(shape.beforeTool("t", pre(tool))).toBeNull();
      shape.afterTool("t", post());
    }
    return shape;
  };

  it("names start_swarm in the refusal only for a dog that has it", () => {
    const shape = atThirdRound(true);
    expect(reason(shape.beforeTool("t", pre("Edit")))).toBe(HAND_OFF_NOW_SWARM);
    shape.replied("t");
    expect(reason(shape.beforeTool("t", pre("Edit")))).toBe(HAND_OFF_NOW_SWARM_AFTER_REPLY);
    expect(reason(atThirdRound(false).beforeTool("t", pre("Edit")))).toBe(HAND_OFF_NOW);
    for (const refusal of [HAND_OFF_NOW_SWARM, HAND_OFF_NOW_SWARM_AFTER_REPLY]) {
      expect(refusal).toContain("to start_swarm when it splits into independent parts, otherwise to a background helper");
    }
    for (const refusal of [HAND_OFF_NOW, HAND_OFF_NOW_AFTER_REPLY]) expect(refusal).not.toContain("start_swarm");
    expect(HAND_OFF_NOW_SWARM).toContain("Tell the person in one line that you started");
    expect(HAND_OFF_NOW_SWARM_AFTER_REPLY).toMatch(/end your turn without another message/);
    expect(HAND_OFF_NOW_SWARM_AFTER_REPLY).not.toMatch(/one line/);
  });

  it.each(["mcp__agents__start_swarm", "mcp__agents__start_tasks", "start_swarm", "start_tasks"])("lifts the hold once %s has run, and leaves the turn open", (tool) => {
    const shape = atThirdRound(true);
    shape.replied("t");
    expect(shape.beforeTool("t", pre(tool))).toBeNull();
    expect(shape.beforeTool("t", pre("Edit"))?.why).toBe("hand-off");
    expect(shape.afterTool("t", post({ tool_name: tool }))).toBeNull();
    expect(shape.facts("t")?.handedOff).toBe(true);
    expect(shape.beforeTool("t", pre("Edit"))).toBeNull();
  });

  it("keeps the hold when a helper or another server's tool starts them", () => {
    const shape = atThirdRound(true);
    shape.afterTool("t", post({ tool_name: "mcp__agents__start_swarm", agent_id: "helper-1" }));
    shape.afterTool("t", post({ tool_name: "mcp__queue__start_tasks" }));
    expect(shape.facts("t")?.handedOff).toBe(false);
    expect(shape.beforeTool("t", pre("Edit"))?.why).toBe("hand-off");
  });
});
