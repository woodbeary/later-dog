import { composerDraftId, rememberFailedComposerSend } from "@/lib/drafts";
import {
  HELD_ASK_FIRST_MS,
  HELD_GIVE_UP_MS,
  HELD_NOT_SENT,
  heldAskGroups,
  heldReply,
  heldReplyAfterFailure,
  nextHeldAskDelay,
  readHeldSends,
  sortHeldSends,
  writeHeldSends,
  type HeldSend,
} from "@/lib/held-sends";
import { heldReadRound, type HeldReadRound } from "@/lib/held-read-round";
import { judgeAtHome, type FetchThread } from "@/lib/held-thread-check";
import {
  SEND_ATTEMPT_TIMEOUT_MS,
  browserStore,
  createOutbox,
  defaultAfter,
  readOutbox,
  writeOutbox,
  type Outbox,
  type OutboxCard,
  type OutboxItem,
} from "@/lib/outbox";
import type { Action, ApiInit, Bot, Group } from "./store";

type Store = ReturnType<typeof browserStore>;

export interface SendOutboxDeps {
  request: (path: string, init: ApiInit) => Promise<any>;
  dispatch: (action: Action) => void;
  showError: (error: unknown, threadId: string) => void;
  store?: Store;
  after?: (ms: number, run: () => void) => () => void;
  now?: () => number;
  cardAnswered?: (card: OutboxCard, answer: string, threadId: string) => void;
  cardAnswerFailed?: (card: OutboxCard) => void;
  lineOnThread?: (threadId: string, sendId: string) => boolean;
  confirmAtHome?: () => void;
  fetchThread?: FetchThread;
}

export interface SendHooks {
  ready?: Promise<unknown>;
  onError?: () => void;
}

export interface SendOutbox {
  send(item: OutboxItem, hooks?: SendHooks): void;
  pending(bots: readonly Pick<Bot, "messages">[], groups: GroupChats, queues?: unknown): OutboxItem[];
  echoed(sendId: string, line?: { messageId: string; threadId: string; at?: unknown }): void;
  queued(queues: unknown): void;
  settleHeld(bots: readonly Pick<Bot, "messages">[], groups: readonly Pick<Group, "messages">[], queues?: unknown): Promise<void>;
  cancelled(queueId: string): void;
  resume(): void;
  dispose(): void;
}

type GroupChats = readonly (Pick<Group, "messages"> & Partial<Pick<Group, "threadId" | "tasks">>)[];

export class SendRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SendRefusedError";
  }
}

const QUEUE_REASONS = new Set(["capacity", "group-turn", "updating"]);

const admittedAtEdge = (body: unknown): boolean => (body as { admitted?: unknown } | null)?.admitted === "edge";

function pathFor(item: OutboxItem): string {
  return item.target.kind === "bot"
    ? `/api/bots/${item.target.botId}/messages`
    : `/api/groups/${item.target.groupId}/messages`;
}

function payloadFor(item: OutboxItem): Record<string, unknown> {
  const base = { text: item.text, replyToId: item.replyToId, threadId: item.threadId || undefined, sendId: item.sendId };
  return item.target.kind === "bot" ? { ...base, deliver: item.target.deliver } : base;
}

export function queueRowsWithSendIds(queues: unknown): Array<{ threadId: string; queueId: unknown; sendId: string }> {
  if (typeof queues !== "object" || queues === null) return [];
  return Object.entries(queues as Record<string, unknown>).flatMap(([threadId, entries]) =>
    Array.isArray(entries)
      ? entries.flatMap((entry) => {
          const { sendId, queueId } = (entry ?? {}) as { sendId?: unknown; queueId?: unknown };
          return typeof sendId === "string" && sendId ? [{ threadId, queueId, sendId }] : [];
        })
      : [],
  );
}

export function sendIdsInQueues(queues: unknown): string[] {
  return queueRowsWithSendIds(queues).map((row) => row.sendId);
}

export function sendIdsQueuedAtHome(queues: unknown): string[] {
  return queueRowsWithSendIds(queues).filter((row) => row.queueId !== row.sendId).map((row) => row.sendId);
}

const OPTIMISTIC_LINE_ID = /^optimistic-/;
const EDGE_LINE_ID = /^desk-/;

