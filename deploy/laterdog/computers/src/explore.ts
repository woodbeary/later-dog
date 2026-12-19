export interface Step<S> { label: string; next: S }

export interface Model<S> {
  start: S;
  steps: (state: S) => Step<S>[];
  broken: (state: S) => string | null;
  kind?: (label: string) => string;
}

export interface Explored {
  states: number;
  deepest: number;
  kinds: string[];
  broken?: { why: string; trace: string[] };
}

export const EXPLORE_LIMIT = 2_000_000;

export function explore<S>(model: Model<S>, limit = EXPLORE_LIMIT): Explored {
  const startKey = JSON.stringify(model.start);
  const came = new Map<string, { from: string; label: string; depth: number } | null>([[startKey, null]]);
  const kinds = new Set<string>();
  const kindOf = model.kind ?? ((label: string) => label);
  let queue: Array<{ key: string; state: S; depth: number }> = [{ key: startKey, state: model.start, depth: 0 }];
  let deepest = 0;
  const traceTo = (key: string): string[] => {
    const trace: string[] = [];
    for (let at = came.get(key); at; at = came.get(at.from)) trace.unshift(at.label);
    return trace;
  };
  const firstBreak = model.broken(model.start);
  if (firstBreak) return { states: 1, deepest: 0, kinds: [], broken: { why: firstBreak, trace: [] } };
  while (queue.length) {
    const later: typeof queue = [];
    for (const { key, state, depth } of queue) {
      for (const step of model.steps(state)) {
        kinds.add(kindOf(step.label));
        const nextKey = JSON.stringify(step.next);
        if (came.has(nextKey)) continue;
        came.set(nextKey, { from: key, label: step.label, depth: depth + 1 });
        deepest = Math.max(deepest, depth + 1);
        const why = model.broken(step.next);
        if (why) return { states: came.size, deepest, kinds: [...kinds].sort(), broken: { why, trace: traceTo(nextKey) } };
        if (came.size > limit) throw new Error(`explored ${came.size} states without reaching the end; the model has no bound`);
        later.push({ key: nextKey, state: step.next, depth: depth + 1 });
      }
    }
    queue = later;
  }
  return { states: came.size, deepest, kinds: [...kinds].sort() };
}
