export interface OwedReply {
  requestId: string;
  threadId: string;
  from: string;
  answer(text: string): void;
}

export interface AskRoster {
  dogs(): readonly string[];
  asking(threadId: string): readonly string[];
  startedFor(threadId: string): string | undefined;
}

export interface SpokenFor {
  left: string;
  sameDog: boolean;
}

interface AddressedPart {
  name: string;
  at: number;
  end: number;
  answer: string;
}

interface TurnAsks {
  askers: Set<string>;
  answered: Set<string>;
  spoken: Map<string, SpokenFor>;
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

const sameName = (one: string, other: string): boolean => one.toLowerCase() === other.toLowerCase();

const longestNamed = (text: string, names: readonly string[]): string | undefined =>
  names.filter((name) => afterMention(text, name) !== undefined).sort((a, b) => b.length - a.length)[0];

function addressedParts(text: string, askers: readonly string[], dogs: readonly string[]): AddressedPart[] {
  const names = [...askers, ...dogs];
  if (longestNamed(text, names) === undefined) return [];
  const paragraphs = [0, ...[...text.matchAll(/\n(?:[ \t\r]*\n)+/g)].map((gap) => gap.index + gap[0].length)];
  const cuts = paragraphs.flatMap((at) => {
    const named = longestNamed(text.slice(at), names);
    const asker = named === undefined ? undefined : askers.find((name) => sameName(name, named));
    return asker === undefined ? [] : [{ at, asker }];
  });
  return cuts.map(({ at, asker }, index) => {
    const end = cuts[index + 1]?.at ?? text.length;
    return { name: asker.toLowerCase(), at, end, answer: addressedTo(text.slice(at, end), asker) ?? "" };
  });
}

function answersIn(parts: readonly AddressedPart[]): [name: string, answer: string][] {
  const answers = new Map<string, string[]>();
  for (const { name, answer } of parts) if (answer) answers.set(name, [...(answers.get(name) ?? []), answer]);
  return [...answers].map(([name, said]) => [name, said.join("\n\n")]);
}

function without(text: string, parts: readonly AddressedPart[]): string {
  let left = "";
  let from = 0;
  for (const { at, end } of parts) {
    left += text.slice(from, at);
    from = end;
  }
  return (left + text.slice(from)).trim();
}

export function answersByName(text: string, askers: readonly string[], dogs: readonly string[] = []): [name: string, answer: string][] {
  return answersIn(addressedParts(text, askers, dogs));
}

export function replyForTheRequest(said: readonly { id: string; text?: string }[], spoken: ReadonlyMap<string, SpokenFor>): string | undefined {
  const own = said.findLast((message) => spoken.get(message.id)?.left !== "");
  if (own) return spoken.get(own.id)?.left ?? own.text;
  return said.findLast((message) => spoken.get(message.id)?.sameDog)?.text;
}

export class OwedReplies {
  private readonly owed = new Map<string, OwedReply>();
  private readonly turns = new Map<string, TurnAsks>();
  private readonly roster: AskRoster;

  constructor(roster: AskRoster = { dogs: () => [], asking: () => [], startedFor: () => undefined }) {
    this.roster = roster;
  }

  add(reply: OwedReply): void {
    this.owed.set(reply.requestId, reply);
    this.turnOn(reply.threadId).askers.add(reply.from);
  }

  drop(requestId: string): void {
    this.owed.delete(requestId);
  }

  turnEnded(threadId: string): ReadonlyMap<string, SpokenFor> {
    const spoken = this.turns.get(threadId)?.spoken ?? new Map<string, SpokenFor>();
    this.turns.delete(threadId);
    return spoken;
  }

  said(threadId: string, text: string, post: (answering?: readonly OwedReply[]) => string): void {
    const waiting = [...this.owed.values()].filter((reply) => reply.threadId === threadId);
    if (!waiting.length && !this.turns.has(threadId)) {
      post();
      return;
    }
    const turn = this.turnOn(threadId);
    const askers = [...turn.askers, ...waiting.map((reply) => reply.from), ...this.roster.asking(threadId).map(teammateName)];
    const parts = addressedParts(text, askers, this.roster.dogs().map(teammateName));
    const answers = answersIn(parts).flatMap(([name, answer]) => {
      const reply = waiting.find((one) => sameName(one.from, name));
      return reply ? [{ name, reply, answer }] : [];
    });
    const answeredNow = new Set(answers.map((one) => one.name));
    const startedFor = this.roster.startedFor(threadId);
    const own = startedFor === undefined ? undefined : teammateName(startedFor).toLowerCase();
    const taken = parts.filter((part) => answeredNow.has(part.name) || (turn.answered.has(part.name) && part.name !== own));
    const left = without(text, taken);
    const onlyAnswers = answers.length > 0 && !left && taken.every((part) => answeredNow.has(part.name));
    const messageId = post(onlyAnswers ? answers.map((one) => one.reply) : undefined);
    for (const { name, reply, answer } of answers) {
      this.owed.delete(reply.requestId);
      turn.answered.add(name);
      reply.answer(answer);
    }
    if (taken.length) turn.spoken.set(messageId, { left, sameDog: taken.every((part) => part.name === own) });
  }

  private turnOn(threadId: string): TurnAsks {
    const turn = this.turns.get(threadId) ?? { askers: new Set<string>(), answered: new Set<string>(), spoken: new Map<string, SpokenFor>() };
    this.turns.set(threadId, turn);
    return turn;
  }
}
