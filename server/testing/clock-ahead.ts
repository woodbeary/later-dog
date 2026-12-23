const DAY_MS = 24 * 60 * 60 * 1000;
const REAL_DATE = Symbol.for("laterdog.realDate");

export function clockAheadDays(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 0;
  const days = Number(value);
  if (!Number.isFinite(days)) throw new Error(`LATERDOG_CLOCK_AHEAD_DAYS must be a number of days, got ${JSON.stringify(value)}`);
  return days;
}

export function shiftedDate(real: DateConstructor, offsetMs: number): DateConstructor {
  const now = () => real.now() + offsetMs;
  return new Proxy(real, {
    construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget) as object,
    apply: () => new real(now()).toString(),
    get: (target, property, receiver) => (property === "now" ? now : (Reflect.get(target, property, receiver) as unknown)),
  });
}

export function installClockAhead(value: string | undefined = process.env.LATERDOG_CLOCK_AHEAD_DAYS): number {
  const days = clockAheadDays(value);
  const scope = globalThis as typeof globalThis & { [REAL_DATE]?: DateConstructor };
  const real = scope[REAL_DATE] ?? Date;
  scope[REAL_DATE] = real;
  globalThis.Date = days === 0 ? real : shiftedDate(real, days * DAY_MS);
  return days;
}
