import { noteDiagnostic } from "./diagnostics-journal.ts";
import { SHORTENED_KIND } from "./gate-journal.ts";

export type ShorteningPoint = "agent-result" | "rebuild" | "summary";

export function noteShortened(point: ShorteningPoint, chat: { botId: string; threadId: string }, before: number, after: number): void {
  if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after) || after >= before) return;
  noteDiagnostic(SHORTENED_KIND, { botId: chat.botId, threadId: chat.threadId, fields: { at: point, before, after } });
}
