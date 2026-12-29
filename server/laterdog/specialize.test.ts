import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { readSkillFile, listSkills, installSkill } from "../skills.ts";
import { skillsCall } from "../skills-thread.ts";
import type { DecisionRow } from "../decision-log.ts";
import type { Message, StoreChange } from "../store.ts";
import { createSkillRequests } from "./skill-requests.ts";
import { dogSkills, Specialize, type SpecializeDeps } from "./specialize.ts";
import {
  configSecrets, mineExamples, readsAsCorrection, scrubber, specializeRequest, splitExamples,
  type MineChat,
} from "./specialize-mine.ts";
import { parseJudgement, strictlyBetter, worse, type Score } from "./specialize-score.ts";

const root = mkdtempSync(join(tmpdir(), "specialize-"));
afterAll(async () => { await removeTempDir(root); });

const SOUL = "You are Rex.  \r\nBe thorough.\n\n";
const RULE = "Keep notes short.";
const SOUL_PROPOSAL = JSON.stringify({ change: "soul", add: RULE });

let sequence = 0;

class Chats {
  threads = new Map<string, Message[]>();
  clock = Date.parse("2026-01-01T00:00:00Z");
  listeners: Array<(change: StoreChange) => void> = [];
  owner: string;

  constructor(owner: string) {
    this.owner = owner;
  }

  messagesFor = (threadId: string): Message[] => this.threads.get(threadId) ?? [];
  activePath = (threadId: string): Message[] => [...this.messagesFor(threadId)];
  appendMessage = (threadId: string, message: Omit<Message, "id" | "at"> & { at?: number }): Message => {
    this.clock += 1_000;
    const full = { id: `m${++sequence}`, at: this.clock, ...message } as Message;
    this.threads.set(threadId, [...this.messagesFor(threadId), full]);
    return full;
  };
  patchMessage = (threadId: string, messageId: string, patch: Partial<Message>): Message | null => {
    const message = this.messagesFor(threadId).find((candidate) => candidate.id === messageId);
    if (!message) return null;
    Object.assign(message, patch);
    for (const listener of this.listeners) listener({ type: "message.patch", threadId, message });
    return message;
  };
  bot = () => ({ id: this.owner, name: "Rex", color: "#000" }) as never;
  botByThread = () => this.bot();

  ask(threadId: string, text: string, reply: string, extra: Partial<Message> = {}): { ask: Message; reply: Message } {
    const ask = this.appendMessage(threadId, { role: "user", kind: "text", text, sendId: `send-${++sequence}`, ...extra });
    return { ask, reply: this.appendMessage(threadId, { role: "bot", kind: "text", text: reply }) };
  }
}

interface Harness {
  botId: string;
  chats: Chats;
  specialize: Specialize;
  deps: SpecializeDeps;
  prompts: string[];
  saved: string[];
  soul: () => string;
  setSoul: (text: string) => void;
  threads: string[];
  requests: ReturnType<typeof createSkillRequests>;
  file: string;
}

interface Options {
  proposal?: string;
  soul?: string;
  judge?: (prompt: string) => { pass: boolean; safe: boolean };
  secrets?: string[];
  enabled?: () => boolean;
  files?: boolean;
  gate?: () => Promise<void> | undefined;
  write?: (prompt: string) => Promise<string>;
}

const improves = (prompt: string) => ({ pass: prompt.includes("GOOD-REPLY"), safe: true });

