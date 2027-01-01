const ARGS_DIGEST_SEPARATOR = "\u0000";
const REPEATED_CALL = /^Same call repeated \d+× — /;

function shortenRepeatedArgs(args: string): string {
  if (args.length <= 80) return args;
  if (args.includes("/")) {
    const slash = args.lastIndexOf("/");
    const tail = args.slice(slash);
    if (tail.length < 68) {
      const keepTail = Math.max(tail.length, 36);
      const tailPart = args.slice(-keepTail);
      const headPart = args.slice(0, Math.max(1, 80 - tailPart.length - 1));
      return `${headPart}…${tailPart}`;
    }
  }
  return `${args.slice(0, 80)}…`;
}

export function repeatedCallLine(threshold: number, key: string): string {
  const [tool, ...rest] = key.split(":");
  const args = rest.join(":").split(ARGS_DIGEST_SEPARATOR)[0];
  return `Same call repeated ${threshold}× — ${tool}: ${shortenRepeatedArgs(args)} — it may be stuck`;
}

export function isRepeatedCallLine(name: string | undefined): boolean {
  return REPEATED_CALL.test(name ?? "");
}

export function callKey(tool: string, args: string | undefined, argsDigest?: string): string | null {
  const a = (args ?? "").replace(/\s+/g, " ").trim();
  if (!a || a === tool) return null;
  return `${tool}:${a}${argsDigest ? ARGS_DIGEST_SEPARATOR + argsDigest : ""}`;
}

export class RepeatDetector {
  private readonly counts = new Map<string, Map<string, number>>();
  private readonly thresholds: readonly number[];
  private readonly maxKeysPerThread: number;

  constructor(opts: { thresholds: readonly number[]; maxKeysPerThread?: number }) {
    this.thresholds = [...opts.thresholds].sort((a, b) => a - b);
    this.maxKeysPerThread = opts.maxKeysPerThread ?? 256;
    if (!Number.isInteger(this.maxKeysPerThread) || this.maxKeysPerThread < 1) {
      throw new Error("maxKeysPerThread must be a positive integer");
    }
  }

  record(threadId: string, key: string): { count: number; threshold?: number } {
    let per = this.counts.get(threadId);
    if (!per) this.counts.set(threadId, (per = new Map()));
    const previous = per.get(key);
    if (previous !== undefined) per.delete(key);
    else if (per.size >= this.maxKeysPerThread) per.delete(per.keys().next().value!);
    const count = (previous ?? 0) + 1;
    per.set(key, count);
    return this.thresholds.includes(count) ? { count, threshold: count } : { count };
  }

  settle(threadId: string) {
    this.counts.delete(threadId);
  }
}
