export interface ChatsAtHandHost {
  atHand(threadId: string): boolean;
  bring(threadId: string): Promise<void>;
}

export class ChatsAtHand {
  private readonly host: ChatsAtHandHost;
  private readonly bringing = new Map<string, Promise<void>>();
  private readonly broughtButNotHeld = new Set<string>();

  constructor(host: ChatsAtHandHost) {
    this.host = host;
  }

  ready(threadIds: Iterable<string>): boolean {
    let all = true;
    for (const threadId of new Set(threadIds)) {
      if (this.host.atHand(threadId)) continue;
      all = false;
      if (!this.broughtButNotHeld.has(threadId)) void this.bring(threadId);
    }
    return all;
  }

  private bring(threadId: string): Promise<void> {
    const running = this.bringing.get(threadId);
    if (running) return running;
    const brought = this.host.bring(threadId).catch(() => undefined).then(() => {
      if (!this.host.atHand(threadId)) this.broughtButNotHeld.add(threadId);
    }).finally(() => this.bringing.delete(threadId));
    this.bringing.set(threadId, brought);
    return brought;
  }
}