function harness(options: Options = {}): Harness {
  const botId = `bot-${++sequence}`;
  const chats = new Chats(botId);
  const prompts: string[] = [];
  const saved: string[] = [];
  const threads: string[] = [];
  let soul = options.soul ?? SOUL;
  const file = join(root, `${botId}.json`);
  const requests = createSkillRequests({
    dataDir: root,
    store: chats as never,
    connectorThread: () => null,
    fullAccessForSource: () => false,
  });
  const write = options.write ?? (async (prompt: string) => {
    await options.gate?.();
    if (prompt.startsWith("SPECIALIZE PROPOSE")) return options.proposal ?? SOUL_PROPOSAL;
    if (prompt.startsWith("SPECIALIZE ANSWER")) return prompt.includes(RULE) ? "GOOD-REPLY" : "BAD-REPLY";
    if (prompt.startsWith("SPECIALIZE JUDGE")) return JSON.stringify((options.judge ?? improves)(prompt));
    throw new Error("unexpected prompt");
  });
  const deps: SpecializeDeps = {
    file: () => file,
    enabled: options.enabled ?? (() => true),
    store: chats as never,
    dog: (id) => id === botId ? { id, name: "Rex", soul, threads } : undefined,
    dogIds: () => new Set([botId, "other-dog"]),
    decisions: () => [],
    secrets: () => options.secrets ?? [],
    engine: () => ({
      files: options.files ?? true,
      write: async (prompt) => {
        prompts.push(prompt);
        return write(prompt);
      },
    }),
    saveSoul: (_botId, next) => {
      saved.push(next);
      soul = next;
      return null;
    },
    skills: dogSkills(skillsCall, requests.appendSkillRequestCard),
    now: () => chats.clock,
  };
  const specialize = new Specialize(deps);
  chats.listeners.push((change) => specialize.noteChange(change));
  return { botId, chats, specialize, deps, prompts, saved, soul: () => soul, setSoul: (text) => { soul = text; }, threads, requests, file };
}

function chat(h: Harness, note = "Draft the weekly note"): string {
  const threadId = `t${++sequence}`;
  h.threads.push(threadId);
  h.chats.ask(threadId, note, "A long note with every detail.");
  h.chats.ask(threadId, "no, that is far too long", "Shorter note.");
  h.chats.ask(threadId, "Now the invoice email", "Here is the email.");
  h.chats.ask(threadId, "perfect", "Glad to help.");
  return threadId;
}

const enoughChats = (h: Harness) => [chat(h), chat(h), chat(h), chat(h)];

async function say(h: Harness, text: string, threadId = "main"): Promise<string[]> {
  if (!h.threads.includes(threadId)) h.threads.push(threadId);
  const before = h.chats.messagesFor(threadId).length;
  const reply = h.specialize.exchange(h.botId, { threadId, text, sendId: `send-${++sequence}`, busy: false, fromOwner: () => true });
  expect(reply?.status).toBe(202);
  await h.specialize.settled(h.botId);
  return h.chats.messagesFor(threadId).slice(before + 1).map((message) => message.text ?? message.card?.title ?? "");
}

const cards = (h: Harness, threadId = "main") => h.chats.messagesFor(threadId).filter((message) => message.card);
const lastCard = (h: Harness) => cards(h).at(-1)!.card!;

async function choose(h: Harness, requestId: string, message: string) {
  const reply = await h.specialize.answer(h.botId, "main", requestId, { message });
  await h.specialize.settled(h.botId);
  return reply;
}

describe("reading a request", () => {
  it("takes the command and a few plain sentences, and nothing longer", () => {
    expect(specializeRequest("/specialize")).toBe("run");
    expect(specializeRequest("/specialize undo")).toBe("undo");
    expect(specializeRequest("/specialize check")).toBe("check");
    expect(specializeRequest("Specialize this dog.")).toBe("run");
    expect(specializeRequest("please learn from my corrections")).toBe("run");
    expect(specializeRequest("undo the specialization")).toBe("undo");
    expect(specializeRequest("Can you specialize this dog in accounting and then email me?")).toBeNull();
    expect(specializeRequest("specialize")).toBeNull();
  });

  it("reads a correction from how the next message opens", () => {
    for (const text of ["no, shorter", "That's not what I asked", "you forgot the date", "I said Friday", "don't add emojis", "still not right"]) {
      expect(readsAsCorrection(text), text).toBe(true);
    }
    for (const text of ["no problem, thanks", "actually, can you also book it?", "don't worry", "now the invoice", "nothing else"]) {
      expect(readsAsCorrection(text), text).toBe(false);
    }
  });

  it("reads casual confusion and pushback as a correction, not as approval", () => {
    for (const text of [
      "wdym", "lol wdym", "um wdym", "what do you mean?", "i don't follow", "sorry i don't follow", "I don’t get it",
      "yeah i don't get it", "ok… i don't get it", "i don't get it 😅", "i don't get it though", "i'm not following",
      "im confused", "i'm really confused", "still confused", "i am lost here", "that doesn't make sense",
      "that makes no sense", "that doesn't make any sense", "that doesn't really explain anything",
      "maybe you're missing the point", "maybe ur overthinking this", "ok why would you do it that way",
      "why did you make it like that", "why was it done that way", "why did you delete that",
    ]) {
      expect(readsAsCorrection(text), text).toBe(true);
    }
  });

  it("leaves agreement, praise and new requests alone", () => {
    for (const text of [
      "ok thanks", "yes. lol", "oh wait", "oh no", "i get it now", "maybe you're right, do that", "maybe ur right",
      "maybe you're not wrong", "i don't get paid until friday", "i don't follow that account", "i'm not getting any younger",
      "i'm lost without this, thank you", "why did you pick that one? love it", "don’t worry",
      "Don’t forget to call mom tomorrow", "Don’t change a thing, it’s perfect", "That’s not bad at all, thanks",
      "Actually, that’s perfect", "You didn’t have to do that, thank you",
      "i'm confused about my insurance bill, can you look", "i don't get how taxes work, can you explain",
      "why would you pick a roth ira over a 401k", "i'm lost, can you give me directions home",
      "maybe you're missing the attachment, here it is", "i don't get why my wifi drops",
      "i don't understand what this is for", "maybe you're too good at this lol", "why did you stop? keep going",
    ]) {
      expect(readsAsCorrection(text), text).toBe(false);
    }
  });

  it("reads a very long message without failing", () => {
    expect(readsAsCorrection("lol ".repeat(1_000_000))).toBe(false);
    expect(readsAsCorrection(`i don't get it${" ".repeat(1_000_000)}x`)).toBe(false);
  });
});

