import { describe, expect, it, vi } from "vitest";
import type { OptionCardData } from "../../shared/wire.ts";
import { sayFirstHello, type FirstHelloDeps } from "./first-hello.ts";
import { FIRST_TASKS, FirstTasks, firstTasksCard, type FirstTasksStore } from "./first-tasks.ts";

interface Line { id: string; role: string; kind?: string; text?: string; card?: OptionCardData }

const greeting: Line = { id: "greeting", role: "bot", kind: "text", text: "Hi, I'm Pepper. What would you like me to do?" };

function home(options: { enabled?: boolean; onboarded?: boolean; messages?: Line[]; dogs?: FirstTasksStore["bots"]; tasks?: number } = {}) {
  const messages = [...(options.messages ?? [greeting])];
  const store: FirstTasksStore = {
    bots: options.dogs ?? [{ id: "dog", threadId: "t1" }],
    tasks: () => Array.from({ length: options.tasks ?? 1 }),
    messagesFor: () => messages,
    appendMessage: (_thread, message) => messages.push({ id: "offer", ...message }),
    patchMessage: (_thread, id, patch) => { Object.assign(messages.find((message) => message.id === id)!, patch); },
  };
  const firstTasks = new FirstTasks({ store, enabled: () => options.enabled ?? true, onboarded: () => options.onboarded ?? false });
  return { firstTasks, messages };
}

describe("the first tasks card", () => {
  it("offers three tasks and asks no second question after the greeting's own", () => {
    const card = firstTasksCard();
    expect(card.options).toEqual([...FIRST_TASKS]);
    expect(card.options).toHaveLength(3);
    expect(card.firstTasks).toEqual({ version: 1 });
    expect(card.requestId).toBeUndefined();
    expect(`${card.title} ${card.subtitle}`).not.toContain("?");
  });

  it("is posted once, after the greeting of a new home's only dog", () => {
    const { firstTasks, messages } = home();
    expect(firstTasks.offer("dog")).toBe(true);
    expect(firstTasks.offer("dog")).toBe(false);
    expect(messages.map((message) => message.card?.firstTasks ? "offer" : message.id)).toEqual(["greeting", "offer"]);
  });

  it.each([
    ["the switch is off", { enabled: false }],
    ["the person finished setting up", { onboarded: true }],
    ["the person has written", { messages: [{ id: "mine", role: "user", kind: "text", text: "hi" }] }],
    ["the chat already has more in it", { messages: [greeting, { id: "later", role: "bot", kind: "text", text: "Done." }] }],
    ["the dog has another thread", { tasks: 2 }],
    ["the home has another dog", { dogs: [{ id: "old", threadId: "t0" }, { id: "dog", threadId: "t1" }] }],
  ])("is not posted when %s", (_why, options) => {
    const { firstTasks, messages } = home(options);
    const before = messages.length;
    expect(firstTasks.offer("dog")).toBe(false);
    expect(messages).toHaveLength(before);
  });

  it("starts a tapped task under one send id per card, and nothing for other words or a settled card", async () => {
    const { firstTasks, messages } = home();
    firstTasks.offer("dog");
    const start = vi.fn(async () => {});
    await firstTasks.answer("t1", "offer", "Something else", start);
    await firstTasks.answer("t1", "offer", undefined, start);
    await firstTasks.answer("t1", "greeting", FIRST_TASKS[0], start);
    expect(start).not.toHaveBeenCalled();
    await firstTasks.answer("t1", "offer", FIRST_TASKS[1], start);
    expect(start).toHaveBeenCalledExactlyOnceWith(FIRST_TASKS[1], "first-tasks-offer");
    firstTasks.retire("t1");
    expect(messages[1]!.card?.dismissed).toBe(true);
    await firstTasks.answer("t1", "offer", FIRST_TASKS[1], start);
    expect(start).toHaveBeenCalledOnce();
  });

  it("leaves the card open when the task could not start, so it can be tapped again", async () => {
    const { firstTasks, messages } = home();
    firstTasks.offer("dog");
    await expect(firstTasks.answer("t1", "offer", FIRST_TASKS[0], async () => { throw new Error("no engine"); })).rejects.toThrow("no engine");
    expect(messages[1]!.card?.dismissed).toBeUndefined();
    const start = vi.fn(async () => {});
    await firstTasks.answer("t1", "offer", FIRST_TASKS[0], start);
    expect(start).toHaveBeenCalledOnce();
  });

  it("takes the place of the first meeting's model turn, so only one thing is asked", async () => {
    const { firstTasks, messages } = home();
    const start = vi.fn(async () => {});
    const deps: FirstHelloDeps = {
      bot: () => ({ id: "dog", name: "Biscuit", threadId: "t1", modelSelection: { instanceId: "claude" } }),
      messages: () => messages,
      patchMessage: (_thread, id, patch) => { Object.assign(messages.find((message) => message.id === id)!, patch); },
      personName: () => "Jacob",
      offerFirstTasks: (botId) => firstTasks.offer(botId),
      canRun: async () => true,
      start,
    };
    expect(await sayFirstHello(deps, "dog")).toEqual({ greeted: true, asked: true });
    expect(messages.map((message) => message.card ? "offer" : message.text)).toEqual(["Hi Jacob, I'm Biscuit.", "offer"]);
    expect(await sayFirstHello(deps, "dog")).toEqual({ greeted: true, asked: false });
    expect(start).not.toHaveBeenCalled();
  });
});
