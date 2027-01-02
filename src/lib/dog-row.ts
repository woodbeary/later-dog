import { currentTaskBot, visibleMessages, type AppState, type Bot } from "@/state/store";
import { helpersLine, type LiveStep } from "../../shared/step-words";
import { BUSY_WORDS, stepLinePhrase } from "./line-words";
import type { DogDoing } from "@/components/dog-motion";
import { botShowsUnread } from "./bot-unread";
import { sidebarWorkLine, somethingRunsFor } from "./work-state";
import { ofThisTurn } from "./work-line";
import type { WorkKind } from "../../shared/work-state";

export type RowDot = "working" | "waiting" | "unread";

export type RowState = "needs-you" | "working" | "running" | "waiting" | "queued";

const WAITS: ReadonlySet<WorkKind> = new Set(["waiting-on-dog", "waiting-for-usage", "waiting-for-computer", "waiting-for-files"]);

export interface DogRowFacts {
  waiting: boolean;
  working: boolean;
  teammates: boolean;
  queued: boolean;
  unread: boolean;
  work: string | null;
  step: string | null;
  doing: DogDoing | null;
  helperAsk: string | null;
  held: string | null;
  state: RowState | null;
  moving: boolean;
  dot: RowDot | null;
}

type Stepped = { step?: LiveStep | null; turnStartedAt?: number };

function liveStepOf(bot: Bot): LiveStep | null {
  const task = bot.tasks?.find((candidate) => candidate.threadId === bot.threadId);
  const { step, turnStartedAt } = (task ?? bot) as Stepped;
  return step && ofThisTurn(step.startedAt, turnStartedAt) ? step : null;
}

export function dogRowFacts(bot: Bot, pendingQueued: AppState["pendingQueued"]): DogRowFacts {
  const current = currentTaskBot(bot);
  const waiting = current.activity === "waiting-on-you" || visibleMessages(current).some((message) => message.needsYou?.status === "waiting");
  const working = !waiting && (Boolean(current.busy) || current.activity === "working");
  const teammates = !waiting && !working && Boolean(current.waitingForTeammates);
  const queued = Boolean(pendingQueued[bot.threadId]?.length);
  const unread = botShowsUnread(bot);
  const live = liveStepOf(bot);
  const helpers = waiting ? null : helpersLine(current.waitingOn ?? []);
  const asking = waiting || bot.activity === "waiting-on-you";
  const aside = Boolean(bot.busy) && bot.activity !== "waiting-on-you";
  const running = current.work?.kind === "running";
  const runningAside = Boolean(bot.tasks?.some((task) => task.work?.kind === "running"));
  const busy = !waiting && (working || aside || runningAside || somethingRunsFor(current));
  const state: RowState | null = asking ? "needs-you"
    : current.work && WAITS.has(current.work.kind) ? "waiting"
    : working ? "working"
    : running ? "running"
    : somethingRunsFor(current) ? "waiting"
    : queued ? "queued"
    : aside ? "working"
    : runningAside ? "running"
    : null;
  const held = !waiting && (current.work?.kind === "stopped" || current.work?.kind === "waiting-for-usage");
  return {
    waiting,
    working,
    teammates,
    queued,
    unread,
    work: waiting ? null : sidebarWorkLine(current.work),
    step: working ? (live ? stepLinePhrase(live) : BUSY_WORDS.working) : null,
    doing: working ? (current.work?.kind === "retrying" ? "retrying" : live?.kind ?? null) : null,
    helperAsk: helpers?.needsYou ? helpers.text : null,
    held: held ? sidebarWorkLine(current.work) : null,
    state,
    moving: working || (!waiting && aside),
    dot: waiting ? "waiting" : busy ? "working" : unread ? "unread" : null,
  };
}
