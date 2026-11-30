import { api } from "@/lib/api";

export const WARM_AGAIN_MS = 45_000;

export interface ChatWarmer {
  intent(botId: string | undefined, threadId: string | undefined): boolean;
}

export function createChatWarmer(send: (botId: string, threadId: string) => Promise<unknown>, now: () => number = Date.now): ChatWarmer {
  const sentAt = new Map<string, number>();
  return {
    intent(botId, threadId) {
      if (!botId || !threadId) return false;
      const key = `${botId}\0${threadId}`;
      const at = now();
      const last = sentAt.get(key);
      if (last !== undefined && at - last < WARM_AGAIN_MS) return false;
      sentAt.set(key, at);
      if (sentAt.size > 200) sentAt.delete(sentAt.keys().next().value!);
      void send(botId, threadId).catch(() => {});
      return true;
    },
  };
}

export const chatWarmer = createChatWarmer((botId, threadId) =>
  api(`/api/bots/${encodeURIComponent(botId)}/warm`, { method: "POST", body: JSON.stringify({ threadId }), timeoutMs: 10_000 }));
