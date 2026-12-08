export const PARKED_DIFF_MS = 24 * 60 * 60_000;

export type AnswerListener = (folder: string, listener: () => void) => () => void;

export function parkUntilAnswer(onAnswer: AnswerListener, folder: string, limitMs: number, back: () => void, gaveUp: () => void): () => void {
  let done = false;
  let unlisten = () => {};
  const finish = (then: () => void) => () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    unlisten();
    then();
  };
  const timer = setTimeout(finish(gaveUp), Math.max(0, limitMs));
  timer.unref?.();
  const stop = onAnswer(folder, finish(back));
  if (done) stop();
  else unlisten = stop;
  return () => {
    done = true;
    clearTimeout(timer);
    unlisten();
  };
}
