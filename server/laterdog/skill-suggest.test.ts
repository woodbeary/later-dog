import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { liveCardKind } from "../../shared/live-approval.ts";
import { isSuggestedSkillCard } from "../../shared/skill-request.ts";
import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { flushDecisionLog } from "../decision-log.ts";
import { requestNeedsInput } from "../guarded-requests.ts";
import { listSkills, listStagedSkillWrites } from "../skills.ts";
import { Store, type Message } from "../store.ts";
import { openForWork } from "./chat-index.ts";
import { personOwes } from "./rebuild-records.ts";
import { createSkillRequests } from "./skill-requests.ts";
import { createSkillSuggest, longOwnTurn, proposedSkill, SKILL_SUGGEST_MARKER, SUGGEST_EVERY_MS, SUGGEST_MIN_TOOL_CALLS, type SkillSuggestDeps } from "./skill-suggest.ts";
import { openAsk } from "./work-state.ts";

const SKILL = (name: string, body = "1. Open the portal.\n2. Export the report.") =>
  `---\nname: ${name}\ndescription: Files the weekly report the way it was done before.\n---\n\n${body}\n`;

const selection = (): ModelSelection => ({ instanceId: "claude-1", model: "sonnet" });
const dirs: string[] = [];

beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await flushDecisionLog(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

function world(overrides: Partial<SkillSuggestDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "skill-suggest-"));
  dirs.push(dir);
  const store = new Store(selection);
  const bot = store.createBot({ name: "Milo", modelSelection: selection() });
  const state = { enabled: true, busy: false, clock: 1_800_000_000_000, answer: SKILL("weekly-report") };
  const writer = vi.fn(async (_prompt: string) => state.answer);
  const requests = createSkillRequests({
    dataDir: dir,
    store,
    connectorThread: (botId, threadId) => (botId === bot.id && threadId === bot.threadId ? { bot, group: undefined } : null),
    fullAccessForSource: () => true,
    suggestionDenied: (botId, name) => suggest.denied(botId, name),
  });
  const suggest = createSkillSuggest({
    file: join(dir, "skill-suggest.json"),
    dataDir: dir,
    enabled: () => state.enabled,
    quietMs: () => 5,
    busy: () => state.busy,
    bot: (id) => store.bot(id),
    messages: (threadId) => store.activePath(threadId),
    fromOwner: (ask) => !ask.sender,
    writer: () => writer,
    savedValues: () => [],
    appendCard: requests.appendSkillRequestCard,
    now: () => state.clock,
    ...overrides,
  });

  function chat(options: { calls?: number; ask?: string; reply?: string; from?: Partial<Message>; summary?: string } = {}) {
    const turnId = randomUUID();
    const threadId = bot.threadId;
    store.appendMessage(threadId, { role: "user", kind: "text", text: options.ask ?? "Do the weekly report", ...options.from });
    for (let index = 0; index < (options.calls ?? SUGGEST_MIN_TOOL_CALLS); index += 1) {
      store.appendMessage(threadId, { role: "bot", kind: "activity", turnId, tool: { name: "Bash", itemId: `${turnId}-${index}`, ok: true, summary: options.summary ?? `step ${index}` } });
    }
    store.appendMessage(threadId, { role: "bot", kind: "text", turnId, text: options.reply ?? "The report is filed." });
    return turnId;
  }

  async function finish(options: Parameters<typeof chat>[0] & { ok?: boolean; own?: boolean } = {}) {
    const turnId = chat(options);
    suggest.turnEnded({ botId: bot.id, threadId: bot.threadId, turnId, ok: options.ok ?? true, own: options.own ?? true });
    await settle();
    await suggest.idle();
    return turnId;
  }

  const cards = () => store.messagesFor(bot.threadId).filter((message) => message.card?.skillRequest);

  const answer = (behavior: "allow" | "deny") => {
    const request = cards().at(-1)!.card!.skillRequest!;
    return requests.resolveSkillRequest({ botId: bot.id, threadId: bot.threadId, requestId: request.requestId, behavior, reviewedSha256: request.sha256 });
  };

  return { dir, store, bot, state, writer, suggest, requests, chat, finish, cards, answer };
}

