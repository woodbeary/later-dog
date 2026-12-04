export const REPEAT_SEND_MS = 2_000;

export interface LastSend {
  key: string;
  at: number;
}

export function draftKey(text: string, attachmentIds: readonly string[]): string {
  const words = text.trim();
  return words || attachmentIds.length ? JSON.stringify([words, attachmentIds]) : "";
}

export function isRepeatSend(last: LastSend | null, key: string, now: number): boolean {
  return last !== null && last.key === key && now - last.at < REPEAT_SEND_MS;
}

export function guardAfterEdit(last: LastSend | null, key: string): LastSend | null {
  return last === null || !key || key === last.key ? last : null;
}