type Chats = readonly Pick<Bot | Group, "messages">[];

function sendIdsOnLines(chats: Chats, counts: (messageId: string) => boolean): string[] {
  return chats.flatMap((chat) => (chat.messages ?? []).flatMap((message) => (message.sendId && counts(message.id) ? [message.sendId] : [])));
}

function landedSendIds(bots: Chats, groups: Chats, queues: unknown): Set<string> {
  return new Set([...sendIdsInQueues(queues), ...sendIdsOnLines([...bots, ...groups], (id) => !OPTIMISTIC_LINE_ID.test(id))]);
}

function sendIdsAtHome(bots: Chats, groups: Chats, queues: unknown): Set<string> {
  return new Set([...sendIdsQueuedAtHome(queues), ...sendIdsOnLines([...bots, ...groups], (id) => !OPTIMISTIC_LINE_ID.test(id) && !EDGE_LINE_ID.test(id))]);
}

function stampedTime(at: unknown): number | undefined {
  return typeof at === "number" && Number.isFinite(at) && at > 0 ? at : undefined;
}

function edgeTimesOnLines(bots: Chats, groups: Chats): Map<string, number> {
  const times = new Map<string, number>();
  for (const chat of [...bots, ...groups]) {
    for (const message of chat.messages ?? []) {
      const at = stampedTime(message.at);
      if (message.sendId && EDGE_LINE_ID.test(message.id) && at !== undefined) times.set(message.sendId, at);
    }
  }
  return times;
}

function threadsOfSendsAtEdge(bots: Chats, groups: Chats, queues: unknown): Map<string, string> {
  const atHome = sendIdsAtHome(bots, groups, queues);
  const threads = new Map<string, string>();
  for (const chat of [...bots, ...groups]) {
    const threadId = (chat as { threadId?: unknown }).threadId;
    for (const message of chat.messages ?? []) {
      if (message.sendId && EDGE_LINE_ID.test(message.id)) threads.set(message.sendId, typeof threadId === "string" ? threadId : "");
    }
  }
  for (const row of queueRowsWithSendIds(queues)) if (row.queueId === row.sendId) threads.set(row.sendId, row.threadId);
  for (const sendId of atHome) threads.delete(sendId);
  return threads;
}

interface Refresh {
  bots: Chats;
  groups: Chats;
  queues: unknown;
}

interface HeldSendKeeper {
  keep(send: HeldSend): void;
  forget(sendId: string): void;
  settle(refresh: Refresh | null): Promise<void>;
  dispose(): void;
}