describe("the rule gate", () => {
  const turn = (count: number, ask: Partial<Message> = {}, extra: Partial<Message>[] = []): Message[] => [
    { id: "ask", at: 1, role: "user", kind: "text", text: "Do it", ...ask } as Message,
    ...Array.from({ length: count }, (_, index) => ({ id: `s${index}`, at: 2, role: "bot", kind: "activity", turnId: "t", tool: { name: "Bash", itemId: `i${index}` } }) as Message),
    ...extra.map((message) => ({ id: "extra", at: 2, role: "bot", kind: "text", turnId: "t", ...message }) as Message),
    { id: "reply", at: 3, role: "bot", kind: "text", turnId: "t", text: "Done." } as Message,
  ];
  const owner = (message: Message) => !message.sender;

  it("needs six tool calls, a reply and the owner's own ask", () => {
    expect(longOwnTurn(turn(5), "t", owner)).toBeNull();
    expect(longOwnTurn(turn(6), "t", owner)?.steps).toHaveLength(6);
    expect(longOwnTurn(turn(6).slice(0, -1), "t", owner)).toBeNull();
    expect(longOwnTurn(turn(6, { peerAsk: { botId: "b", name: "Rex" } as Message["peerAsk"] }), "t", owner)).toBeNull();
    expect(longOwnTurn(turn(6, { sender: { id: "p_2", name: "guest@example.com" } }), "t", owner)).toBeNull();
    expect(longOwnTurn(turn(6, { webhookPost: true } as Partial<Message>), "t", owner)).toBeNull();
    expect(longOwnTurn(turn(6), "another", owner)).toBeNull();
  });

  it("leaves a turn alone when the dog already dealt with a trick in it", () => {
    expect(longOwnTurn(turn(6, {}, [{ kind: "options", card: { title: "x", subtitle: "", options: [], skillRequest: {} } as unknown as Message["card"] }]), "t", owner)).toBeNull();
  });

  it("takes only a whole SKILL.md from the writer", () => {
    expect(proposedSkill("NONE")).toBeNull();
    expect(proposedSkill("Sure, here is a skill")).toBeNull();
    expect(proposedSkill("---\nname: Bad Name\n---\nbody")).toBeNull();
    expect(proposedSkill(SKILL("weekly-report"))?.name).toBe("weekly-report");
    expect(proposedSkill(`\`\`\`markdown\n${SKILL("fenced")}\`\`\``)?.name).toBe("fenced");
  });
});