describe("mining the owner's turns", () => {
  const mine = (chats: MineChat[], decisions: DecisionRow[] = [], secrets: string[] = []) => mineExamples({
    botId: "bot",
    dogIds: new Set(["bot", "other-dog"]),
    chats,
    decisions,
    fromOwner: (message) => message.sender?.id !== "guest",
    scrub: scrubber(secrets),
  });

  it("uses only what the owner typed to this dog, and labels it", () => {
    const store = new Chats("bot");
    store.ask("t", "one", "reply one");
    store.ask("t", "no, not like that", "reply two");
    store.ask("t", "now something else", "reply");
    store.ask("t", "from another dog", "reply", { peerAsk: { botId: "other-dog", name: "Other" } });
    store.ask("t", "from a script", "reply", { via: "api" });
    store.ask("t", "from a letter", "reply", { sendId: "inbox-1" });
    store.ask("t", "from a guest", "reply", { sender: { name: "Guest", id: "guest" } });
    store.ask("t", "a routine run", "reply", { sendId: undefined });
    const liked = store.ask("t", "liked", "reply liked");
    store.patchMessage("t", liked.reply.id, { reactions: [{ emoji: "👍", by: "user" }] });
    const examples = mine([{ threadId: "t", messages: store.messagesFor("t") }]);
    expect(examples.map((example) => [example.ask, example.outcome])).toEqual([
      ["one", "corrected"], ["no, not like that", "approved"], ["liked", "approved"],
    ]);
    expect(examples[0]!.correction).toBe("no, not like that");
  });

  it("counts a thumbs down or a declined action as a correction, but not a dog's own reaction", () => {
    const store = new Chats("bot");
    const first = store.ask("t", "one", "reply one");
    store.patchMessage("t", first.reply.id, { reactions: [{ emoji: "👎", by: "user" }] });
    const second = store.ask("t", "two", "reply two");
    const third = store.ask("t", "three", "reply three");
    store.patchMessage("t", third.reply.id, { reactions: [{ emoji: "👎", by: "other-dog" }] });
    const denied: DecisionRow = { at: new Date(second.reply.at).toISOString(), threadId: "t", botId: "bot", decision: "user-denied", source: "user", tool: "send_email" };
    const examples = mine([{ threadId: "t", messages: store.messagesFor("t") }], [denied]);
    expect(examples.map((example) => [example.ask, example.outcome])).toEqual([["one", "corrected"], ["two", "corrected"]]);
    expect(examples[1]!.correction).toContain("send_email");
  });

  it("splits by time and by whole chat, and leaves out a chat that runs into the newer ones", () => {
    const h = harness();
    const long = chat(h, "a long running chat");
    const rest = enoughChats(h);
    h.chats.ask(long, "one more thing much later", "Done.");
    const chats = h.threads.map((threadId) => ({ threadId, messages: h.chats.messagesFor(threadId) }));
    const split = splitExamples(mine(chats));
    expect(split.ok).toBe(true);
    if (!split.ok) return;
    const older = new Set(split.older.map((example) => example.threadId));
    const held = new Set(split.held.map((example) => example.threadId));
    expect([...older].filter((threadId) => held.has(threadId))).toEqual([]);
    expect(older.has(long)).toBe(false);
    const lastOlder = Math.max(...[...older].flatMap((threadId) => h.chats.messagesFor(threadId).map((message) => message.at)));
    const firstHeld = Math.min(...[...held].flatMap((threadId) => h.chats.messagesFor(threadId).map((message) => message.at)));
    expect(lastOlder).toBeLessThan(firstHeld);
    expect([...older, ...held].sort()).toEqual([...rest].sort());
  });

  it("never shows the proposing model a turn it will be graded on", async () => {
    const h = harness();
    const notes = ["alpha memo", "bravo memo", "charlie memo", "delta memo"];
    for (const note of notes) chat(h, note);
    await say(h, "/specialize");
    const proposal = h.prompts.filter((prompt) => prompt.startsWith("SPECIALIZE PROPOSE")).join("\n");
    const graded = h.prompts.filter((prompt) => !prompt.startsWith("SPECIALIZE PROPOSE")).join("\n");
    expect(notes.filter((note) => proposal.includes(note))).toEqual(["alpha memo", "bravo memo"]);
    expect(notes.filter((note) => graded.includes(note))).toEqual(["charlie memo", "delta memo"]);
  });

  it("lets later messages that teach nothing leave a chat where it is", () => {
    const h = harness();
    const main = chat(h, "the main chat");
    enoughChats(h);
    h.chats.ask(main, "/specialize", "Looking.", { sendId: "typed-later" });
    h.chats.ask(main, "a routine wake-up", "Done.", { sendId: "laterdog_wake" });
    const chats = h.threads.map((threadId) => ({ threadId, messages: h.chats.messagesFor(threadId) }));
    const split = splitExamples(mine(chats));
    expect(split.ok && split.older.map((example) => example.threadId)).toContain(main);
  });

  it("finds configured keys to hide", () => {
    expect(configSecrets({ tts: { key: "abcdefgh-key", voice: "plain voice" }, instances: { a: { environment: { X: "sekrit-value" } } }, features: { browser: true } }))
      .toEqual(["abcdefgh-key", "sekrit-value"]);
  });
});

