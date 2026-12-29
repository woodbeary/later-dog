import { HOME_NOTE_PREAMBLE } from "./home-note.ts";

export const DIGEST_MAX_LETTERS = 25;
export const DIGEST_LETTER_CHARS = 2_000;
export const INBOX_WAITING_LIMIT = 60;

export interface DigestNode {
  id: string;
  botId: string;
  threadId: string;
  groupId?: string;
  parentId?: string;
  status: string;
  reply?: "none" | "result";
  retried?: boolean;
  restarted?: boolean;
  ownTurn?: boolean;
  createdAt: number;
  orderAt?: number;
}

export function joinsDigest(lead: DigestNode, other: DigestNode, parentHolds: (node: DigestNode) => boolean): boolean {
  return other.id !== lead.id && !other.groupId && !lead.groupId && Boolean(other.parentId) &&
    other.botId === lead.botId && other.threadId === lead.threadId && other.status === "queued" &&
    other.retried === undefined && other.restarted === undefined && !other.ownTurn && !parentHolds(other);
}

export function digestBatch<T extends DigestNode>(lead: T, nodes: Iterable<T>, parentHolds: (node: T) => boolean, max = DIGEST_MAX_LETTERS): T[] {
  if (lead.groupId || !lead.parentId || lead.status !== "queued" || lead.ownTurn) return [];
  const order = (node: T) => node.orderAt ?? node.createdAt;
  const asked = new Set<string | undefined>([lead.parentId]);
  return [...nodes].filter((node) => joinsDigest(lead, node, (held) => parentHolds(held as T)))
    .sort((a, b) => order(a) - order(b))
    .filter((node) => !asked.has(node.parentId) && Boolean(asked.add(node.parentId)))
    .slice(0, Math.max(0, max - 1));
}

export interface DigestLetter {
  id: string;
  from: string;
  text: string;
  wantsReply: boolean;
}

const clipped = (text: string) => text.length <= DIGEST_LETTER_CHARS ? text : `${text.slice(0, DIGEST_LETTER_CHARS)}… (the full message is in this chat)`;

export function digestTurnText(letters: readonly DigestLetter[], authority: string, runNote = ""): string {
  const silent = letters.filter((letter) => !letter.wantsReply).length;
  const head = `${letters.length} teammate messages arrived while you were busy. They come to you together as one digest instead of one turn each. ${authority}`;
  const how = "Read them all first. Act only on what needs action, merge overlapping asks, and answer in one reply that names each teammate you answer." +
    (silent ? ` ${silent === letters.length ? "None of them waits" : `${silent} of them do not wait`} for your reply and will not see it; if something needs the person, say so in this chat.` : "") +
    " The person's own messages in this chat always come before this digest.";
  const body = letters.map((letter, index) =>
    `[${index + 1}/${letters.length}] request ${letter.id} from ${letter.from}${letter.wantsReply ? "" : " (no reply wanted)"}\n${clipped(letter.text)}`).join("\n\n");
  return `${head}\n${how}\n\n${body}${runNote}`;
}

export function digestLine(names: readonly string[]): string {
  const unique = [...new Set(names)];
  const shown = unique.length <= 3 ? unique.join(", ") : `${unique.slice(0, 3).join(", ")} and ${unique.length - 3} more`;
  return `Read ${names.length} messages together from ${shown}`;
}

export type InboxBusyReason = "inbox_full" | "sender_full";

export interface InboxBusy {
  why: InboxBusyReason;
  waiting: number;
  limit: number;
  retryAfterSec: number;
  text: string;
}

export function inboxBusy(name: string, waiting: number, fromSender: number, limit = INBOX_WAITING_LIMIT): InboxBusy | null {
  const senderLimit = Math.max(1, Math.floor(limit / 3));
  if (waiting >= limit) {
    return { why: "inbox_full", waiting, limit, retryAfterSec: 120,
      text: `busy: ${name} already has ${waiting} messages waiting (the most is ${limit}); it reads them as soon as it can. Send again in a couple of minutes, or fold this into your next message.` };
  }
  if (fromSender >= senderLimit) {
    return { why: "sender_full", waiting: fromSender, limit: senderLimit, retryAfterSec: 60,
      text: `busy: you already have ${fromSender} messages waiting for ${name} (the most from one dog is ${senderLimit}); it reads them as soon as it can. Wait for them to be read, or fold this into one message.` };
  }
  return null;
}

