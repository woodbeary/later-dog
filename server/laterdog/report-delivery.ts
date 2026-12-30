export const REPORT_RETRY_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000, 600_000];
export const REPORT_TRIES = 12;
export const REPORT_UNHEARD_MS = 6 * 60_000;

const CHAT_BUSY = new Set(["thread_busy", "thread_limit"]);
const NO_ANSWER = "its turn ended without an answer";

export const CUT_REPORT_NOTE = "[These results were already being passed on when that turn was cut off, so the person may have seen part of it. Check what you already said or did before you repeat any of it.]\n";

export interface ReportRow {
  role: string;
  kind?: string;
  at?: number;
  turnId?: string;
  turnTerminal?: boolean;
}

export function reportAnswered(rows: readonly ReportRow[], since: number): boolean {
  return rows.find((row) => (row.at ?? 0) >= since && (row.role === "user" || (row.role === "bot" && row.kind === "text")))?.role === "bot";
}

export function reportHeard(rows: readonly ReportRow[], since: number): boolean {
  return reportAnswered(rows.filter((row) => row.role !== "bot" || row.turnId === undefined || row.turnTerminal === true), since);
}

export interface ReportTurn {
  settled(ran?: boolean): void;
  failed(message: string): void;
}

export interface ReportSteps {
  busy(): boolean;
  started(): void;
  notStarted(): void;
  abandon(): void;
}

export interface ReportSenderOptions {
  now(): number;
  rows(threadId: string): readonly ReportRow[];
  stopped?(threadId: string): boolean;
  cut?(): boolean;
  note(line: string): void;
}

type StartFailure = Error & { status?: number; code?: string };

interface Flight {
  batch: string;
  threadId: string;
  since: number;
  steps: ReportSteps;
  unheardSince?: number;
}

export function reportSender(options: ReportSenderOptions) {
  const flights = new Map<string, Flight>();
  const retries = new Map<string, { tries: number; at: number }>();

  const ready = (parent: string, batch: string) => !flights.has(parent) && (retries.get(batch)?.at ?? 0) <= options.now();

  const heard = (flight: Flight) => reportHeard(options.rows(flight.threadId), flight.since);

  const deliver = (parent: string, flight: Flight) => {
    const current = flights.get(parent);
    if (current !== flight && current?.batch === flight.batch) return;
    if (current === flight) flights.delete(parent);
    retries.delete(flight.batch);
    flight.steps.started();
  };

  const fail = (parent: string, flight: Flight, error: StartFailure) => {
    if (flights.get(parent) !== flight) return;
    flights.delete(parent);
    const tries = (retries.get(flight.batch)?.tries ?? 0) + (CHAT_BUSY.has(error.code ?? "") ? 0 : 1);
    const givenUp = error.status === 404 || tries >= REPORT_TRIES;
    options.note(`results into ${flight.threadId.slice(0, 8)} did not start${givenUp ? ", giving up" : ""}: ${error.message}`);
    if (givenUp) {
      retries.delete(flight.batch);
      flight.steps.abandon();
      return;
    }
    retries.set(flight.batch, { tries, at: options.now() + (tries ? REPORT_RETRY_MS[Math.min(tries, REPORT_RETRY_MS.length) - 1]! : 0) });
    flight.steps.notStarted();
  };

  const over = (parent: string, flight: Flight, why: string, answered: typeof reportAnswered) => {
    if (flights.get(parent) !== flight) return;
    if (options.stopped?.(flight.threadId)) deliver(parent, flight);
    else if (options.cut?.()) flights.delete(parent);
    else if (answered(options.rows(flight.threadId), flight.since)) deliver(parent, flight);
    else fail(parent, flight, new Error(why));
  };

  const send = (parent: string, batch: string, threadId: string, start: (turn: ReportTurn) => Promise<unknown>, steps: ReportSteps): void => {
    const flight: Flight = { batch, threadId, since: options.now(), steps };
    flights.set(parent, flight);
    void start({
      settled: (ran) => { if (ran) deliver(parent, flight); else over(parent, flight, NO_ANSWER, reportAnswered); },
      failed: (message) => over(parent, flight, message, reportAnswered),
    }).catch((error: StartFailure) => fail(parent, flight, error));
  };

  const check = (): void => {
    if (options.cut?.()) return;
    for (const [parent, flight] of flights) {
      if (heard(flight)) deliver(parent, flight);
      else if (flight.steps.busy()) delete flight.unheardSince;
      else {
        flight.unheardSince ??= options.now();
        if (options.now() - flight.unheardSince >= REPORT_UNHEARD_MS) over(parent, flight, NO_ANSWER, reportHeard);
      }
    }
  };

  return { ready, send, check };
}