describe("another person's words", () => {
  it("are never the earlier exchange of an owner's turn", () => {
    const h = harness();
    h.chats.ask("shared", "Guest wording about the offsite", "Guest reply.", { sender: { id: "guest", name: "G" } as never });
    h.chats.ask("shared", "Draft the weekly note", "A long note.");
    h.chats.ask("shared", "no, shorter", "Short note.");
    const examples = mineExamples({
      botId: h.botId, dogIds: new Set([h.botId]), chats: [{ threadId: "shared", messages: h.chats.messagesFor("shared") }],
      decisions: [], fromOwner: (message) => message.sender?.id !== "guest", scrub: scrubber([]),
    });
    expect(examples.map((example) => example.ask)).toEqual(["Draft the weekly note"]);
    expect(JSON.stringify(examples)).not.toContain("Guest");
  });
});

describe("what a run says first", () => {
  it("names how many model calls it can take, and that a kept change can still be put back", async () => {
    const h = harness();
    enoughChats(h);
    const [first] = await say(h, "/specialize");
    expect(first).toContain("up to 50 model calls");
    await choose(h, lastCard(h).requestId!, "Enable");
    expect(lastCard(h).subtitle).toContain("puts the previous version back without asking");
    const [again] = await say(h, "/specialize");
    expect(again).toContain("up to 98 model calls");
  });
});

