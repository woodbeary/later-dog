import type { Message, OptionCardData } from "@/state/store";
import type { OptionCardData as WireCard, WireMessage } from "../../shared/wire";
import { quietTranscriptItemShown } from "./quiet-lines";
import { optionsRowShape, settledToolAnswer, statusRow } from "./row-shape";
import type { TalkTranscriptItem } from "./talk-runs";
import { localDay } from "./transcript-derivations";
import { isUnread } from "./unread-boundary";

type Tool = NonNullable<Message["tool"]>;
type WireTool = NonNullable<WireMessage["tool"]>;

const MESSAGE_FIELD_MAY_FOLD = {
  id: true, role: true, kind: true, at: true, parentId: true, gapParentId: true, turnId: true, requestMessageId: true, tool: true, card: true,
  text: false, attachments: false, png: false, mime: false, hasImage: false, linkPreviews: false, reactions: false, replyToId: false,
  from: false, comm: false, threadRef: false, cloudTask: false, fyi: false, needsYou: false, roomRequest: false, answeringDogs: false,
  handoffId: false, exchange: false, exchanges: false, connector: false, secret: false, secureForm: false, routineRun: false,
  digest: false, compaction: false, results: false, ran: false, peerAsk: false, peerPost: false, routedBy: false, sender: false,
  via: false, relayed: false, aside: false, webhookPost: false, fromRoutine: false, ownersRoutine: false, steered: false, readAt: false,
  sendId: false, held: false, queued: false, queueId: false, turnSucceeded: false, turnMoved: false, turnTerminal: false,
  requestPending: false, requestCancelled: false,
} satisfies Record<keyof Message | keyof WireMessage, boolean>;

const TOOL_FIELD_MAY_FOLD = {
  name: true, ok: true,
  spoken: false, detail: false, summary: false, input: false, output: false, outputPath: false, itemId: false, fullResult: false,
  setup: false, terminal: false, claudeUpdate: false, pickup: false, place: false, quota: false, carry: false, resume: false,
  statusLine: false, compaction: false, startFresh: false, repeats: false, wentAhead: false, leftRunning: false,
} satisfies Record<keyof Tool | keyof WireTool, boolean>;

const CARD_FIELD_MAY_FOLD = {
  title: true, subtitle: true, options: true, optionHints: true, multiSelect: true, requestType: true, requestId: true, tool: true,
  callDigest: true, answered: true, answeredBy: true, answerScope: true, dismissed: true, approvalScope: true, allowKey: true,
  allowSession: true, lasting: true, commandAllowlist: true, nativeActorId: true, nativeActorLabel: true, nativeRunId: true,
  pendingAnswer: false, answeredText: false, autoAnswerAt: false, autoPicked: false, held: false, heldCode: false, expired: false,
  autoApplied: false, undone: false, morningNote: false, outboundRequest: false, routineRequest: false, skillRequest: false,
  profileRequest: false, modelRequest: false, questionRequest: false, takeoverRequest: false, deviceApproval: false,
  routinePause: false, firstTasks: false,
} satisfies Record<keyof OptionCardData | keyof WireCard, boolean>;

const NAME = "(?:(?![.!?;:]\\s)[^—\\n])+";

const PLAIN_NOTICES: readonly RegExp[] = [
  `${NAME} is answering again\\.`,
  `${NAME} picked the conversation back up\\.`,
  `Running on ${NAME}, this dog's own account\\.`,
  `Running on ${NAME} instead of ${NAME}\\.`,
  `Running on ${NAME} — it has more usage left than ${NAME}, so work is spread across your accounts\\.`,
  `Running on ${NAME} — it's (?:turned on|signed in) again\\.`,
  "Starting fresh from a summary of this chat\\.",
  "The chat outgrew the model's context, so later\\.dog summarized it and carried on with the same job\\.",
].map((words) => new RegExp(`^${words}$`));

