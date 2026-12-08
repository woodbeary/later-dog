import type { CursorState } from "@/components/CursorAvatar";
import { botShowsUnread } from "./bot-unread";
import { lastNonReceipt } from "./receipts";

export type DogState = CursorState;

export const STATE_GROUPS = {
  Lifecycle: ["sleeping", "waking", "idle", "waiting", "listening", "thinking", "searching", "working"],
  Reactions: [
    "excited",
    "surprised",
    "suspicious",
    "angry",
    "drowsy",
    "happy",
    "curious",
    "confused",
    "bored",
    "proud",
    "shy",
    "sad",
    "laughing",
    "scared",
    "playful",
    "celebrate",
  ],
  "Agent morphs": ["orbit", "radar", "progress"],
  "Product cycle": [
    "spawning",
    "humming",
    "loading",
    "dictating",
    "writing",
    "sending",
    "receiving",
    "uploading",
    "notifying",
    "alerting",
    "dragging",
    "bouncing",
    "powering-down",
  ],
} satisfies Record<string, DogState[]>;

export const DOG_COLOR_NAMES = [
  "yellow",
  "green",
  "blue",
  "red",
  "orange",
  "purple",
  "cyan",
  "pink",
  "teal",
  "coral",
] as const;

export type DogColor = (typeof DOG_COLOR_NAMES)[number];

export const DEFAULT_DOG_COLOR: DogColor = "yellow";

export function dogTint(color: string | undefined): DogColor {
  return color && Object.hasOwn(DOG_COLORS, color) ? (color as DogColor) : DEFAULT_DOG_COLOR;
}

export const DOG_COLORS = {
  green: "#009957",
  blue: "#377FE6",
  red: "#D94B52",
  orange: "#E78531",
  purple: "#8057C8",
  cyan: "#0EA5C6",
  pink: "#D84F8B",
  yellow: "#D8A729",
  teal: "#01A492",
  coral: "#E5634E",
} satisfies Record<DogColor, string>;

export const DOG_MOTIONS = [
  "arrive",
  "switch",
  "customize",
  "alert",
  "thinking",
  "working",
  "launch",
  "success",
  "celebrate",
  "blink",
  "surprise",
  "failure",
] as const;

export type DogMotion = "none" | (typeof DOG_MOTIONS)[number];

export const PICKABLE_STATES: DogState[] = [
  "idle",
  "happy",
  "curious",
  "drowsy",
  "working",
  "thinking",
  "listening",
  "sleeping",
  "suspicious",
  "proud",
];

type MascotMessage = {
  kind: string;
  tool?: { ok?: boolean };
  comm?: unknown;
  needsYou?: { status: string };
};

export type MascotBotProfile = {
  name: string;
  busy?: boolean;
  activity?: string;
  work?: { kind: string; cause?: string };
  unread?: boolean;
  threadId?: string;
  tasks?: Array<{ threadId: string; unread?: boolean }> | null;
  messages?: MascotMessage[];
};

function asksForYou(bot: MascotBotProfile): boolean {
  return bot.activity === "waiting-on-you" || bot.work?.kind === "needs-you" || Boolean(bot.messages?.some((message) => message.needsYou?.status === "waiting"));
}

function runFailed(bot: MascotBotProfile): boolean {
  if (bot.work?.kind === "stopped" && bot.work.cause !== "you") return true;
  const last = lastNonReceipt(bot.messages);
  return last?.kind === "activity" && last.tool?.ok === false;
}

export function stateForBot(bot: MascotBotProfile): DogState {
  if (asksForYou(bot)) return "curious";
  if (bot.work?.kind === "waiting-on-dog") return "waiting";
  if (bot.busy) return turnState(bot.messages);
  if (runFailed(bot)) return "alerting";
  if (botShowsUnread(bot)) return "notifying";
  if (lastNonReceipt(bot.messages)?.kind === "options") return "curious";
  return "idle";
}

export function endedWell(bot: MascotBotProfile): boolean {
  return !bot.busy && (bot.work === undefined || bot.work.kind === "idle") && !runFailed(bot) && !asksForYou(bot);
}

export function turnState(messages: readonly MascotMessage[] | undefined): DogState {
  const last = lastNonReceipt(messages);
  return last?.kind === "activity" && last.tool && last.tool.ok === undefined && !last.comm ? "working" : "thinking";
}
