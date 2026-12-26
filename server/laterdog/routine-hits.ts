import { isRoutinePrompt } from "../../shared/routine-prompt.ts";

interface Row {
  id: string;
  role: string;
  fromRoutine?: boolean;
  ownersRoutine?: boolean;
}

export function withoutRoutinePrompts<Hit extends { threadId: string; messageId: string; role: string }>(
  hits: readonly Hit[],
  messagesOf: (threadId: string) => readonly Row[],
): Hit[] {
  const prompts = new Map<string, Set<string>>();
  return hits.filter((hit) => {
    if (hit.role !== "user") return true;
    let ids = prompts.get(hit.threadId);
    if (!ids) prompts.set(hit.threadId, (ids = new Set(messagesOf(hit.threadId).filter(isRoutinePrompt).map((row) => row.id))));
    return !ids.has(hit.messageId);
  });
}
