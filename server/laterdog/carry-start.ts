import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { writeFileAtomic } from "../atomic.ts";

export const CARRY_START_RETRY_MS: readonly number[] = [15_000, 60_000, 5 * 60_000];
const MAX_SAVED = 200;

export function carryStartRetryMs(failures: number, scale = 1): number | null {
  const delay = CARRY_START_RETRY_MS[failures];
  return delay === undefined ? null : delay * (scale > 0 ? scale : 1);
}

function spoken(ms: number): string {
  if (ms >= 120_000) return `${Math.round(ms / 60_000)} minutes`;
  if (ms >= 60_000) return "a minute";
  return `${Math.max(1, Math.round(ms / 1_000))} seconds`;
}

const WAIT_ROW = "recovery: Couldn't carry on just yet.";

export const carryStartRetryName = (delayMs: number): string => `${WAIT_ROW} Trying again in ${spoken(delayMs)}.`;

export function untouchedSinceWait(path: readonly { role: string; kind: string; tool?: { name?: string } }[]): boolean {
  const at = path.findLastIndex((message) => message.tool?.name?.startsWith(WAIT_ROW));
  return at !== -1 && !path.slice(at + 1).some((message) => message.role === "user" || message.kind === "text");
}

const id = z.string().min(1).max(200);
const savedCarry = z.object({ botId: id, requestMessageId: id });
const savedSchema = z.object({ version: z.literal(1), waiting: z.record(id, savedCarry).default({}) });

export type SavedCarry = z.infer<typeof savedCarry> & { threadId: string };

export interface CarryStart {
  threadId: string;
  botId: string;
  requestMessageId: string | undefined;
  failures: number;
  waiting: (delayMs: number) => void;
  stillWanted: () => boolean;
  start: (failures: number) => Promise<unknown>;
  dropped: () => void;
  failed: (message: string) => void;
}

export class CarryStarts {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly saved: Map<string, z.infer<typeof savedCarry>>;
  private readonly fromBefore: string[];
  private readonly options: { file?: string; scale?: number };

  constructor(options: { file?: string; scale?: number } = {}) {
    this.options = options;
    this.saved = read(options.file);
    this.fromBefore = [...this.saved.keys()];
  }

  get waiting(): boolean {
    return this.timers.size > 0;
  }

  retryLater(carry: CarryStart): boolean {
    const delayMs = carryStartRetryMs(carry.failures, this.options.scale);
    if (delayMs === null) return false;
    clearTimeout(this.timers.get(carry.threadId));
    const timer = setTimeout(() => this.try(carry), delayMs);
    timer.unref();
    this.timers.set(carry.threadId, timer);
    this.keep(carry.threadId, carry.requestMessageId ? { botId: carry.botId, requestMessageId: carry.requestMessageId } : undefined);
    carry.waiting(delayMs);
    return true;
  }

  leftOver(): SavedCarry[] {
    return this.fromBefore.splice(0).flatMap((threadId) => {
      const carry = this.saved.get(threadId);
      if (!carry || this.timers.has(threadId)) return [];
      this.keep(threadId, undefined);
      return [{ threadId, ...carry }];
    });
  }

  private try(carry: CarryStart): void {
    this.timers.delete(carry.threadId);
    this.keep(carry.threadId, undefined);
    if (!carry.stillWanted()) return carry.dropped();
    void carry.start(carry.failures + 1).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (!this.retryLater({ ...carry, failures: carry.failures + 1 })) carry.failed(message);
    });
  }

  private keep(threadId: string, carry: z.infer<typeof savedCarry> | undefined): void {
    if (!this.options.file || (!carry && !this.saved.has(threadId))) return;
    if (carry) this.saved.set(threadId, carry);
    else this.saved.delete(threadId);
    while (this.saved.size > MAX_SAVED) this.saved.delete(this.saved.keys().next().value!);
    try {
      writeFileAtomic(this.options.file, JSON.stringify({ version: 1, waiting: Object.fromEntries(this.saved) }), { mode: 0o600, durable: false });
    } catch (error) {
      console.warn(`[carry-start] could not save ${this.options.file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function read(file: string | undefined): Map<string, z.infer<typeof savedCarry>> {
  if (!file || !existsSync(file)) return new Map();
  try {
    const parsed = savedSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return parsed.success ? new Map(Object.entries(parsed.data.waiting)) : new Map();
  } catch {
    return new Map();
  }
}
