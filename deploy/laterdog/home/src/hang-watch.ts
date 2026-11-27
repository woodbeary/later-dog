export const ANSWER_CHECK_TIMEOUT_MS = 15_000;
export const RESTART_AFTER_SILENT_MS = 4 * 60_000;
export const RESTART_AFTER_MISSED_CHECKS = 2;
export const FIRST_ANSWER_WITHIN_MS = 15 * 60_000;

export interface AnswerRecord {
  answeredAt: number | null;
  missed: number;
  startedAt?: number;
}

export const NOT_ANSWERED_YET: AnswerRecord = { answeredAt: null, missed: 0 };

export function startedAt(now: number): AnswerRecord {
  return { answeredAt: null, missed: 0, startedAt: now };
}

export type AnswerVerdict = { record: AnswerRecord; restart: boolean };

export function afterCheck(previous: AnswerRecord, answered: boolean, now: number): AnswerVerdict {
  if (answered) return { record: { answeredAt: now, missed: 0 }, restart: false };
  const since = previous.answeredAt ?? previous.startedAt;
  if (since === undefined) return { record: previous, restart: false };
  const missed = previous.missed + 1;
  const allowed = previous.answeredAt === null ? FIRST_ANSWER_WITHIN_MS : RESTART_AFTER_SILENT_MS;
  if (missed >= RESTART_AFTER_MISSED_CHECKS && now - since >= allowed) return { record: NOT_ANSWERED_YET, restart: true };
  return { record: { ...previous, missed }, restart: false };
}

export function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), ms); });
  return Promise.race([work.catch(() => fallback), late]).finally(() => { if (timer !== null) clearTimeout(timer); });
}

export function stuckLine(machineId: string, record: AnswerRecord, now: number): string {
  const minutes = (since: number) => Math.round((now - since) / 60_000);
  const silence = record.answeredAt !== null
    ? `no answer for ${minutes(record.answeredAt)} min`
    : `no answer since it started ${record.startedAt === undefined ? 0 : minutes(record.startedAt)} min ago`;
  return `laterdog home ${machineId}: stopped answering (${silence}, ${record.missed} checks missed in a row); restarting it from its last save`;
}
