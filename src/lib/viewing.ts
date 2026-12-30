type Glance = Pick<Document, "hasFocus" | "visibilityState">;

type ViewedBot = {
  id: string;
  threadId: string;
  unread?: boolean;
  tasks?: ReadonlyArray<{ threadId: string; unread?: boolean }> | null;
};

type Viewed = {
  selectedId: string | null;
  routinesOpen?: boolean;
  taskView?: { botId: string; threadId: string } | null;
  bots: readonly ViewedBot[];
  groups: ReadonlyArray<{ id: string; unread?: boolean }>;
};

export type ReadRequest = { path: string; body?: string };

export function personIsLooking(glance: Glance | undefined = typeof document === "undefined" ? undefined : document): boolean {
  return !glance || (glance.visibilityState !== "hidden" && glance.hasFocus());
}

export function selectedChatUnread(bot: ViewedBot): boolean {
  const task = bot.tasks?.find((candidate) => candidate.threadId === bot.threadId);
  return Boolean(task?.unread || (!bot.tasks && bot.unread));
}

export function chatCovered({ routinesOpen, taskView }: Pick<Viewed, "routinesOpen" | "taskView">, threadId?: string): boolean {
  return Boolean(routinesOpen || (taskView && taskView.threadId !== threadId));
}

export function readWhenBack(state: Viewed): ReadRequest | null {
  if (!state.selectedId || state.routinesOpen) return null;
  if (state.taskView) {
    const { botId, threadId } = state.taskView;
    const task = state.bots.find((candidate) => candidate.id === botId)?.tasks?.find((candidate) => candidate.threadId === threadId);
    return task?.unread ? { path: `/api/bots/${botId}/read`, body: JSON.stringify({ threadId }) } : null;
  }
  const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
  if (bot) {
    return selectedChatUnread(bot)
      ? { path: `/api/bots/${bot.id}/read`, body: JSON.stringify({ threadId: bot.threadId }) }
      : null;
  }
  const group = state.groups.find((candidate) => candidate.id === state.selectedId);
  return group?.unread ? { path: `/api/groups/${group.id}/read` } : null;
}