describe("skill suggestions", () => {
  it("shows exactly one card after a long finished owner chat and never applies it", async () => {
    const { finish, cards, writer, bot, state } = world();
    await finish();
    expect(writer).toHaveBeenCalledTimes(1);
    expect(writer.mock.calls[0]![0]).toContain(SKILL_SUGGEST_MARKER);
    expect(cards()).toHaveLength(1);
    const card = cards()[0]!.card!;
    expect(card.options).toEqual(["Enable", "Deny"]);
    expect(card.answered).toBeUndefined();
    expect(card.skillRequest).toMatchObject({ name: "weekly-report", suggested: true, source: "learn:conversation" });
    expect(listSkills(bot.id)).toEqual([]);

    state.clock += 60_000;
    await finish();
    expect(writer).toHaveBeenCalledTimes(1);
    expect(cards()).toHaveLength(1);
  });

  it("waits for the open card before asking again, then asks at most once a day", async () => {
    const { finish, answer, writer, cards, state } = world();
    await finish();
    state.clock += SUGGEST_EVERY_MS + 1;
    state.answer = SKILL("other-job");
    await finish();
    expect(writer).toHaveBeenCalledTimes(1);
    await answer("allow");
    await finish();
    expect(writer).toHaveBeenCalledTimes(2);
    expect(cards()).toHaveLength(2);
  });

  it("lists the trick after Enable", async () => {
    const { finish, answer, bot } = world();
    await finish();
    expect(await answer("allow")).toMatchObject({ outcome: "allowed-once" });
    expect(listSkills(bot.id).map((skill) => [skill.name, skill.enabled])).toEqual([["weekly-report", true]]);
  });

  it("never brings back a name the person denied", async () => {
    const { finish, answer, writer, cards, state, bot, dir } = world();
    await finish();
    expect(await answer("deny")).toMatchObject({ outcome: "rejected" });
    expect(JSON.parse(readFileSync(join(dir, "skill-suggest.json"), "utf8")).bots[bot.id].denied).toEqual(["weekly-report"]);
    state.clock += SUGGEST_EVERY_MS + 1;
    await finish();
    expect(writer).toHaveBeenCalledTimes(2);
    expect(writer.mock.calls[1]![0]).toContain("never propose these names or the same idea again: weekly-report");
    expect(cards()).toHaveLength(1);
    expect(listStagedSkillWrites(bot.id)).toEqual([]);
  });

  it("makes no model call for a short, failed or borrowed turn", async () => {
    const { finish, writer, cards } = world();
    await finish({ calls: SUGGEST_MIN_TOOL_CALLS - 1 });
    await finish({ ok: false });
    await finish({ own: false });
    expect(writer).not.toHaveBeenCalled();
    expect(cards()).toEqual([]);
  });

  it("does nothing at all while switched off, also when switched off during the quiet time", async () => {
    const messages = vi.fn(() => []);
    const off = world({ messages });
    off.state.enabled = false;
    await off.finish();
    expect(messages).not.toHaveBeenCalled();
    expect(off.writer).not.toHaveBeenCalled();

    const late = world();
    const turnId = late.chat();
    late.suggest.turnEnded({ botId: late.bot.id, threadId: late.bot.threadId, turnId, ok: true, own: true });
    late.state.enabled = false;
    await settle();
    await late.suggest.idle();
    expect(late.writer).not.toHaveBeenCalled();
  });

  it("waits while the dog is busy and asks only once when it gets busy during the writing", async () => {
    const { finish, writer, cards, state, suggest } = world();
    state.busy = true;
    await finish();
    expect(writer).not.toHaveBeenCalled();
    writer.mockImplementationOnce(async () => {
      state.busy = true;
      return state.answer;
    });
    state.busy = false;
    await vi.waitFor(() => expect(writer).toHaveBeenCalledTimes(1));
    await suggest.idle();
    expect(cards()).toEqual([]);
    state.busy = false;
    await vi.waitFor(() => expect(cards()).toHaveLength(1));
    expect(writer).toHaveBeenCalledTimes(1);
  });

  it("shows nothing when the writer says NONE or repeats a trick the dog has", async () => {
    const { finish, answer, writer, cards, state } = world();
    state.answer = "NONE";
    await finish();
    expect(cards()).toEqual([]);
    state.clock += SUGGEST_EVERY_MS + 1;
    state.answer = SKILL("weekly-report");
    await finish();
    await answer("allow");
    state.clock += SUGGEST_EVERY_MS + 1;
    await finish();
    expect(writer).toHaveBeenCalledTimes(3);
    expect(cards()).toHaveLength(1);
  });

  it("keeps keys and vault values out of the question and the card", async () => {
    const vaultValue = "correct horse battery staple";
    const key = `sk-ant-${"a1".repeat(20)}`;
    const { finish, writer, cards, state } = world({ savedValues: () => [vaultValue] });
    state.answer = SKILL("portal-login", `1. Sign in with ${vaultValue}.\n2. Use ${key}.`);
    await finish({ ask: `Sign in with ${vaultValue} and ${key}`, summary: `login ${vaultValue}`, reply: `Signed in using ${key}.` });
    const prompt = writer.mock.calls[0]![0];
    for (const secret of [vaultValue, key]) {
      expect(prompt).not.toContain(secret);
      expect(JSON.stringify(cards()[0])).not.toContain(secret);
    }
    const preview = cards()[0]!.card!.skillRequest!.preview!;
    expect(createHash("sha256").update(preview).digest("hex")).toBe(cards()[0]!.card!.skillRequest!.sha256);
  });
});

describe("a suggested card is not something the person owes", () => {
  it("is left out of every needs-you reading while an asked-for trick card still counts", async () => {
    const { finish, cards, requests, bot, store } = world();
    await finish();
    const suggested = cards()[0]!;
    requests.appendSkillRequestCard({
      botId: bot.id,
      threadId: bot.threadId,
      staged: { id: randomUUID(), action: "create", name: "asked-for", gist: "Asked for", source: "learn:x", files: [], sha256: "a".repeat(64), warnings: [] },
    });
    const asked = store.messagesFor(bot.threadId).at(-1)!;
    for (const [message, counts] of [[suggested, false], [asked, true]] as const) {
      expect(isSuggestedSkillCard(message.card)).toBe(!counts);
      expect(requestNeedsInput(message)).toBe(counts);
      expect(openForWork(message)).toBe(counts);
      expect(openAsk([message]) !== undefined).toBe(counts);
      expect(personOwes([message]).length > 0).toBe(counts);
      expect(liveCardKind(message.card) !== null).toBe(counts);
    }
  });
});
