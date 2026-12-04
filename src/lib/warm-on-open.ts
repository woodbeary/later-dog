import { useEffect } from "react";
import { chatWarmer, type ChatWarmer } from "./warm-on-intent";

export function warmWhileOpen(warmer: ChatWarmer, botId: string, threadId: string, view: Window = window): () => void {
  const warm = () => { if (view.document.visibilityState !== "hidden") warmer.intent(botId, threadId); };
  warm();
  view.addEventListener("focus", warm);
  view.document.addEventListener("visibilitychange", warm);
  return () => {
    view.removeEventListener("focus", warm);
    view.document.removeEventListener("visibilitychange", warm);
  };
}

export function useWarmWhileOpen(botId: string, threadId: string, busy: boolean): void {
  useEffect(() => busy ? undefined : warmWhileOpen(chatWarmer, botId, threadId), [botId, threadId, busy]);
}
