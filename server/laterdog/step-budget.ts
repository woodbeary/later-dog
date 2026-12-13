export const MAX_CHAT_ROUNDS = 64;
export const MAX_TURN_TOOL_CALLS = 200;
export const FINAL_STEPS = 4;

export interface StepBudget {
  readonly rounds: number;
  readonly toolCalls: number;
}

export const LIMITED_STEPS: StepBudget = { rounds: MAX_CHAT_ROUNDS, toolCalls: MAX_TURN_TOOL_CALLS };
export const UNLIMITED_STEPS: StepBudget = { rounds: Number.POSITIVE_INFINITY, toolCalls: Number.POSITIVE_INFINITY };

export const stepBudget = (unlimited: boolean | undefined): StepBudget => unlimited ? UNLIMITED_STEPS : LIMITED_STEPS;

export const stoppedAfter = (count: string) =>
  `Stopped after ${count} without a final answer. The steps so far already ran, so ask only for what's left.`;

export const stepsLeft = (budget: StepBudget, round: number, toolCalls: number) =>
  Math.min(budget.rounds - round, budget.toolCalls - toolCalls);

export const stepsEnding = (left: number) => left <= 1
  ? "This is the last step for this request. Answer now with what you have found, and say plainly what you could not find or did not finish."
  : `You have ${left} steps left for this request. Finish now: answer with what you have found, say plainly what you could not find or did not finish, and use a tool only if one last step is essential.`;

const SPENT = /\bStopped after \d+ (?:steps|tool calls) without a final answer\b/;

export const stepBudgetSpent = (text: string) => SPENT.test(text);
