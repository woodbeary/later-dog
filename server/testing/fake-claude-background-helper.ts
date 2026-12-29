interface BackgroundHelperHost {
  out(event: unknown): void;
  endTurn(): void;
  sessionId: string;
  model: string;
}

export const BACKGROUND_HELPER_LABEL = "Pull every LF IQ result";
export const BACKGROUND_HELPER_OPENING = "On it, pulling every loan now.";
export const BACKGROUND_HELPER_SETTLED = "The helper is already back.";
export const BACKGROUND_HELPER_CHECK_IN = "Checked the helper and its log: 20,550 loans so far and still going.";

export function createBackgroundHelper(host: BackgroundHelperHost): (prompt: string) => Promise<void> {
  let round = 0;
  let sequence = 0;
  const emit = (event: Record<string, unknown>) => host.out({ ...event, session_id: host.sessionId, uuid: `background-helper-${round}-${++sequence}` });
  const say = (text: string) => emit({ type: "assistant", parent_tool_use_id: null, message: { id: `background-helper-message-${round}-${sequence + 1}`, role: "assistant", model: host.model, content: [{ type: "text", text }], usage: { input_tokens: 40, output_tokens: 8 } } });
  const finish = (text: string) => {
    emit({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: text, num_turns: 1, total_cost_usd: 0.001, usage: { input_tokens: 40, output_tokens: 8 } });
    host.endTurn();
  };
  return async () => {
    round += 1;
    if (round > 1) {
      say(BACKGROUND_HELPER_CHECK_IN);
      finish(BACKGROUND_HELPER_CHECK_IN);
      return;
    }
    say(BACKGROUND_HELPER_OPENING);
    const invocation = "background-helper-agent-1";
    const prompt = "Run the LF IQ enrichment over every loan and log progress to ~/lf2/progress.log.";
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: "background-helper-agent-call", role: "assistant", model: host.model, content: [{ type: "tool_use", id: invocation, name: "Agent", input: { description: BACKGROUND_HELPER_LABEL, prompt, run_in_background: true } }] } });
    emit({ type: "system", subtype: "task_started", task_id: "background-helper-task", run_id: "background-helper-run", tool_use_id: invocation, task_type: "local_agent", description: BACKGROUND_HELPER_LABEL, prompt, is_backgrounded: true });
    emit({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: invocation, content: "Async agent launched successfully." }] } });
    if (process.env.FAKE_CLAUDE_HELPER_SETTLES !== "1") return finish(BACKGROUND_HELPER_OPENING);
    emit({ type: "system", subtype: "task_updated", task_id: "background-helper-task", patch: { status: "completed" } });
    say(BACKGROUND_HELPER_SETTLED);
    finish(BACKGROUND_HELPER_SETTLED);
  };
}