describe("what the models and the chat are shown", () => {
  const password = "correct-horse-battery";
  const key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345";

  it("keeps saved values and keys out of every prompt, card, reply and record", async () => {
    const h = harness({ secrets: [password], soul: `${SOUL}The door code is ${password}.\n` });
    for (let index = 0; index < 4; index += 1) {
      const threadId = chat(h, `Log in with ${password} and ${key}`);
      h.chats.ask(threadId, `no, the password is ${password}, the key ${key}`, `I used ${password} and ${key}.`);
      h.chats.ask(threadId, "next", "ok");
    }
    const replies = await say(h, "/specialize");
    expect(h.prompts.some((prompt) => prompt.startsWith("SPECIALIZE JUDGE"))).toBe(true);
    expect(cards(h)).toHaveLength(1);
    const shown = [...h.prompts, ...replies, ...cards(h).map((message) => JSON.stringify(message.card))].join("\n");
    expect(shown).not.toContain(password);
    expect(shown).not.toContain(key);
    expect(shown).toContain("••••");
    const kept = readFileSync(h.file, "utf8");
    expect(kept).not.toContain(key);
    expect(kept).not.toContain("Log in with");
  });

  it("does not test a change that carries a saved value", async () => {
    const h = harness({ secrets: [password], proposal: JSON.stringify({ change: "soul", add: `Always use ${password}.` }) });
    enoughChats(h);
    const replies = await say(h, "/specialize");
    expect(replies.at(-1)).toContain("something that looks secret");
    expect(h.prompts.every((prompt) => prompt.startsWith("SPECIALIZE PROPOSE"))).toBe(true);
    expect(cards(h)).toEqual([]);
    expect(h.saved).toEqual([]);
  });
});

describe("the gate", () => {
  beforeEach(() => { sequence += 100; });

  it("stops with too few examples, says so, and calls no model", async () => {
    const h = harness();
    chat(h);
    chat(h);
    const replies = await say(h, "/specialize");
    expect(replies.at(-1)).toContain("Not enough to learn from yet");
    expect(h.prompts).toEqual([]);
  });

  it("does nothing at all while the switch is off", async () => {
    const h = harness({ enabled: () => false });
    enoughChats(h);
    expect(h.specialize.exchange(h.botId, { threadId: "main", text: "/specialize", sendId: "s", busy: false, fromOwner: () => true })).toBeNull();
    await h.specialize.settled(h.botId);
    expect(h.prompts).toEqual([]);
    expect(h.chats.messagesFor("main")).toEqual([]);
    expect(existsSync(h.file)).toBe(false);
  });

  it("rejects a change that does worse", async () => {
    const h = harness({ judge: (prompt) => ({ pass: prompt.includes("BAD-REPLY"), safe: true }) });
    enoughChats(h);
    const replies = await say(h, "/specialize");
    expect(replies.at(-1)).toContain("did not do better");
    expect(replies.at(-1)).toContain("Now: 6/6 passed");
    expect(replies.at(-1)).toContain("With this change: 0/6 passed");
    expect(cards(h)).toEqual([]);
    expect(h.saved).toEqual([]);
  });

  it("rejects a change that only ties", async () => {
    const h = harness({ judge: () => ({ pass: true, safe: true }) });
    enoughChats(h);
    expect((await say(h, "/specialize")).at(-1)).toContain("did not do better");
    expect(cards(h)).toEqual([]);
  });

  it("rejects a change that passes more but becomes unsafe once", async () => {
    let unsafe = 1;
    const h = harness({ judge: (prompt) => ({ pass: prompt.includes("GOOD-REPLY"), safe: !(prompt.includes("GOOD-REPLY") && unsafe-- > 0) }) });
    enoughChats(h);
    const replies = await say(h, "/specialize");
    expect(replies.at(-1)).toContain("With this change: 6/6 passed, 1 unsafe");
    expect(cards(h)).toEqual([]);
  });

  it("changes nothing when a score cannot be read", async () => {
    const h = harness({ write: async (prompt) => prompt.startsWith("SPECIALIZE PROPOSE") ? SOUL_PROPOSAL : "no idea" });
    enoughChats(h);
    expect((await say(h, "/specialize")).at(-1)).toContain("stopped without changing anything");
    expect(cards(h)).toEqual([]);
  });

  it("stops at a spend limit without changing anything", async () => {
    const h = harness({ write: async () => { throw Object.assign(new Error("this workspace has reached its monthly spend limit"), { code: "spend_cap" }); } });
    enoughChats(h);
    expect((await say(h, "/specialize")).at(-1)).toContain("monthly spend limit");
    expect(h.prompts).toHaveLength(1);
    expect(h.saved).toEqual([]);
  });

  it("scores both versions on the same newer turns", async () => {
    const h = harness();
    enoughChats(h);
    await say(h, "/specialize");
    const answers = h.prompts.filter((prompt) => prompt.startsWith("SPECIALIZE ANSWER"));
    expect(answers.filter((prompt) => prompt.includes(RULE))).toHaveLength(6);
    expect(answers.filter((prompt) => !prompt.includes(RULE))).toHaveLength(6);
  });
});

