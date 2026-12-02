export const TURN_FILE_ANSWER_MS = 2_000;
export const KEPT_ANSWERS = 500;
export const UNANSWERED_REREAD_MS = 2 * 60_000;

const LATE = Symbol("late");

export async function withinOr<T>(work: Promise<T>, waitMs: number, otherwise: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof LATE>((resolve) => { timer = setTimeout(() => resolve(LATE), waitMs); });
  try {
    const first = await Promise.race([work, late]);
    return first === LATE ? otherwise() : first;
  } catch {
    return otherwise();
  } finally {
    clearTimeout(timer);
  }
}

export type KeptAnswers<T> = (key: string, read: () => Promise<T>, unknown: T) => Promise<T>;

export function keptAnswers<T>(options: { waitMs?: number; kept?: number; rereadMs?: number; now?: () => number } = {}): KeptAnswers<T> {
  const waitMs = options.waitMs ?? TURN_FILE_ANSWER_MS;
  const limit = options.kept ?? KEPT_ANSWERS;
  const rereadMs = options.rereadMs ?? UNANSWERED_REREAD_MS;
  const now = options.now ?? Date.now;
  const known = new Map<string, T>();
  const reading = new Map<string, { work: Promise<T>; since: number }>();
  const keep = (key: string, value: T) => {
    known.delete(key);
    known.set(key, value);
    if (known.size > limit) known.delete(known.keys().next().value!);
  };
  return (key, read, unknown) => {
    let fresh = reading.get(key);
    if (!fresh || now() - fresh.since >= rereadMs) {
      const started: { work: Promise<T>; since: number } = { since: now(), work: Promise.resolve().then(read)
        .then((value) => { if (reading.get(key) === started) keep(key, value); return value; })
        .finally(() => { if (reading.get(key) === started) reading.delete(key); }) };
      reading.set(key, started);
      fresh = started;
    }
    return withinOr(fresh.work, waitMs, () => known.has(key) ? known.get(key)! : unknown);
  };
}
