import { appendFileSync } from "node:fs";

export const HELD_LOG_BYTES = 8 * 1024 * 1024;

type Held = { holds: number; lines: Array<{ file: string; text: string }>; bytes: number };
type Append = (file: string, text: string) => void;

const appendQuietly: Append = (file, text) => appendFileSync(file, text, { mode: 0o600 });

export class HeldThreadLogs {
  private readonly held = new Map<string, Held>();
  private readonly append: Append;
  private readonly limit: number;
  constructor(append: Append = appendQuietly, limit = HELD_LOG_BYTES) {
    this.append = append;
    this.limit = limit;
  }

  hold(threadId: string): void {
    const now = this.held.get(threadId);
    if (now) now.holds += 1;
    else this.held.set(threadId, { holds: 1, lines: [], bytes: 0 });
  }

  keep(threadId: string, file: string, text: string): boolean {
    const now = this.held.get(threadId);
    if (!now) return false;
    if (now.bytes + text.length > this.limit) {
      this.write(now);
      return false;
    }
    now.lines.push({ file, text });
    now.bytes += text.length;
    return true;
  }

  release(threadId: string): number {
    const now = this.held.get(threadId);
    if (!now) return 0;
    now.holds -= 1;
    if (now.holds > 0) return 0;
    this.held.delete(threadId);
    return this.write(now);
  }

  holding(threadId: string): boolean {
    return this.held.has(threadId);
  }

  private write(now: Held): number {
    const lines = now.lines.splice(0);
    const bytes = now.bytes;
    now.bytes = 0;
    for (const { file, text } of lines) {
      try { this.append(file, text); } catch {}
    }
    return bytes;
  }
}

export const heldThreadLogs = new HeldThreadLogs();