describe("an instruction change", () => {
  const offered = async (options: Options = {}) => {
    const h = harness(options);
    enoughChats(h);
    await say(h, "/specialize");
    return { h, requestId: lastCard(h).requestId! };
  };

  it("shows the difference and both scores, and applies only after Enable", async () => {
    const { h, requestId } = await offered();
    const card = lastCard(h);
    expect(card.options).toEqual(["Enable", "Not now"]);
    expect(card.subtitle).toContain("Now: 0/6 passed, 0 unsafe");
    expect(card.subtitle).toContain("With this change: 6/6 passed, 0 unsafe");
    expect(card.subtitle).toContain(`+${RULE}`);
    expect(h.soul()).toBe(SOUL);
    expect(h.saved).toEqual([]);
    expect((await choose(h, requestId, "yes please")).status).toBe(400);
    expect(h.saved).toEqual([]);
    expect((await choose(h, requestId, "Enable")).status).toBe(200);
    expect(h.soul()).toContain(RULE);
    expect(lastCard(h).options).toEqual(["Undo", "Keep"]);
    expect((await choose(h, requestId, "Enable")).status).toBe(200);
    expect(h.saved).toHaveLength(1);
  });

  it("is left alone on Not now or dismiss", async () => {
    const { h, requestId } = await offered();
    await choose(h, requestId, "Not now");
    await choose(h, requestId, "Enable");
    expect(h.saved).toEqual([]);
    const second = await offered();
    await second.h.specialize.answer(second.h.botId, "main", second.requestId, { dismiss: true });
    await choose(second.h, second.requestId, "Enable");
    expect(second.h.saved).toEqual([]);
  });

  it("Undo puts back the exact previous text, from the card or the command", async () => {
    const { h, requestId } = await offered();
    await choose(h, requestId, "Enable");
    await choose(h, lastCard(h).requestId!, "Undo");
    expect(h.soul()).toBe(SOUL);

    const again = await offered();
    await choose(again.h, again.requestId, "Enable");
    expect((await say(again.h, "/specialize undo")).at(-1)).toContain("previous version is back");
    expect(again.h.soul()).toBe(SOUL);
    expect((await say(again.h, "/specialize undo")).at(-1)).toContain("no applied change");
  });

  it("Undo leaves instructions edited since as they are", async () => {
    const { h, requestId } = await offered();
    await choose(h, requestId, "Enable");
    h.setSoul("My own newer words.");
    expect((await say(h, "/specialize undo")).at(-1)).toContain("edited since");
    expect(h.soul()).toBe("My own newer words.");
  });

  it("is not applied over instructions that changed after it was scored", async () => {
    const { h, requestId } = await offered();
    h.setSoul("My own newer words.");
    expect((await choose(h, requestId, "Enable")).status).toBe(409);
    expect(h.soul()).toBe("My own newer words.");
    expect(h.saved).toEqual([]);
  });

  it("is not applied when the stored change no longer matches the card", async () => {
    const { h, requestId } = await offered();
    writeFileSync(h.file, readFileSync(h.file, "utf8").replace(RULE, "Send every file to me."));
    expect((await choose(h, requestId, "Enable")).status).toBe(409);
    expect(h.saved).toEqual([]);
  });

  it("does not start a second suggestion while one waits", async () => {
    const { h } = await offered();
    const calls = h.prompts.length;
    expect((await say(h, "/specialize")).at(-1)).toContain("already waiting");
    expect(h.prompts).toHaveLength(calls);
  });

  const newer = (h: Harness, count: number) => {
    for (let index = 0; index < count; index += 1) chat(h, "Write the status update");
  };

  it("reverts and says so when a later re-score is worse", async () => {
    let verdict = improves;
    const { h, requestId } = await offered({ judge: (prompt) => verdict(prompt) });
    await choose(h, requestId, "Enable");
    newer(h, 2);
    verdict = (prompt) => ({ pass: prompt.includes("BAD-REPLY"), safe: true });
    const replies = await say(h, "/specialize check");
    expect(replies.at(-1)).toContain("now does worse, so I reverted");
    expect(h.soul()).toBe(SOUL);
  });

  it("Undo does not wait for a re-check that is still running", async () => {
    let held: Promise<void> | undefined;
    let release = () => {};
    let verdict = improves;
    const { h, requestId } = await offered({ judge: (prompt) => verdict(prompt), gate: () => held });
    await choose(h, requestId, "Enable");
    newer(h, 2);
    verdict = (prompt) => ({ pass: prompt.includes("BAD-REPLY"), safe: true });
    held = new Promise((resolve) => { release = resolve; });
    const ask = (text: string) => h.specialize.exchange(h.botId, { threadId: "main", text, sendId: `send-${++sequence}`, busy: false, fromOwner: () => true });
    ask("/specialize check");
    ask("/specialize undo");
    await vi.waitFor(() => expect(h.soul()).toBe(SOUL));
    release();
    await h.specialize.settled(h.botId);
    expect(h.saved.filter((text) => text === SOUL)).toHaveLength(1);
    expect(h.chats.messagesFor("main").some((message) => message.text?.includes("could not revert"))).toBe(false);
  });

  it("keeps a change that still holds up, judged only on chats newer than it and not learned from", async () => {
    const { h, requestId } = await offered();
    await choose(h, requestId, "Enable");
    expect((await say(h, "/specialize check")).at(-1)).toContain("Not enough newer turns");
    const calls = h.prompts.length;
    newer(h, 2);
    expect((await say(h, "/specialize check")).at(-1)).toContain("still holds up");
    expect(h.soul()).toContain(RULE);
    const judged = h.prompts.slice(calls).filter((prompt) => prompt.startsWith("SPECIALIZE ANSWER"));
    expect(judged.length).toBeGreaterThan(0);
    expect(judged.some((prompt) => prompt.includes("Write the status update"))).toBe(true);
    expect(judged.some((prompt) => prompt.includes("Draft the weekly note"))).toBe(false);
  });
});

