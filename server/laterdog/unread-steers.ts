interface Waiting {
  messageIds: readonly string[];
}

export class UnreadSteers {
  private readonly waiting = new Map<string, Set<Waiting>>();
  private missed = 0;
  private readonly report: (line: string) => void;

  constructor(report: (line: string) => void = (line) => console.warn(line)) {
    this.report = report;
  }

  accepted(threadId: string, messageIds: readonly string[]): () => void {
    const entry: Waiting = { messageIds };
    const set = this.waiting.get(threadId) ?? new Set<Waiting>();
    set.add(entry);
    this.waiting.set(threadId, set);
    return () => {
      set.delete(entry);
      if (set.size === 0 && this.waiting.get(threadId) === set) this.waiting.delete(threadId);
    };
  }

  pending(threadId: string): boolean {
    return Boolean(this.waiting.get(threadId)?.size);
  }

  turnEnded(threadId: string, outcome: string, rescue: (messageIds: string[]) => number): string[] {
    const set = this.waiting.get(threadId);
    if (!set?.size) return [];
    this.waiting.delete(threadId);
    const ids = [...set].flatMap((entry) => entry.messageIds);
    this.missed += ids.length;
    const rescued = rescue(ids);
    this.report(`[steer] ${threadId}: ${ids.length} message(s) accepted mid-turn were never read by the engine before its turn ended (${outcome}); ${rescued} queued as the next turn; ${this.missed} since start: ${ids.join(", ")}`);
    return ids;
  }

  withdraw(threadId: string): void {
    const set = this.waiting.get(threadId);
    if (!set?.size) return;
    this.waiting.delete(threadId);
    const ids = [...set].flatMap((entry) => entry.messageIds);
    this.report(`[steer] ${threadId}: ${ids.length} message(s) accepted mid-turn and not yet read were withdrawn by the person's stop: ${ids.join(", ")}`);
  }

  get count(): number {
    return this.missed;
  }
}
