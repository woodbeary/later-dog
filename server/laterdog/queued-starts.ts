export class QueuedStarts {
  private readonly starting = new Map<string, Set<string>>();

  begin(botId: string, threadId: string): void {
    const threads = this.starting.get(botId) ?? new Set<string>();
    threads.add(threadId);
    this.starting.set(botId, threads);
  }

  end(botId: string, threadId: string): void {
    const threads = this.starting.get(botId);
    if (!threads) return;
    threads.delete(threadId);
    if (!threads.size) this.starting.delete(botId);
  }

  blocks(botId: string, threadId: string, busyThreads: () => readonly string[], capacity: number): boolean {
    const threads = this.starting.get(botId);
    if (!threads) return false;
    if (threads.has(threadId)) return true;
    return new Set([...busyThreads(), ...threads]).size >= capacity;
  }
}
