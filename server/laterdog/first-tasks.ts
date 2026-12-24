import type { OptionCardData } from "../../shared/wire.ts";

export const FIRST_TASKS = [
  "Plan five easy dinners and write the shopping list",
  "Give me a 15-minute workout I can do at home",
  "Draft a friendly note asking to move a meeting",
] as const;

export function firstTasksCard(): OptionCardData {
  return {
    title: "Three things I can do right now",
    subtitle: "Tap one to start, or type your own.",
    options: [...FIRST_TASKS],
    firstTasks: { version: 1 },
  };
}

export interface FirstTasksStore {
  bots: ReadonlyArray<{ id: string; threadId: string; hidden?: boolean }>;
  tasks(botId: string): ReadonlyArray<unknown>;
  messagesFor(threadId: string): ReadonlyArray<{ id: string; role: string; card?: OptionCardData }>;
  appendMessage(threadId: string, message: { role: "bot"; kind: "options"; text: string; card: OptionCardData }): unknown;
  patchMessage(threadId: string, messageId: string, patch: { card: OptionCardData }): unknown;
}

export interface FirstTasksDeps {
  store: FirstTasksStore;
  enabled(): boolean;
  onboarded(): boolean;
}

const stillOpen = (card: OptionCardData | undefined): card is OptionCardData =>
  Boolean(card?.firstTasks && !card.answered && !card.dismissed);

export class FirstTasks {
  private readonly deps: FirstTasksDeps;

  constructor(deps: FirstTasksDeps) {
    this.deps = deps;
  }

  offer(botId: string): boolean {
    const { store, enabled, onboarded } = this.deps;
    if (!enabled() || onboarded()) return false;
    const [dog, ...others] = store.bots.filter((bot) => !bot.hidden);
    if (dog?.id !== botId || others.length > 0 || store.tasks(botId).length !== 1) return false;
    const messages = store.messagesFor(dog.threadId);
    if (messages.length > 1 || messages.some((message) => message.role === "user" || message.card)) return false;
    const card = firstTasksCard();
    store.appendMessage(dog.threadId, { role: "bot", kind: "options", text: `${card.title}. ${card.subtitle}`, card });
    return true;
  }

  retire(threadId: string): void {
    if (!this.deps.enabled()) return;
    const open = this.deps.store.messagesFor(threadId).find((message) => stillOpen(message.card));
    if (open?.card) this.deps.store.patchMessage(threadId, open.id, { card: { ...open.card, dismissed: true } });
  }

  async answer(threadId: string, messageId: string, answered: unknown, start: (text: string, sendId: string) => Promise<unknown>): Promise<void> {
    if (!this.deps.enabled() || typeof answered !== "string") return;
    const card = this.deps.store.messagesFor(threadId).find((message) => message.id === messageId)?.card;
    if (!stillOpen(card) || !card.options.includes(answered)) return;
    await start(answered, `first-tasks-${messageId}`);
  }
}
