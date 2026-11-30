interface Waiting {
  messageIds: readonly string[];
}

export class UnreadSteers {
  private readonly waiting = new Map<string, Set<Waiting>>();
  private missed = 0;

  constructor(private readonly report: (line: string) => void = (line) => console.warn(line)) {}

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

  turnEnded(threadId: string, outcome: string): string[] {
    const set = this.waiting.get(threadId);
    if (!set?.size) return [];
    this.waiting.delete(threadId);
    const ids = [...set].flatMap((entry) => entry.messageIds);
    this.missed += ids.length;
    this.report(`[steer] ${threadId}: ${ids.length} message(s) accepted mid-turn were never read by the engine before its turn ended (${outcome}); ${this.missed} since start: ${ids.join(", ")}`);
    return ids;
  }

  get count(): number {
    return this.missed;
  }
}
