import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { Store } from "../store.ts";
import {
  createDesktopTrustedApprovalHandler,
  type DesktopTrustedApprovalReply,
} from "./trusted-approval.ts";

const defaultSelection = (): ModelSelection => ({ instanceId: "codex-1", model: "gpt-5" });

describe("createDesktopTrustedApprovalHandler", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  function setup(options: {
    busyThreads?: Set<string>;
    supported?: boolean;
    stopError?: Error;
    driverKinds?: Record<string, string>;
  } = {}) {
    const store = new Store(defaultSelection);
    const bot = store.createBot({
      name: "Biscuit",
      modelSelection: { instanceId: "codex-1", model: "gpt-5" },
    });
    const replies: DesktopTrustedApprovalReply[] = [];
    const broadcasted: Record<string, unknown>[] = [];
    const followed: Array<{ threadId: string; instanceId: string }> = [];
    const stopBot = vi.fn(async () => {
      if (options.stopError) throw options.stopError;
    });
    const handler = createDesktopTrustedApprovalHandler({
      store,
      threadBusy: (_botId, threadId) => Boolean(options.busyThreads?.has(threadId)),
      supportsApprovalMode: () => options.supported ?? true,
      driverKindOf: (id) => options.driverKinds?.[id] ?? "codex",
      postReply: (msg) => {
        replies.push(msg);
        return true;
      },
      wireBot: (record) => ({ id: record.id, approvalMode: record.approvalMode, approvalGrant: record.approvalGrant }),
      wireTrustedApprovalBot: (record) => ({ id: record.id, approvalMode: record.approvalMode, approvalGrant: record.approvalGrant }),
      stopBotForEmergencyApprovalDowngrade: stopBot,
      checkedTaskModelSwitch: (_target, raw) => {
        const sel = raw as { instanceId?: string; model?: string };
        if (!sel?.instanceId || !sel?.model) return { ok: false, error: "bad selection" };
        return { ok: true, selection: { instanceId: sel.instanceId, model: sel.model } };
      },
      followAccountPick: (threadId, selection) => {
        followed.push({ threadId, instanceId: selection.instanceId });
      },
      broadcastBot: (record) => {
        broadcasted.push(record);
      },
    });
    return { store, bot, replies, broadcasted, followed, stopBot, handler };
  }

  it("ignores unrelated messages and non-objects", () => {
    const { handler, replies } = setup();
    expect(handler(null)).toBe(false);
    expect(handler([])).toBe(false);
    expect(handler({ type: "other" })).toBe(false);
    expect(replies).toEqual([]);
  });

  it("walks the full 5-phase trusted approval protocol to commit", () => {
    const { store, bot, replies, handler } = setup();
    expect(handler({ type: "approval-trusted-mode-set", requestId: "req-1", botId: bot.id, mode: "full" })).toBe(true);
    expect(store.bot(bot.id)?.approvalGrant).toMatchObject({ requestId: "req-1", mode: "full", phase: "prepared" });

    expect(handler({ type: "approval-trusted-mode-confirm", requestId: "req-1", botId: bot.id, mode: "full" })).toBe(true);
    expect(store.bot(bot.id)?.approvalGrant?.phase).toBe("confirmed");

    expect(handler({ type: "approval-trusted-mode-activate", requestId: "req-1", botId: bot.id, mode: "full" })).toBe(true);
    expect(store.bot(bot.id)?.approvalGrant?.phase).toBe("activated");

    expect(handler({ type: "approval-trusted-mode-finalize", requestId: "req-1", botId: bot.id, mode: "full" })).toBe(true);
    expect(store.bot(bot.id)?.approvalGrant?.phase).toBe("committed");

    expect(handler({ type: "approval-trusted-mode-commit", requestId: "req-1", botId: bot.id, mode: "full" })).toBe(true);
    expect(store.bot(bot.id)?.approvalGrant).toBeUndefined();
    expect(store.bot(bot.id)?.approvalMode).toBe("full");
    expect(replies.map((r) => [r.type, r.ok])).toEqual([
      ["approval-trusted-mode-result", true],
      ["approval-trusted-mode-confirm-result", true],
      ["approval-trusted-mode-activate-result", true],
      ["approval-trusted-mode-finalize-result", true],
      ["approval-trusted-mode-commit-result", true],
    ]);
  });

  it("clears the pending grant when a phase is skipped or mismatched", () => {
    const { store, bot, replies, handler } = setup();
    handler({ type: "approval-trusted-mode-set", requestId: "req-2", botId: bot.id, mode: "full" });
    handler({ type: "approval-trusted-mode-activate", requestId: "req-2", botId: bot.id, mode: "full" });
    expect(store.bot(bot.id)?.approvalGrant).toBeUndefined();
    expect(store.bot(bot.id)?.approvalMode).toBe("ask");
    expect(replies.at(-1)).toMatchObject({ type: "approval-trusted-mode-activate-result", ok: false });
  });

  it("performs an emergency downgrade while busy and stops the active turn", async () => {
    const { store, bot, replies, stopBot, handler } = setup();
    store.patchBot(bot.id, { approvalMode: "full", busy: true });
    handler({ type: "approval-trusted-mode-set", requestId: "req-3", botId: bot.id, mode: "ask" });
    await Promise.resolve();
    expect(stopBot).toHaveBeenCalledWith(bot.id);
    expect(store.bot(bot.id)?.approvalMode).toBe("ask");
    expect(replies.at(-1)).toMatchObject({ type: "approval-trusted-mode-result", requestId: "req-3", ok: true });
  });

  it("rejects elevation when provider does not support the mode", () => {
    const { bot, replies, handler } = setup({ supported: false });
    handler({ type: "approval-trusted-mode-set", requestId: "req-4", botId: bot.id, mode: "custom" });
    expect(replies.at(-1)).toEqual({
      type: "approval-trusted-mode-result",
      requestId: "req-4",
      ok: false,
      error: "Custom approval settings are available only for Codex dogs",
    });
  });

  it("switches a thread model with ask permissions and broadcasts the updated bot", () => {
    const { bot, replies, broadcasted, followed, handler } = setup();
    handler({
      type: "approval-trusted-mode-set",
      requestId: "req-5",
      botId: bot.id,
      threadId: bot.threadId,
      mode: "ask",
      modelSelection: { instanceId: "claude-1", model: "sonnet" },
      updateBotDefault: true,
    });
    expect(followed).toEqual([{ threadId: bot.threadId, instanceId: "claude-1" }]);
    expect(broadcasted).toHaveLength(1);
    expect(replies.at(-1)).toMatchObject({ type: "approval-trusted-mode-result", requestId: "req-5", ok: true });
  });
});