function createHeldSendKeeper(deps: {
  request: SendOutboxDeps["request"];
  fetchThread: FetchThread;
  store: Store;
  after: (ms: number, run: () => void) => () => void;
  now: () => number;
  onLost: (send: HeldSend) => void;
  onGone: (send: HeldSend) => void;
  onThread: (send: HeldSend) => boolean;
  confirmAtHome: () => void;
  onReleased: (send: HeldSend) => void;
  onCancelled: (send: HeldSend) => void;
}): HeldSendKeeper {
  const { store } = deps;
  let settling: Promise<void> | null = null;
  let followUp: Refresh | null = null;
  let askAgainIn = HELD_ASK_FIRST_MS;
  let stopAskTimer: (() => void) | null = null;
  let disposed = false;
  let refreshAsked = false;
  const forgottenWhileAsking = new Set<string>();
  const pastGiveUp = new Set<string>();

  const stopAsking = () => {
    stopAskTimer?.();
    stopAskTimer = null;
  };

  const askLater = (ms: number) => {
    stopAsking();
    const held = readHeldSends(store);
    if (disposed || held.every((send) => pastGiveUp.has(send.sendId))) return;
    stopAskTimer = deps.after(ms, () => {
      stopAskTimer = null;
      askAgainIn = nextHeldAskDelay(ms);
      void settle(null);
    });
  };

  const settleOnce = async (refresh: Refresh | null): Promise<{ signedIn: boolean }> => {
    const held = readHeldSends(store);
    const atHome = refresh ? sendIdsAtHome(refresh.bots, refresh.groups, refresh.queues) : new Set<string>();
    const waiting = held.filter((send) => !atHome.has(send.sendId));
    if (waiting.length !== held.length) {
      writeHeldSends(store, waiting);
      const waitingIds = new Set(waiting.map((send) => send.sendId));
      for (const send of held) if (!waitingIds.has(send.sendId)) deps.onReleased(send);
    }
    const round = heldReadRound(deps.fetchThread, deps.after);
    try {
      return await askAndJudge(waiting, refresh, round);
    } finally {
      round.close();
    }
  };

  const askAndJudge = async (waiting: HeldSend[], refresh: Refresh | null, round: HeldReadRound): Promise<{ signedIn: boolean }> => {
    let undecided = false;
    for (const group of heldAskGroups(waiting)) {
      const ids = group.map((send) => send.sendId);
      const reply = await deps
        .request(`/api/held-sends?ids=${ids.join(",")}`, { timeoutMs: 10_000, rideWake: false })
        .then(heldReply, heldReplyAfterFailure);
      if (reply === "signed-out") return { signedIn: false };
      const asked = new Set(ids);
      const stillWanted = group.filter((send) => !forgottenWhileAsking.has(send.sendId));
      const { keep, lost, gone } = sortHeldSends(stillWanted, reply, deps.now());
      const onThread = gone.filter((send) => deps.onThread(send));
      const unconfirmed = gone.filter((send) => !onThread.includes(send));
      const judged = unconfirmed.length > 0 ? await judgeAtHome(unconfirmed, await round.queues(), round.thread) : { delivered: [], notSent: [], unread: [] };
      const wanted = (sends: readonly HeldSend[]) => sends.filter((send) => !forgottenWhileAsking.has(send.sendId));
      const delivered = wanted([...onThread, ...judged.delivered]);
      const notSent = wanted(judged.notSent);
      const wait = wanted(judged.unread);
      for (const send of stillWanted) pastGiveUp.delete(send.sendId);
      for (const send of wait) if (deps.now() - send.at >= HELD_GIVE_UP_MS) pastGiveUp.add(send.sendId);
      if (!refresh && wait.some((send) => !pastGiveUp.has(send.sendId))) undecided = true;
      writeHeldSends(store, [...readHeldSends(store).filter((send) => !asked.has(send.sendId)), ...wanted(keep), ...wait]);
      for (const send of wanted(lost)) deps.onLost(send);
      for (const send of delivered) deps.onGone(send);
      for (const send of notSent) deps.onLost(send);
    }
    if (undecided) {
      refreshAsked = true;
      deps.confirmAtHome();
    }
    return { signedIn: true };
  };

  const settle = (refresh: Refresh | null): Promise<void> => {
    if (refresh && refreshAsked) refreshAsked = false;
    else if (refresh) askAgainIn = HELD_ASK_FIRST_MS;
    if (settling) {
      if (refresh) followUp = refresh;
      return settling;
    }
    stopAsking();
    settling = (async () => {
      let signedIn = true;
      try {
        let current = refresh;
        do {
          followUp = null;
          ({ signedIn } = await settleOnce(current));
          current = followUp;
        } while (current);
      } finally {
        settling = null;
        forgottenWhileAsking.clear();
        if (signedIn) askLater(askAgainIn);
      }
    })();
    return settling;
  };

  askLater(askAgainIn);

  return {
    keep(send) {
      writeHeldSends(store, [...readHeldSends(store).filter((held) => held.sendId !== send.sendId), send]);
      askAgainIn = HELD_ASK_FIRST_MS;
      if (!settling) askLater(askAgainIn);
    },
    forget(sendId) {
      const held = readHeldSends(store);
      const rest = held.filter((send) => send.sendId !== sendId);
      pastGiveUp.delete(sendId);
      if (rest.length !== held.length) {
        writeHeldSends(store, rest);
        for (const send of held) if (send.sendId === sendId) deps.onCancelled(send);
      }
      if (settling) forgottenWhileAsking.add(sendId);
      else if (rest.length === 0) stopAsking();
    },
    settle,
    dispose() {
      disposed = true;
      stopAsking();
    },
  };
}

