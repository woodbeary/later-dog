export interface NeedCard {
  botId: string;
  threadId: string;
  ref: string;
  dogName: string;
}

export interface NeedWaiter {
  botId: string;
  threadId: string;
  ref: string;
}

interface OpenNeed extends NeedCard {
  waiters: NeedWaiter[];
}

export const MAX_WAITERS = 50;

export class SharedNeeds {
  private readonly open = new Map<string, OpenNeed>();

  opened(key: string, card: NeedCard): void {
    const before = this.open.get(key)?.waiters ?? [];
    this.open.set(key, { ...card, waiters: before.filter((waiter) => waiter.threadId !== card.threadId) });
  }

  cardFor(key: string, threadId: string, stillOpen: (card: NeedCard) => boolean): NeedCard | null {
    const need = this.open.get(key);
    if (!need) return null;
    if (!stillOpen(need)) {
      this.open.delete(key);
      return null;
    }
    if (need.threadId === threadId) return null;
    const { botId, threadId: holder, ref, dogName } = need;
    return { botId, threadId: holder, ref, dogName };
  }

  wait(key: string, waiter: NeedWaiter): boolean {
    const need = this.open.get(key);
    if (!need || need.threadId === waiter.threadId) return false;
    need.waiters = [...need.waiters.filter((other) => other.threadId !== waiter.threadId), waiter].slice(-MAX_WAITERS);
    return true;
  }

  settled(key: string, threadId: string, ref: string): NeedWaiter[] {
    const need = this.open.get(key);
    if (!need || need.threadId !== threadId || need.ref !== ref) return [];
    this.open.delete(key);
    return need.waiters;
  }

  waiting(key: string): number {
    return this.open.get(key)?.waiters.length ?? 0;
  }
}

export function connectorNeedKey(item: { slug: string; alias?: string }): string {
  return `${item.slug.toLowerCase()}\n${(item.alias ?? "").toLowerCase()}`;
}

export function sharedConnectionText(labels: string, dogName: string): string {
  return `The person already has a card open to connect ${labels} in ${dogName}'s chat, so they were not asked again. End this turn now. The app will continue the task here automatically after the connection finishes.`;
}

export function sharedCredentialText(label: string, dogName: string): string {
  return `${label} is already asked for on a card in ${dogName}'s chat, so the person was not asked again. Carry on with work that does not need it, or end this turn; later.dog wakes you here when it is saved or declined. Never ask for it in chat.`;
}

export function waitingOnCardLine(label: string, dogName: string): string {
  return `Waiting on the ${label} card in ${dogName}'s chat`;
}
