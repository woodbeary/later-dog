import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { Store, type Message } from "../store.ts";
import { noteNews } from "./read-state.ts";
import { SAID_MAX, saidOf } from "./said.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "default" });
const message = (over: Partial<Message>): Message => ({ id: "m1", at: 7, role: "bot", kind: "text", text: "The report is ready", ...over });

describe("the words a chat's row shows", () => {
  it("takes a dog's words, a person's words, a file name and a card title", () => {
    expect(saidOf(message({}))).toEqual({ at: 7, role: "bot", text: "The report is ready" });
    expect(saidOf(message({ role: "user", text: "  Draft the invite  " }))).toEqual({ at: 7, role: "user", text: "Draft the invite" });
    expect(saidOf(message({ text: "", attachments: [{ kind: "file", path: "/tmp/notes.pdf", mime: "application/pdf", name: "notes.pdf" }] }))?.text).toBe("Sent notes.pdf");
    expect(saidOf(message({ kind: "options", text: undefined, card: { title: "Which day?" } as Message["card"] }))?.text).toBe("Which day?");
  });

  it("takes a turn that failed", () => {
    const failed = message({ kind: "activity", text: undefined, tool: { name: "error: Not signed in to the engine", ok: false } });
    expect(saidOf(failed)).toEqual({ at: 7, role: "bot", text: "Not signed in to the engine" });
  });

  it("cuts long words without splitting a character", () => {
    const text = saidOf(message({ text: "🐕".repeat(SAID_MAX * 3) }))!.text;
    expect(Array.from(text)).toHaveLength(SAID_MAX);
    expect(text).toBe("🐕".repeat(SAID_MAX));
  });

  it.each([
    ["a tool row", message({ kind: "activity", text: undefined, tool: { name: "Bash", ok: true } })],
    ["a tool step that failed", message({ kind: "activity", text: undefined, tool: { name: "Bash", ok: false } })],
    ["an answered card", message({ kind: "options", text: undefined, card: { title: "Approval needed", answered: "allow" } as Message["card"] })],
    ["a dismissed card", message({ kind: "options", text: undefined, card: { title: "Which day?", dismissed: true } as Message["card"] })],
    ["an expired card", message({ kind: "options", text: undefined, card: { title: "Approval needed", expired: true } as Message["card"] })],
    ["a connected app's card", message({ kind: "connector", text: "Connect your calendar", connector: { status: "connected" } as Message["connector"] })],
    ["a provided key's card", message({ kind: "secret", text: "A key is needed", secret: { provided: true } as Message["secret"] })],
    ["a tidied history", message({ kind: "compaction", text: "Summary" })],
    ["a request to another dog", message({ roomRequest: { id: "r1", phase: "request" } as Message["roomRequest"] })],
    ["an answer to another dog kept folded", message({ answeringDogs: ["dog-2"] as Message["answeringDogs"] })],
    ["a routine's own prompt", message({ role: "user", fromRoutine: true })],
    ["a wake-up sent by a machine", message({ role: "user", sendId: `laterdog_${"0".repeat(32)}_1` })],
  ])("passes over %s", (_label, sent) => {
    expect(saidOf(sent)).toBeUndefined();
  });
});

describe("a chat's last words in the store", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  const setUp = () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const side = store.createTask(bot.id, "Side chat", false)!;
    const task = () => store.taskByThread(bot.id, side.threadId)!;
    return { store, bot, side: side.threadId, task };
  };

  it("follows what is said in a side chat and survives a restart", () => {
    const { store, bot, side, task } = setUp();
    store.appendMessage(side, { role: "user", kind: "text", text: "Draft the invite" });
    store.appendMessage(side, { role: "bot", kind: "text", text: "Here is a draft" });
    store.appendMessage(side, { role: "bot", kind: "activity", tool: { name: "Bash", ok: true } });
    expect(task().said).toMatchObject({ role: "bot", text: "Here is a draft" });
    store.flushBots();
    expect(new Store(selection).taskByThread(bot.id, side)?.said).toMatchObject({ text: "Here is a draft" });
  });

  it("follows an edit of the same message and leaves newer words alone", () => {
    const { store, side, task } = setUp();
    const first = store.appendMessage(side, { role: "bot", kind: "text", text: "Working on it", at: 10 });
    store.patchMessage(side, first.id, { text: "Done" });
    expect(task().said?.text).toBe("Done");
    store.appendMessage(side, { role: "bot", kind: "text", text: "Anything else?", at: 20 });
    store.patchMessage(side, first.id, { text: "Done, twice over" });
    expect(task().said?.text).toBe("Anything else?");
  });

  it("goes back to the earlier words once a card is answered", () => {
    const { store, side, task } = setUp();
    store.appendMessage(side, { role: "user", kind: "text", text: "Deploy it", at: 10 });
    const card = store.appendMessage(side, { role: "bot", kind: "options", at: 20, card: { title: "Approval needed" } as Message["card"] });
    expect(task().said?.text).toBe("Approval needed");
    store.patchMessage(side, card.id, { card: { ...card.card!, answered: "allow" } });
    expect(task().said).toEqual({ at: 10, role: "user", text: "Deploy it" });
    store.appendMessage(side, { role: "bot", kind: "activity", at: 30, tool: { name: "Bash", ok: true } });
    expect(task().said?.text).toBe("Deploy it");
  });

  it("drops a failure's words once its row is rewritten as something else", () => {
    const { store, side, task } = setUp();
    store.appendMessage(side, { role: "user", kind: "text", text: "Deploy it", at: 10 });
    const failed = store.appendMessage(side, { role: "bot", kind: "activity", at: 20, tool: { name: "error: Usage limit reached", ok: false } });
    expect(task().said?.text).toBe("Usage limit reached");
    store.patchMessage(side, failed.id, { tool: { name: "recovery: Continuing on another account", ok: true } });
    expect(task().said?.text).toBe("Deploy it");
  });

  it("forgets the words when the chat is rewound or switched to another branch", () => {
    const { store, side, task } = setUp();
    const first = store.appendMessage(side, { role: "user", kind: "text", text: "Plan the week" });
    const reply = store.appendMessage(side, { role: "bot", kind: "text", text: "Planned" });
    store.rewindTo(side, first.id);
    expect(task().said).toBeUndefined();
    store.appendMessage(side, { role: "bot", kind: "text", text: "Planned again" });
    expect(task().said?.text).toBe("Planned again");
    store.setActiveLeaf(side, reply.id);
    expect(task().said).toBeUndefined();
  });

  it("marks a side chat unread for a question card and reads it for a new dog's greeting", () => {
    const { store, side, task } = setUp();
    store.onChange((change) => { if (change.type === "message") noteNews(store, change.threadId, change.message); });
    store.appendMessage(side, { role: "bot", kind: "options", card: { title: "Which day?" } as Message["card"] });
    expect(task()).toMatchObject({ unread: true, said: { text: "Which day?" } });
    const newcomer = store.createBot({});
    expect(newcomer.unread).toBeFalsy();
    expect(store.taskByThread(newcomer.id, newcomer.threadId)?.unread).toBeFalsy();
  });
});
