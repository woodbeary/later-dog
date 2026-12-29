export interface OwedReply {
  requestId: string;
  threadId: string;
  from: string;
  read?: { after: string; at: number };
  answer(text: string, addressed: boolean): void;
}

interface Said {
  id: string;
  role: string;
  kind?: string;
  text?: string;
  turnId?: string;
  peerAsk?: unknown;
}

export function teammateName(name: string): string {
  return name.replace(/[[\]\s]+/g, " ").trim() || "A teammate";
}

function afterMention(text: string, name: string): string | undefined {
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const separator = "(?:[ \\t]*[:,\\u2014]|[ \\t]+-(?=[ \\t]))?";
  const mention = new RegExp(`^\\s*(?:\\*\\*)?@${literal}(?![\\p{L}\\p{N}_-])(?:[ \\t]*[:,\\u2014])?(?:\\*\\*)?${separator}\\s*`, "iu").exec(text);
  return mention ? text.slice(mention[0].length).trim() : undefined;
}

export function addressedTo(text: string, name: string): string | undefined {
  return afterMention(text, name) || undefined;
}

export function replyAfter<T extends Said>(messages: readonly T[], after: string, turnId: string | undefined, counts: (message: T) => boolean = () => true): string | undefined {
  const read = messages.findIndex((message) => message.id === after);
  if (read < 0 || !turnId) return undefined;
  const since = messages.slice(read + 1);
  if (since.some((message) => message.role === "user" && !message.peerAsk)) return undefined;
  return since.findLast((message) => message.role === "bot" && message.kind === "text" && message.turnId === turnId && counts(message))?.text?.trim() || undefined;
}

const sameName = (one: string, other: string): boolean => one.toLowerCase() === other.toLowerCase();

export class OwedReplies {
  private readonly owed = new Map<string, OwedReply>();
  private readonly addressedThisRound = new Set<string>();
  private readonly askers = new Map<string, Set<string>>();

  add(reply: OwedReply): void {
    this.owed.set(reply.requestId, reply);
    this.askers.set(reply.threadId, (this.askers.get(reply.threadId) ?? new Set()).add(reply.from));
  }

  read(requestId: string, after: string, at: number): void {
    const reply = this.owed.get(requestId);
    if (reply) reply.read ??= { after, at };
  }

  drop(requestId: string): void {
    this.owed.delete(requestId);
  }

  said(threadId: string, text: string): void {
    const named = this.addressee(threadId, text);
    const reply = named === undefined ? undefined : this.on(threadId).find((waiting) => sameName(waiting.from, named));
    const answer = reply && addressedTo(text, reply.from);
    if (!reply || answer === undefined) return;
    this.addressedThisRound.add(threadId);
    this.settle(reply, answer, true);
  }

  replied(threadId: string, helpersSince: number | undefined, said: (after: string) => string | undefined): void {
    if (this.addressedThisRound.delete(threadId)) return;
    const [only, ...others] = this.on(threadId).filter((reply) => reply.read);
    if (!only?.read || others.length || (helpersSince !== undefined && helpersSince > only.read.at)) return;
    const text = said(only.read.after);
    if (text && sameName(this.addressee(threadId, text) ?? only.from, only.from)) this.settle(only, text, false);
  }

  turnEnded(threadId: string): void {
    this.addressedThisRound.delete(threadId);
  }

  private addressee(threadId: string, text: string): string | undefined {
    return [...(this.askers.get(threadId) ?? [])].sort((a, b) => b.length - a.length).find((name) => afterMention(text, name) !== undefined);
  }

  private on(threadId: string): OwedReply[] {
    return [...this.owed.values()].filter((reply) => reply.threadId === threadId);
  }

  private settle(reply: OwedReply, text: string, addressed: boolean): void {
    this.owed.delete(reply.requestId);
    reply.answer(text, addressed);
  }
}
