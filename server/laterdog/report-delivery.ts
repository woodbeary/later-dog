export const REPORT_RETRY_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000, 600_000];
export const REPORT_TRIES = 12;

const CHAT_BUSY = new Set(["thread_busy", "thread_limit"]);

export interface ReportSteps {
  started(): void;
  notStarted(): void;
  abandon(): void;
}

export interface ReportSenderOptions {
  now(): number;
  stopped?(threadId: string): boolean;
  answered(threadId: string, since: number): boolean;
  note(line: string): void;
}

type StartFailure = Error & { status?: number; code?: string };

export function reportSender(options: ReportSenderOptions) {
  const sending = new Set<string>();
  const retries = new Map<string, { tries: number; at: number }>();

  const ready = (parent: string, batch: string) => !sending.has(parent) && (retries.get(batch)?.at ?? 0) <= options.now();

  const send = (parent: string, batch: string, threadId: string, start: (failed: (message: string) => void) => Promise<unknown>, steps: ReportSteps): void => {
    const since = options.now();
    let lost = false;
    const fail = (error: StartFailure) => {
      if (lost) return;
      lost = true;
      const tries = (retries.get(batch)?.tries ?? 0) + (CHAT_BUSY.has(error.code ?? "") ? 0 : 1);
      const givenUp = error.status === 404 || tries >= REPORT_TRIES;
      options.note(`results into ${threadId.slice(0, 8)} did not start${givenUp ? ", giving up" : ""}: ${error.message}`);
      if (givenUp) {
        retries.delete(batch);
        steps.abandon();
        return;
      }
      retries.set(batch, { tries, at: options.now() + (tries ? REPORT_RETRY_MS[Math.min(tries, REPORT_RETRY_MS.length) - 1]! : 0) });
      steps.notStarted();
    };
    const settle = () => {
      sending.delete(parent);
      if (!lost) steps.started();
    };
    const dispatchFailed = (message: string) => {
      if (!options.stopped?.(threadId) && !options.answered(threadId, since)) fail(new Error(message));
    };
    sending.add(parent);
    void start(dispatchFailed).then(settle, (error: StartFailure) => {
      fail(error);
      settle();
    });
  };

  return { ready, send };
}
