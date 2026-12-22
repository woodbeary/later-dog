import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { Store } from "../store.ts";
import { VAULT_SECRET_TARGET } from "../../shared/credential-request.ts";
import { createCardResumes } from "./card-resumes.ts";

const defaultSelection = (): ModelSelection => ({ instanceId: "claude-1", model: "sonnet" });

describe("createCardResumes", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  function setup(options: {
    admit?: boolean;
    resourceFree?: boolean;
    vaultAvailable?: boolean;
  } = {}) {
    const store = new Store(defaultSelection);
    const bot = store.createBot({
      name: "Nori",
      modelSelection: { instanceId: "claude-1", model: "sonnet" },
    });
    let admit = options.admit ?? true;
    let resourceFree = options.resourceFree ?? true;
    let busy: boolean | null = null;
    const savedSecrets: Array<{ site: string }> = [];
    const directStarts: Array<{ botId: string; prompt: string; threadId: string }> = [];
    const groupStarts: Array<{ groupId: string; threadId: string; botId: string; prompt: string }> = [];
    const groupQueues = new Map<string, Promise<void>>();
    const resumes = createCardResumes({
      store,
      cfg: {},
      connectorThread: (botId, threadId) => {
        const b = store.bot(botId);
        if (!b) return null;
        if (b.threadId === threadId || store.taskByThread(botId, threadId)) return { bot: b, group: undefined };
        const group = store.groupByThread(threadId);
        if (group?.memberIds.includes(botId)) return { bot: b, group };
        return null;
      },
      threadBusy: () => busy ?? !admit,
      canAdmitDirectTurn: () => admit,
      runningTurnAdapter: () => undefined,
      groupQueues,
      beginGroupTurnOperation: () => ({ cancelled: false }),
      finishGroupTurnOperation: () => {},
      groupProviderHandshakeStarted: () => {},
      groupProviderHandshakeSettled: () => {},
      runGroupMemberTurn: async (groupId, threadId, botId, _d, _s, prompt) => {
        groupStarts.push({ groupId, threadId, botId, prompt });
      },
      startDirectResumeTurn: async (botId, prompt, opts) => {
        directStarts.push({ botId, prompt, threadId: opts.threadId });
      },
      activeInternalGeneration: () => undefined,
      turnResourceFree: () => resourceFree,
      vaultStore: {
        available: options.vaultAvailable ?? true,
        secrets: () => savedSecrets,
        saveSecret: (name) => { savedSecrets.push({ site: name }); },
      },
      phoneSecrets: { provide: vi.fn(async () => {}) },
      takeoverWaits: { settle: () => [], remove: () => {}, waiting: () => [] },
      controlNotes: { drop: () => {} },
      computerControl: { leased: () => false, snapshot: () => ({ held: false, helpReason: null }), release: () => {}, dismissHelp: () => {} },
      deviceApprovals: { remove: () => {}, waitingIn: () => [] },
      announceHelpersChanged: () => {},
      notifyTakeover: () => {},
    });
    return {
      store,
      bot,
      resumes,
      directStarts,
      groupStarts,
      savedSecrets,
      setAdmit: (next: boolean) => { admit = next; },
      setBusy: (next: boolean) => { busy = next; },
      setResourceFree: (next: boolean) => { resourceFree = next; },
    };
  }

  it("parks connector resumes when blocked and drains once admission opens", () => {
    const { store, bot, resumes, directStarts, setAdmit } = setup({ admit: false });
    store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "connector",
      text: "connect",
      connector: { slug: "github", label: "GitHub", description: "Connect GitHub", status: "connected", resumeKey: "rk-1" },
    });
    expect(resumes.maybeResumeConnectors(bot.id, bot.threadId, "rk-1")).toBe(true);
    expect(directStarts).toHaveLength(0);

    setAdmit(true);
    resumes.drainAll();
    expect(directStarts).toHaveLength(1);
    expect(directStarts[0]?.prompt).toContain("GitHub");
  });

  it("hands a waiting follow-up to the next run, except where a turn is still going", async () => {
    const before = setup({ admit: false });
    before.resumes.askForVaultSecret({ name: "STRIPE_SECRET_KEY", label: "Stripe key", reason: "to list charges", senderId: before.bot.id, threadId: before.bot.threadId });
    const card = before.store.messagesFor(before.bot.threadId).find((message) => message.kind === "secret")!;
    before.resumes.resumeSecretCard(before.bot.id, before.bot.threadId, card.id, "provided");
    expect(before.resumes.heldFollowUps().secret).toEqual([]);
    before.setBusy(false);
    const held = before.resumes.heldFollowUps();
    expect(held.secret.map((entry) => entry.messageId)).toEqual([card.id]);

    const after = setup();
    after.resumes.parkHeldFollowUps({ ...held, secret: held.secret.map((entry) => ({ ...entry, botId: after.bot.id, threadId: after.bot.threadId })) });
    expect(after.directStarts).toEqual([]);
    after.resumes.drainAll();
    after.resumes.drainAll();
    expect(after.directStarts).toHaveLength(1);
    expect(after.directStarts[0]!.prompt).toContain("Stripe key");
  });

  it("prunes stale computer resumes when a newer user message arrives", async () => {
    const { store, bot, resumes, directStarts, setResourceFree } = setup({ resourceFree: false });
    const firstUser = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "first" });
    resumes.registerComputerResume({ botId: bot.id, threadId: bot.threadId, resource: "box-1", generation: "g1", afterMessageId: firstUser.id });
    expect(resumes.hasComputerResume(bot.threadId)).toBe(true);
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "second" });

    setResourceFree(true);
    resumes.drainComputerResumes();
    expect(resumes.hasComputerResume(bot.threadId)).toBe(false);
    expect(directStarts).toHaveLength(0);
  });

  it("creates vault cards, supersedes prior open cards, and resumes on saveVaultCard", () => {
    const { store, bot, resumes, directStarts } = setup();
    const first = resumes.askForVaultSecret({ name: "stripe_key", label: "Stripe key", reason: "Billing", senderId: bot.id, threadId: bot.threadId });
    expect("text" in first).toBe(true);
    const second = resumes.askForVaultSecret({ name: "stripe_key", label: "Stripe key", reason: "Billing again", senderId: bot.id, threadId: bot.threadId });
    expect("text" in second).toBe(true);
    const messages = store.activePath(bot.threadId).filter((m) => m.kind === "secret");
    expect(messages[0]?.secret?.superseded).toBe(true);
    expect(messages[1]?.secret?.superseded).toBeUndefined();
    expect(messages[1]?.secret?.target).toBe(VAULT_SECRET_TARGET);

    const saved = resumes.saveVaultCard(bot.id, bot.threadId, messages[1]!.id, "sk_live_test");
    expect(saved).toEqual({ status: 200, body: { provided: true, resumed: true } });
    expect(directStarts).toHaveLength(1);
    expect(directStarts[0]?.prompt).toContain("stripe_key");
  });

  it("routes group takeover resumes through the group queue", async () => {
    const { store, bot, resumes, groupStarts } = setup();
    const group = store.createGroup("Ops", [bot.id]);
    resumes.dispatchTakeoverResume({ botId: bot.id, threadId: group.threadId, messageId: "m-1", prompt: "continue group" });
    await Promise.resolve();
    await Promise.resolve();
    expect(groupStarts).toHaveLength(1);
    expect(groupStarts[0]).toMatchObject({ groupId: group.id, threadId: group.threadId, botId: bot.id, prompt: "continue group" });
  });
});