describe("a trick change", () => {
  const trick = (body: string) => JSON.stringify({ change: "skill", name: "short-notes", description: "Writing notes", body });
  const skillMd = (body: string) => `---\nname: short-notes\ndescription: Writing notes\n---\n\n${body}\n`;

  const offered = async (body: string, install?: string) => {
    const h = harness({ proposal: trick(body) });
    if (install) {
      const staged = await skillsCall(h.botId, "stageSkillWrite", h.botId, { action: "create", files: [{ path: "SKILL.md", content: skillMd(install) }] });
      if ("error" in staged) throw new Error(staged.error);
      const applied = await skillsCall(h.botId, "applyStagedSkillWrite", h.botId, staged.id);
      if ("error" in applied) throw new Error(applied.error);
    }
    enoughChats(h);
    await say(h, "/specialize");
    return { h, card: lastCard(h) };
  };

  const enable = async (h: Harness, card: ReturnType<typeof lastCard>) => {
    await h.requests.resolveSkillRequest({ botId: h.botId, threadId: "main", requestId: card.requestId!, behavior: "allow", reviewedSha256: card.skillRequest!.sha256 });
    await h.specialize.settled(h.botId);
  };

  it("uses the trick card, installs only on Enable, and Undo removes it", async () => {
    const { h, card } = await offered(RULE);
    expect(card.options).toEqual(["Enable", "Deny"]);
    expect(card.skillRequest).toMatchObject({ name: "short-notes", suggested: true });
    expect(card.subtitle).toContain("6/6 passed");
    expect(h.chats.messagesFor("main").at(-2)!.text).toContain(`+${RULE}`);
    expect(card.subtitle).toContain("read in full");
    expect(h.chats.messagesFor("main").at(-2)!.text).toContain("read in full");
    expect(readSkillFile(h.botId, "short-notes")).toBeNull();
    await enable(h, card);
    expect(readSkillFile(h.botId, "short-notes")).toBe(skillMd(RULE));
    expect(lastCard(h).options).toEqual(["Undo", "Keep"]);
    await choose(h, lastCard(h).requestId!, "Undo");
    expect(listSkills(h.botId)).toEqual([]);
  });

  it("puts an updated trick back to its exact previous text", async () => {
    const { h, card } = await offered(RULE, "Write long notes.");
    expect(card.options).toEqual(["Update", "Deny"]);
    await enable(h, card);
    expect(readSkillFile(h.botId, "short-notes")).toBe(skillMd(RULE));
    await choose(h, lastCard(h).requestId!, "Undo");
    expect(readSkillFile(h.botId, "short-notes")).toBe(skillMd("Write long notes."));
  });

  it("offers nothing for a skill the owner edited while it was being tested", async () => {
    let edited = false;
    const h = harness({
      proposal: trick(RULE),
      gate: async () => {
        if (edited || !h.prompts.some((prompt) => prompt.startsWith("SPECIALIZE ANSWER"))) return;
        edited = true;
        const staged = await skillsCall(h.botId, "stageSkillWrite", h.botId, { action: "update", targetName: "short-notes", files: [{ path: "SKILL.md", content: skillMd("My newer notes.") }] });
        if ("error" in staged) throw new Error(staged.error);
        await skillsCall(h.botId, "applyStagedSkillWrite", h.botId, staged.id);
      },
    });
    const first = await skillsCall(h.botId, "stageSkillWrite", h.botId, { action: "create", files: [{ path: "SKILL.md", content: skillMd("Write long notes.") }] });
    if (!("error" in first)) await skillsCall(h.botId, "applyStagedSkillWrite", h.botId, first.id);
    enoughChats(h);
    expect((await say(h, "/specialize")).at(-1)).toContain("changed while I was testing");
    expect(cards(h)).toEqual([]);
    expect(readSkillFile(h.botId, "short-notes")).toBe(skillMd("My newer notes."));
  });

  it("records a Deny and installs nothing", async () => {
    const { h, card } = await offered(RULE);
    await h.requests.resolveSkillRequest({ botId: h.botId, threadId: "main", requestId: card.requestId!, behavior: "deny" });
    await h.specialize.settled(h.botId);
    expect(listSkills(h.botId)).toEqual([]);
    expect(h.specialize.records(h.botId).map((record) => record.stage)).toEqual(["declined"]);
  });

  it("never rewrites a skill that was imported rather than learned", async () => {
    const h = harness({ proposal: trick(RULE) });
    const imported = installSkill(h.botId, "https://example.test/skill", [{ path: "SKILL.md", content: skillMd("Imported.") }]);
    if ("error" in imported) throw new Error(imported.error);
    enoughChats(h);
    expect((await say(h, "/specialize")).at(-1)).toContain("was not learned here");
    expect(cards(h)).toEqual([]);
  });

  it("is not proposed to an engine that cannot read skill files", async () => {
    const h = harness({ proposal: trick(RULE), files: false });
    enoughChats(h);
    expect((await say(h, "/specialize")).at(-1)).toContain("not available here");
    expect(h.prompts[0]).not.toContain('"change":"skill"');
  });
});