export function createSendOutbox(deps: SendOutboxDeps): SendOutbox {
  const store = "store" in deps ? deps.store : browserStore();
  const hooks = new Map<string, SendHooks>();
  const now = deps.now ?? Date.now;
  const recoveryOf = (item: OutboxItem, threadId: string) => ({
    draftId: item.recovery?.draftId ?? composerDraftId(item.target.kind === "bot" ? { botId: item.target.botId } : { groupId: item.target.groupId }, threadId),
    text: item.recovery?.text ?? item.text,
  });
  const heldCopy = (item: OutboxItem, threadId: string, edgeAt: unknown): HeldSend => {
    const stamped = stampedTime(edgeAt);
    return {
      sendId: item.sendId,
      threadId,
      ...recoveryOf(item, threadId),
      requestText: item.text,
      replyToId: item.replyToId,
      ...(item.card ? { card: item.card } : {}),
      at: now(),
      ...(stamped !== undefined ? { edgeAt: stamped } : {}),
    };
  };
  const delivered = (item: { card?: OutboxCard; text?: string; requestText?: string; threadId: string }) => {
    if (item.card) deps.cardAnswered?.(item.card, item.requestText ?? item.text ?? "", item.threadId);
  };
  const undelivered = (item: { card?: OutboxCard }) => {
    if (item.card) deps.cardAnswerFailed?.(item.card);
  };
  const settle = (item: OutboxItem, body: any): boolean => {
    if (body?.message && typeof body.threadId === "string") {
      deps.dispatch({ type: "messageAdded", threadId: body.threadId, message: body.message });
    }
    if (admittedAtEdge(body)) return false;
    const queuedIn = body?.queued && typeof body.queueId === "string" ? (typeof body.threadId === "string" ? body.threadId : item.threadId) : "";
    if (queuedIn) {
      deps.dispatch({ type: "optimisticMessageRemoved", threadId: queuedIn, sendId: item.sendId });
      deps.dispatch({
        type: "pendingQueued",
        threadId: queuedIn,
        queueId: body.queueId,
        text: item.text,
        sendId: item.sendId,
        reason: item.target.kind === "bot" && QUEUE_REASONS.has(body.reason) ? body.reason : undefined,
      });
      if (body.queueId === item.sendId) {
        heldSends.keep(heldCopy(item, queuedIn, body.at));
        return true;
      }
    }
    return false;
  };

  const outbox: Outbox = createOutbox({
    after: deps.after,
    save: (items) => writeOutbox(store, items),
    attempt: async (item) => {
      const ready = hooks.get(item.sendId)?.ready;
      if (ready) {
        try {
          await ready;
        } catch (error) {
          throw new SendRefusedError(error instanceof Error && error.message ? error.message : "This message was not sent.");
        }
        const kept = hooks.get(item.sendId);
        if (kept) hooks.set(item.sendId, { onError: kept.onError });
      }
      const body = await deps.request(pathFor(item), {
        method: "POST",
        body: JSON.stringify(payloadFor(item)),
        timeoutMs: SEND_ATTEMPT_TIMEOUT_MS,
        rideWake: false,
      });
      hooks.delete(item.sendId);
      if (!settle(item, body)) delivered(item);
    },
    onHeld: (item) => deps.dispatch({ type: "sendHeld", threadId: item.threadId, sendId: item.sendId }),
    onFinal: (item, error) => {
      const onError = hooks.get(item.sendId)?.onError;
      hooks.delete(item.sendId);
      deps.dispatch({ type: "optimisticMessageRemoved", threadId: item.threadId, sendId: item.sendId });
      undelivered(item);
      deps.showError(error, item.threadId);
      if (onError) onError();
      else {
        const { draftId, text } = recoveryOf(item, item.threadId);
        rememberFailedComposerSend(draftId, { sendId: item.sendId, text, requestText: item.text, replyToId: item.replyToId, threadId: item.threadId });
      }
    },
  });
  outbox.restore(readOutbox(store));

  const notSent = (send: HeldSend) => {
    deps.dispatch({ type: "consumePendingQueued", threadId: send.threadId, queueId: send.sendId });
    undelivered(send);
    rememberFailedComposerSend(send.draftId, { sendId: send.sendId, text: send.text, requestText: send.requestText, replyToId: send.replyToId, threadId: send.threadId });
    deps.showError(new SendRefusedError(HELD_NOT_SENT), send.threadId);
  };

  const heldSends = createHeldSendKeeper({
    request: deps.request,
    fetchThread: deps.fetchThread ?? ((path, init) => fetch(path, init)),
    store,
    after: deps.after ?? defaultAfter,
    now,
    onLost: (send) => notSent(send),
    onThread: (send) => Boolean(deps.lineOnThread?.(send.threadId, send.sendId)),
    onGone: (send) => {
      deps.dispatch({ type: "consumePendingQueued", threadId: send.threadId, queueId: send.sendId });
      delivered(send);
    },
    confirmAtHome: () => deps.confirmAtHome?.(),
    onReleased: delivered,
    onCancelled: undelivered,
  });

  const keepIfAtEdge = (item: OutboxItem, atEdge: ReadonlyMap<string, string>, edgeTimes: ReadonlyMap<string, number> = new Map()) => {
    const threadId = atEdge.get(item.sendId);
    if (threadId === undefined) {
      delivered(item);
      return;
    }
    heldSends.keep(heldCopy(item, threadId || item.threadId, edgeTimes.get(item.sendId)));
  };

  let heldGroupRowsShown = false;
  const showHeldGroupRows = (bots: Chats, groups: GroupChats, queues: unknown) => {
    if (heldGroupRowsShown) return;
    heldGroupRowsShown = true;
    const groupThreads = new Set(groups.flatMap((group) => [group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)]));
    const atHome = sendIdsAtHome(bots, groups, queues);
    for (const send of readHeldSends(store)) {
      if (!groupThreads.has(send.threadId) || atHome.has(send.sendId)) continue;
      deps.dispatch({ type: "pendingQueued", threadId: send.threadId, queueId: send.sendId, text: send.requestText });
    }
  };

  const showHeldCards = (bots: Chats, groups: Chats, queues: unknown) => {
    const atHome = sendIdsAtHome(bots, groups, queues);
    for (const send of readHeldSends(store)) {
      if (send.card && !atHome.has(send.sendId)) deps.dispatch({ type: "cardSending", card: send.card, answer: send.requestText });
    }
  };

  const forget = (sendId: string) => {
    hooks.delete(sendId);
    outbox.acknowledge(sendId);
  };

  return {
    send(item, sendHooks) {
      sendHooks?.ready?.catch(() => {});
      if (sendHooks) hooks.set(item.sendId, sendHooks);
      outbox.enqueue(item);
    },
    pending(bots, groups, queues) {
      showHeldGroupRows(bots, groups, queues);
      showHeldCards(bots, groups, queues);
      const landed = landedSendIds(bots, groups, queues);
      const atEdge = threadsOfSendsAtEdge(bots, groups, queues);
      const edgeTimes = edgeTimesOnLines(bots, groups);
      for (const item of outbox.items()) {
        if (!landed.has(item.sendId)) continue;
        keepIfAtEdge(item, atEdge, edgeTimes);
        forget(item.sendId);
      }
      return outbox.items();
    },
    echoed(sendId, line) {
      if (line && EDGE_LINE_ID.test(line.messageId)) {
        const item = outbox.items().find((waiting) => waiting.sendId === sendId);
        if (item) heldSends.keep(heldCopy(item, line.threadId || item.threadId, line.at));
      } else {
        const item = outbox.items().find((waiting) => waiting.sendId === sendId);
        if (item) delivered(item);
      }
      forget(sendId);
    },
    queued(queues) {
      const waiting = new Set(sendIdsInQueues(queues));
      const atEdge = threadsOfSendsAtEdge([], [], queues);
      for (const item of outbox.items()) {
        if (!waiting.has(item.sendId)) continue;
        deps.dispatch({ type: "optimisticMessageRemoved", threadId: item.threadId, sendId: item.sendId });
        keepIfAtEdge(item, atEdge);
        forget(item.sendId);
      }
    },
    settleHeld: (bots, groups, queues) => heldSends.settle({ bots, groups, queues }),
    cancelled: (queueId) => heldSends.forget(queueId),
    resume: () => outbox.resume(),
    dispose: () => {
      heldSends.dispose();
      outbox.dispose();
    },
  };
}
