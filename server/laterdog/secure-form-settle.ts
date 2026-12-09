import { noteDiagnostic } from "./diagnostics-journal.ts";

export const SETTLE_TAIL = 60;
export const SETTLE_AFTER_START_MS = 20_000;

export interface SettleMessage {
  id: string;
  role: string;
  kind: string;
  sender?: unknown;
  peerAsk?: unknown;
  secureForm?: { status?: string };
}

export interface SettleChat {
  botId: string;
  threadId: string;
}

export interface SettleHost {
  chats(): Iterable<SettleChat>;
  tail(threadId: string): readonly SettleMessage[];
  close(chat: SettleChat, messageIds: readonly string[]): number;
}

export function typedByPerson(message: SettleMessage): boolean {
  return message.role === "user" && message.kind === "text" &&
    message.sender !== undefined && message.sender !== null &&
    (message.peerAsk === undefined || message.peerAsk === null);
}

export function formsAnsweredLater(messages: readonly SettleMessage[]): string[] {
  const answered: string[] = [];
  let typedLater = false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (typedByPerson(message)) typedLater = true;
    else if (typedLater && message.kind === "secret" && message.secureForm?.status === "open") answered.push(message.id);
  }
  return answered.reverse();
}

const nextTurnOfTheLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export async function settleFormsAnsweredInChat(host: SettleHost): Promise<number> {
  let closed = 0;
  let first = true;
  for (const chat of host.chats()) {
    if (!first) await nextTurnOfTheLoop();
    first = false;
    const answered = formsAnsweredLater(host.tail(chat.threadId));
    if (!answered.length) continue;
    const here = host.close(chat, answered);
    if (!here) continue;
    closed += here;
    noteDiagnostic("form-settled", { botId: chat.botId, threadId: chat.threadId, note: "an open sign-in form closed because the person had already replied in the chat", fields: { closed: here } });
  }
  return closed;
}
