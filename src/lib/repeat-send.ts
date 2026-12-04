export const REPEAT_SEND_MS = 2_000;

export interface LastSend {
  body: string;
  at: number;
}

export function isRepeatSend(last: LastSend | null, body: string, now: number): boolean {
  return last !== null && last.body === body && now - last.at < REPEAT_SEND_MS;
}

export function guardAfterEdit(last: LastSend | null, body: string | null): LastSend | null {
  return last === null || !body || body === last.body ? last : null;
}
