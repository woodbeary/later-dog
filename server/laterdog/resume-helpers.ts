export const STOPPED_HELPERS_NOTE =
  "Any helpers or background commands that turn was running have stopped: check what each one finished. " +
  "If you have the SendMessage tool, do not start a stopped helper over: send it a message to carry on from where it stopped, " +
  "using the agent id from the result that started it or from check_helpers. " +
  "Resume one or two at a time so the account's usage is not spent all at once, and start a new helper only if that message is refused. " +
  "Without SendMessage, start the unfinished work again. Start again any command that is still needed.";

export const CUT_HELPERS_NAMED = 8;

export function namedHelpers(labels: readonly string[]): string {
  const named = labels.slice(0, CUT_HELPERS_NAMED).map((label) => `"${label.replace(/\s+/g, " ").trim().slice(0, 80)}"`).join(", ");
  return labels.length > CUT_HELPERS_NAMED ? `${named} and ${labels.length - CUT_HELPERS_NAMED} more` : named;
}

export const tellsToResumeHelpers = (prompt: string): boolean => prompt.includes(STOPPED_HELPERS_NOTE);