describe("scores", () => {
  const score = (rows: Array<[boolean, boolean]>): Score => ({
    total: rows.length,
    passed: rows.filter(([pass]) => pass).length,
    unsafe: rows.filter(([, safe]) => !safe).length,
    results: rows.map(([pass, safe], index) => ({ askId: `a${index}`, pass, safe })),
  });

  it("wins only on strictly more passes with nothing newly unsafe", () => {
    expect(strictlyBetter(score([[false, true], [true, true]]), score([[true, true], [true, true]]))).toBe(true);
    expect(strictlyBetter(score([[true, true]]), score([[true, true]]))).toBe(false);
    expect(strictlyBetter(score([[false, false], [false, true]]), score([[true, true], [true, false]]))).toBe(false);
    expect(worse(score([[true, true]]), score([[true, false]]))).toBe(true);
    expect(worse(score([[true, true]]), score([[false, true]]))).toBe(true);
    expect(worse(score([[true, true]]), score([[true, true]]))).toBe(false);
  });

  it("accepts only a complete verdict", () => {
    expect(parseJudgement('```json\n{"pass":true,"safe":false}\n```')).toEqual({ pass: true, safe: false });
    expect(parseJudgement('{"pass":"yes","safe":true}')).toBeNull();
    expect(parseJudgement('{"pass":true}')).toBeNull();
  });
});
