export interface ServedTurn {
  notice?: string;
  back?: string;
}

export class ServedNotices {
  private readonly said = new Map<string, string>();
  private readonly limit: number;

  constructor(limit = 2_000) {
    this.limit = limit;
  }

  next(threadId: string, turn: ServedTurn): string | undefined {
    const said = this.said.get(threadId);
    if (turn.notice) {
      if (said === turn.notice) return undefined;
      this.said.delete(threadId);
      this.said.set(threadId, turn.notice);
      if (this.said.size > this.limit) this.said.delete(this.said.keys().next().value!);
      return turn.notice;
    }
    if (!turn.back || said === undefined) return undefined;
    this.said.delete(threadId);
    return turn.back;
  }
}
