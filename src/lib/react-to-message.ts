import { api, type Action, type Message } from "@/state/store";
import { t } from "@/lib/i18n";
import { OPTIMISTIC_PREFIX } from "@/lib/dog-status";

export function canReactTo(message: Pick<Message, "id">): boolean {
  return !message.id.startsWith(OPTIMISTIC_PREFIX);
}

export async function reactToMessage(dispatch: (action: Action) => void, threadId: string, messageId: string, emoji: string): Promise<boolean> {
  if (!canReactTo({ id: messageId })) return false;
  dispatch({ type: "reactionToggled", threadId, messageId, emoji });
  try {
    const { message } = await api<{ message?: Message }>(
      `/api/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/reactions`,
      { method: "POST", body: JSON.stringify({ emoji }) },
    );
    if (message) dispatch({ type: "messagePatched", threadId, message });
    return true;
  } catch {
    dispatch({ type: "reactionToggled", threadId, messageId, emoji });
    dispatch({ type: "error", message: t("chat.reaction.failed") });
    return false;
  }
}