export type NeedStatus = "waiting" | "answered" | "dismissed";

export function proxyStatus(source: NeedStatus | undefined, requestOpen: boolean): NeedStatus {
  if (!source) return "dismissed";
  if (source === "waiting" && !requestOpen) return "dismissed";
  return source;
}

export interface NeedsYouFacts {
  activity: string | undefined;
  delegated: boolean;
  ask: () => string | undefined;
  personWait: boolean;
  signIn: boolean;
}

export function needsYouReal(facts: NeedsYouFacts): boolean {
  if (facts.delegated || facts.signIn || facts.personWait) return true;
  if (facts.activity !== "waiting-on-you") return false;
  return facts.ask() !== undefined;
}

export function shownActivity<T extends string | undefined>(activity: T, busy: boolean, real: boolean): T | "working" | "idle" {
  if (activity !== "waiting-on-you" || real) return activity;
  return busy ? "working" : "idle";
}

export const FYI_WAITING_LIMIT = 20;

export const FYI_SENT =
  "Sent as an FYI: it is added to their chat and read at the start of their next turn. It does not start a turn and nothing comes back, so carry on or finish.";

export const FYI_DETAIL = "added to their chat as an FYI; they read it at the start of their next turn";

export const FYI_IN_GROUP = "An FYI goes to a dog's own chat. In a group chat everyone already reads what you post, so send it there without fyi.";

export interface FyiSender {
  id: string;
  name: string;
  color: string;
}

export interface FyiRow {
  id?: string;
  role: string;
  kind: string;
  turnId?: string;
  from?: { botId: string };
  fyi?: { text: string; to?: string; read?: number; home?: true };
}

export function fyiWaiting(path: readonly FyiRow[], senderId: string): { waiting: number; fromSender: number } {
  const lastTurn = path.findLastIndex((message) => message.role === "bot" && Boolean(message.turnId));
  const held = path.slice(lastTurn + 1).filter((message) => message.fyi && !message.fyi.to && !message.fyi.home && message.fyi.read === undefined);
  return { waiting: held.length, fromSender: held.filter((message) => message.from?.botId === senderId).length };
}

export function fyiBusy(name: string, path: readonly FyiRow[], senderId: string): InboxBusy | null {
  const { waiting, fromSender } = fyiWaiting(path, senderId);
  return inboxBusy(name, waiting, fromSender, FYI_WAITING_LIMIT);
}

export function heldFyi(sender: FyiSender, text: string) {
  return {
    role: "bot" as const, kind: "activity" as const,
    from: { botId: sender.id, name: sender.name, color: sender.color },
    fyi: { text },
    tool: { name: `FYI from ${sender.name}`, ok: true as const },
  };
}

export function sentFyi(sender: FyiSender, to: string, text: string) {
  return {
    role: "bot" as const, kind: "activity" as const,
    from: { botId: sender.id, name: sender.name, color: sender.color },
    fyi: { text, to },
    tool: { name: `FYI to ${to}`, ok: true as const },
  };
}

export const FYI_PREAMBLE = "[Notes teammates left for you since your last turn, for your information. Use them and tell the person about them whenever they are relevant; the teammate is not waiting for an answer:]";
export const FYI_MAX_NOTES = FYI_WAITING_LIMIT;

export interface HeldFyi {
  id: string;
  from?: { name: string };
  fyi?: { text: string; to?: string; read?: number; home?: true };
}

export function unreadFyis<M extends HeldFyi & { kind?: string }>(path: readonly M[]): M[] {
  return path.filter((message) => message.fyi?.text && message.fyi.to === undefined && message.fyi.read === undefined).slice(-FYI_MAX_NOTES);
}

export function withFyis(notes: readonly HeldFyi[], peer: (name: string, text: string) => string, text: string): string {
  if (!notes.length) return text;
  const home = notes.filter((note) => note.fyi!.home);
  const teammates = notes.filter((note) => !note.fyi!.home);
  return [
    ...(home.length ? [HOME_NOTE_PREAMBLE, ...home.map((note) => `- ${note.fyi!.text}`), ""] : []),
    ...(teammates.length ? [FYI_PREAMBLE, ...teammates.map((note) => `- ${peer(note.from?.name ?? "a teammate", note.fyi!.text)}`), ""] : []),
    text,
  ].join("\n");
}
