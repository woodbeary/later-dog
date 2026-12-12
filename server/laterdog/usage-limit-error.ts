export interface UsageLimit {
  kind: string;
  resetsAt: string;
  scope?: "model";
}

export class UsageLimitError extends Error {
  readonly limit: UsageLimit;

  constructor(message: string, limit: UsageLimit) {
    super(message);
    this.name = "UsageLimitError";
    this.limit = limit;
  }
}

export function nextUtcMidnight(now: number): string {
  const today = new Date(now);
  return new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + 1)).toISOString();
}
