export const ANSWER_CHECK_TIMEOUT_MS = 15_000;
export const RESTART_AFTER_SILENT_MS = 4 * 60_000;
export const RESTART_AFTER_MISSED_CHECKS = 2;
export const FIRST_ANSWER_ALLOWANCE_MS = 30 * 60_000;
export const LONGEST_FIRST_ANSWER_ALLOWANCE_MS = 4 * 60 * 60_000;

export interface AnswerRecord {
  answeredAt: number | null;
  missed: number;
  since?: number;
  unanswered?: number;
}

export const NOT_ANSWERED_YET: AnswerRecord = { answeredAt: null, missed: 0 };

export type AnswerVerdict = { record: AnswerRecord; restart: boolean };

export function awaitingFirstAnswer(previous: AnswerRecord | undefined, now: number): AnswerRecord {
  const unanswered = previous && previous.answeredAt === null ? previous.unanswered ?? 0 : 0;
  return { answeredAt: null, missed: 0, since: now, unanswered };
}

export function firstAnswerAllowance(unanswered: number): number {
  return Math.min(FIRST_ANSWER_ALLOWANCE_MS * 2 ** Math.max(0, unanswered), LONGEST_FIRST_ANSWER_ALLOWANCE_MS);
}

export function afterCheck(previous: AnswerRecord, answered: boolean, now: number): AnswerVerdict {
  if (answered) return { record: { answeredAt: now, missed: 0 }, restart: false };
  const missed = previous.missed + 1;
  if (previous.answeredAt === null) {
    const since = previous.since ?? now;
    const unanswered = previous.unanswered ?? 0;
    if (missed >= RESTART_AFTER_MISSED_CHECKS && now - since >= firstAnswerAllowance(unanswered)) {
      return { record: { answeredAt: null, missed: 0, since: now, unanswered: unanswered + 1 }, restart: true };
    }
    return { record: { answeredAt: null, missed, since, unanswered }, restart: false };
  }
  if (missed >= RESTART_AFTER_MISSED_CHECKS && now - previous.answeredAt >= RESTART_AFTER_SILENT_MS) return { record: awaitingFirstAnswer(undefined, now), restart: true };
  return { record: { answeredAt: previous.answeredAt, missed }, restart: false };
}

export function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), ms); });
  return Promise.race([work.catch(() => fallback), late]).finally(() => { if (timer !== null) clearTimeout(timer); });
}

export function answeredWithin<T>(ask: (signal: AbortSignal) => Promise<T>, ms: number, fallback: T): Promise<T> {
  const gaveUp = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      gaveUp.abort();
      resolve(fallback);
    }, ms);
  });
  let asked: Promise<T>;
  try { asked = ask(gaveUp.signal); }
  catch { asked = Promise.resolve(fallback); }
  return Promise.race([asked.catch(() => fallback), late]).finally(() => { if (timer !== null) clearTimeout(timer); });
}

export function stuckLine(machineId: string, record: AnswerRecord, now: number): string {
  if (record.answeredAt === null) {
    const waitedMin = Math.round((now - (record.since ?? now)) / 60_000);
    return `laterdog home ${machineId}: has not answered since it started ${waitedMin} min ago (${record.missed} checks missed in a row); restarting it from its last save`;
  }
  const silentMin = Math.round((now - record.answeredAt) / 60_000);
  return `laterdog home ${machineId}: stopped answering (no answer for ${silentMin} min, ${record.missed} checks missed in a row); restarting it from its last save`;
}