const WHY_IT_ASKED: ReadonlySet<string> = new Set(["approval.held.native", "approval.held.sandbox", "approval.held.webhook"]);

function carriesOnly(value: object, mayFold: Record<string, boolean>): boolean {
  return Object.entries(value).every(([field, held]) => held === undefined || mayFold[field] === true);
}

function quietStatus(message: Message): boolean {
  const tool = message.tool;
  const row = statusRow(message);
  if (!row || tool?.ok !== true || !carriesOnly(tool, TOOL_FIELD_MAY_FOLD)) return false;
  switch (row.shape) {
    case "line":
      return PLAIN_NOTICES.some((words) => words.test(row.text));
    case "went-ahead":
    case "carried":
    case "continue":
      return false;
    default:
      return row satisfies never;
  }
}

function withoutWhyItAsked(card: OptionCardData): OptionCardData {
  return card.heldCode !== undefined && WHY_IT_ASKED.has(card.heldCode) ? { ...card, held: undefined, heldCode: undefined } : card;
}

function quietCard(message: Message): boolean {
  const card = message.card;
  if (!card || !carriesOnly(withoutWhyItAsked(card), CARD_FIELD_MAY_FOLD)) return false;
  const shape = optionsRowShape(card);
  switch (shape) {
    case "approval":
      return settledToolAnswer(card) === "allow";
    case "takeover":
    case "device":
    case "question":
    case "choice":
      return false;
    default:
      return shape satisfies never;
  }
}

export function rowIsQuiet(message: Message): boolean {
  if (!carriesOnly(message, MESSAGE_FIELD_MAY_FOLD)) return false;
  switch (message.kind) {
    case "activity":
      return quietStatus(message);
    case "options":
      return quietCard(message);
    case "text":
    case "screen":
    case "connector":
    case "secret":
    case "routine.run":
    case "goal.run":
    case "digest":
    case "compaction":
      return false;
    default:
      return message.kind satisfies never;
  }
}

const QUIET_RUN_STARTS_AT = 2;

type MessageItem = Extract<TalkTranscriptItem, { kind: "message" }>;

export interface QuietRunItem {
  kind: "quiet";
  id: string;
  members: MessageItem[];
  messages: Message[];
}

export type ChatItem = TalkTranscriptItem | QuietRunItem;

export interface QuietContext {
  unreadSince: number | null;
  used: ReadonlySet<string>;
}

function drawn(item: TalkTranscriptItem): boolean {
  if (item.kind === "run" || item.kind === "turn") return false;
  return item.kind !== "message" || quietTranscriptItemShown(item, false) || Boolean(item.message.fyi);
}

function startsApart(run: readonly MessageItem[], next: Message, unreadSince: number | null): boolean {
  if (localDay(run.at(-1)!.message.at) !== localDay(next.at)) return true;
  return isUnread(next, unreadSince) && !run.some((item) => isUnread(item.message, unreadSince));
}

export function foldQuiet(items: readonly TalkTranscriptItem[], { unreadSince, used }: QuietContext): ChatItem[] {
  const newest = items.findLast(drawn);
  const out: ChatItem[] = [];
  let members: MessageItem[] = [];
  let undrawn: TalkTranscriptItem[] = [];
  const close = () => {
    if (members.length >= QUIET_RUN_STARTS_AT) {
      const messages = members.map((member) => member.message);
      out.push({ kind: "quiet", id: `quiet:${messages[0]!.id}`, members, messages });
    } else out.push(...members);
    out.push(...undrawn);
    members = [];
    undrawn = [];
  };
  for (const item of items) {
    if (!drawn(item)) {
      (members.length ? undrawn : out).push(item);
    } else if (item === newest || item.kind !== "message" || used.has(item.message.id) || !rowIsQuiet(item.message)) {
      close();
      out.push(item);
    } else {
      if (members.length && startsApart(members, item.message, unreadSince)) close();
      members.push(item);
    }
  }
  close();
  return out;
}
