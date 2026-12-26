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
  limit: number,
): Hit[] {
  const prompts = new Map<string, Set<string>>();
  const promptsIn = (threadId: string) => {
    let ids = prompts.get(threadId);
    if (!ids) prompts.set(threadId, (ids = new Set(messagesOf(threadId).filter(isRoutinePrompt).map((row) => row.id))));
    return ids;
  };
  const kept: Hit[] = [];
  for (const hit of hits) {
    if (kept.length >= limit) break;
    if (hit.role !== "user" || !promptsIn(hit.threadId).has(hit.messageId)) kept.push(hit);
  }
  return kept;
}
