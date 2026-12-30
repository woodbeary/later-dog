import {
  approvalModeFor,
  isApprovalMode,
  isEmergencyApprovalDowngrade,
  type ApprovalMode,
} from "../../shared/approval-mode.ts";
import type { ModelSelection } from "../contracts.ts";
import type { BotRecord, Store } from "../store.ts";

export type DesktopTrustedApprovalReply =
  | {
      type: "approval-trusted-mode-result" | "approval-trusted-mode-commit-result";
      requestId: string;
      ok: boolean;
      bot?: object;
      error?: string;
    }
  | {
      type: "approval-trusted-mode-confirm-result";
      requestId: string;
      ok: boolean;
      error?: string;
    }
  | {
      type: "approval-trusted-mode-activate-result" | "approval-trusted-mode-finalize-result";
      requestId: string;
      ok: boolean;
      error?: string;
    };

export interface DesktopTrustedApprovalDeps {
  store: Pick<
    Store,
    | "bot"
    | "tasks"
    | "projectBotForTask"
    | "patchBot"
    | "patchTask"
    | "setAllThreadApprovalMode"
    | "refreshTaskPermissions"
    | "switchTaskModel"
  >;
  threadBusy(botId: string, threadId: string): boolean;
  supportsApprovalMode(selection: ModelSelection | undefined, mode: ApprovalMode): boolean;
  driverKindOf(instanceId: string): string | undefined;
  postReply(message: DesktopTrustedApprovalReply): boolean;
  wireBot(bot: BotRecord): object;
  wireTrustedApprovalBot(bot: BotRecord): object;
  stopBotForEmergencyApprovalDowngrade(botId: string): Promise<void>;
  checkedTaskModelSwitch(
    target: BotRecord,
    raw: unknown,
    updateBotDefault: boolean,
    trustedApproval: boolean,
    skipOwnerCheck: boolean,
    allowSameSelection: boolean,
  ): { ok: true; selection: ModelSelection } | { ok: false; error: string };
  resetHostedTask?(current: ModelSelection, next: ModelSelection): Record<string, unknown>;
  followAccountPick(threadId: string, selection: ModelSelection, person?: { from: ModelSelection; sent: unknown; dogId?: string }): void;
  broadcastBot(bot: object): void;
}

export function createDesktopTrustedApprovalHandler(deps: DesktopTrustedApprovalDeps): (raw: unknown) => boolean {
  const { store } = deps;

  const grantTarget = (bot: BotRecord) => (bot.approvalGrant?.threadOnly
    ? store.projectBotForTask(bot.id, bot.approvalGrant.threadId!) : bot);
  const grantBusy = (bot: BotRecord) => (bot.approvalGrant?.threadOnly
    ? deps.threadBusy(bot.id, bot.approvalGrant.threadId!) : bot.busy ||
      Boolean(bot.approvalGrant?.allThreads && store.tasks(bot.id).some((task) => deps.threadBusy(bot.id, task.threadId))));
  const grantSupported = (bot: BotRecord, mode: ApprovalMode) => deps.supportsApprovalMode(
    grantTarget(bot)?.modelSelection, mode) &&
    (!bot.approvalGrant?.allThreads || store.tasks(bot.id).every((task) => deps.supportsApprovalMode(
      task.modelSelection ?? bot.modelSelection, mode)));
  const clearGrant = (bot: BotRecord) => store.patchBot(bot.id, {
    ...(!bot.approvalGrant?.threadOnly ? { approvalMode: "ask" as const, autoApprove: false } : {}),
    approvalGrant: undefined,
  });
  const threadCanReceiveGrant = (bot: BotRecord): boolean => {
    const threadId = bot.approvalGrant?.threadId;
    if (!threadId) return true;
    const target = store.projectBotForTask(bot.id, threadId);
    return Boolean(target && !deps.threadBusy(bot.id, threadId) && (bot.approvalGrant?.threadOnly ||
      deps.driverKindOf(target.modelSelection.instanceId) === deps.driverKindOf(bot.modelSelection.instanceId)));
  };

  return (raw: unknown): boolean => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const message = raw as Record<string, unknown>;

    if (message.type === "approval-trusted-mode-commit") {
      const requestId = typeof message.requestId === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(message.requestId)
        ? message.requestId
        : null;
      const botId = typeof message.botId === "string" && /^[\w-]{1,128}$/.test(message.botId)
        ? message.botId
        : null;
      const mode = message.mode === "full" || message.mode === "custom" ? message.mode : null;
      if (!requestId) return true;
      if (!botId || !mode) return true;
      const bot = store.bot(botId);
      if (
        bot?.approvalGrant?.requestId === requestId &&
        bot.approvalGrant.mode === mode &&
        bot.approvalGrant.phase === "committed" &&
        (bot.approvalGrant.threadOnly || bot.approvalMode === mode) &&
        !grantBusy(bot) &&
        threadCanReceiveGrant(bot) &&
        grantSupported(bot, mode)
      ) {
        if (bot.approvalGrant.allThreads && mode === "full") {
          store.setAllThreadApprovalMode(botId, mode);
        } else if (bot.approvalGrant.refreshPermissions && bot.approvalGrant.threadId) {
          store.refreshTaskPermissions(botId, bot.approvalGrant.threadId);
        } else if (bot.approvalGrant.threadId) {
          store.patchTask(botId, bot.approvalGrant.threadId, { approvalMode: mode, autoApprove: false });
        }
        if (bot.approvalGrant) store.patchBot(botId, { approvalGrant: undefined });
        deps.postReply({ type: "approval-trusted-mode-commit-result", requestId, ok: true, bot: deps.wireBot(store.bot(botId)!) });
      } else if (bot?.approvalGrant?.requestId === requestId) {
        clearGrant(bot);
        deps.postReply({ type: "approval-trusted-mode-commit-result", requestId, ok: false });
      } else {
        deps.postReply({ type: "approval-trusted-mode-commit-result", requestId, ok: false });
      }
      return true;
    }

    if (message.type === "approval-trusted-mode-confirm") {
      const requestId = typeof message.requestId === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(message.requestId)
        ? message.requestId
        : null;
      const botId = typeof message.botId === "string" && /^[\w-]{1,128}$/.test(message.botId)
        ? message.botId
        : null;
      const mode = message.mode === "full" || message.mode === "custom" ? message.mode : null;
      if (!requestId) return true;
      const confirm = (ok: boolean, error?: string) => {
        deps.postReply({
          type: "approval-trusted-mode-confirm-result",
          requestId,
          ok,
          ...(error ? { error } : {}),
        });
      };
      if (!botId || !mode) {
        confirm(false, "The approval confirmation was invalid");
        return true;
      }
      const bot = store.bot(botId);
      if (
        bot?.approvalGrant?.requestId === requestId &&
        bot.approvalGrant.mode === mode &&
        bot.approvalGrant.phase === "prepared" &&
        (bot.approvalGrant.threadOnly || bot.approvalMode === mode)
      ) {
        if (!grantSupported(bot, mode)) {
          clearGrant(bot);
          confirm(false, "This provider does not support the selected approval level");
          return true;
        }
        store.patchBot(botId, {
          approvalGrant: { ...bot.approvalGrant, requestId, mode, phase: "confirmed" },
        });
        confirm(true);
        return true;
      }
      if (bot?.approvalGrant?.requestId === requestId) {
        clearGrant(bot);
      }
      confirm(false, "The approval confirmation no longer matches this dog");
      return true;
    }

    if (message.type === "approval-trusted-mode-activate") {
      const requestId = typeof message.requestId === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(message.requestId)
        ? message.requestId
        : null;
      const botId = typeof message.botId === "string" && /^[\w-]{1,128}$/.test(message.botId)
        ? message.botId
        : null;
      const mode = message.mode === "full" || message.mode === "custom" ? message.mode : null;
      if (!requestId) return true;
      const activate = (ok: boolean, error?: string) => {
        deps.postReply({
          type: "approval-trusted-mode-activate-result",
          requestId,
          ok,
          ...(error ? { error } : {}),
        });
      };
      if (!botId || !mode) {
        activate(false, "The approval activation was invalid");
        return true;
      }
      const bot = store.bot(botId);
      if (
        bot?.approvalGrant?.requestId === requestId &&
        bot.approvalGrant.mode === mode &&
        bot.approvalGrant.phase === "confirmed" &&
        (bot.approvalGrant.threadOnly || bot.approvalMode === mode)
      ) {
        if (grantBusy(bot) || !grantSupported(bot, mode)) {
          clearGrant(bot);
          activate(false, grantBusy(bot)
            ? "Stop this dog's turn before changing its approval level"
            : "This provider does not support the selected approval level");
          return true;
        }
        store.patchBot(botId, { approvalGrant: { ...bot.approvalGrant, requestId, mode, phase: "activated" } });
        activate(true);
        return true;
      }
      if (bot?.approvalGrant?.requestId === requestId) {
        clearGrant(bot);
      }
      activate(false, "The approval activation no longer matches this dog");
      return true;
    }

    if (message.type === "approval-trusted-mode-finalize") {
      const requestId = typeof message.requestId === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(message.requestId)
        ? message.requestId
        : null;
      const botId = typeof message.botId === "string" && /^[\w-]{1,128}$/.test(message.botId)
        ? message.botId
        : null;
      const mode = message.mode === "full" || message.mode === "custom" ? message.mode : null;
      if (!requestId) return true;
      const finalize = (ok: boolean, error?: string) => {
        deps.postReply({
          type: "approval-trusted-mode-finalize-result",
          requestId,
          ok,
          ...(error ? { error } : {}),
        });
      };
      if (!botId || !mode) {
        finalize(false, "The approval finalization was invalid");
        return true;
      }
      const bot = store.bot(botId);
      if (
        bot?.approvalGrant?.requestId === requestId &&
        bot.approvalGrant.mode === mode &&
        bot.approvalGrant.phase === "activated" &&
        (bot.approvalGrant.threadOnly || bot.approvalMode === mode) &&
        !grantBusy(bot) &&
        threadCanReceiveGrant(bot) &&
        grantSupported(bot, mode)
      ) {
        store.patchBot(botId, { approvalGrant: { ...bot.approvalGrant, requestId, mode, phase: "committed" } });
        finalize(true);
        return true;
      }
      if (bot?.approvalGrant?.requestId === requestId) {
        clearGrant(bot);
      }
      finalize(false, bot?.busy
        ? "Stop this dog's turn before changing its approval level"
        : "The approval finalization no longer matches this dog");
      return true;
    }

    if (message.type !== "approval-trusted-mode-set") return false;
    const requestId = typeof message.requestId === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(message.requestId)
      ? message.requestId
      : null;
    if (!requestId) return true;
    const respond = (result: { ok: boolean; bot?: object; error?: string }) => {
      deps.postReply({
        type: "approval-trusted-mode-result",
        requestId,
        ...result,
      });
    };
    const botId = typeof message.botId === "string" && /^[\w-]{1,128}$/.test(message.botId)
      ? message.botId
      : null;
    if (!botId) {
      respond({ ok: false, error: "The bot id is invalid" });
      return true;
    }
    const mode = isApprovalMode(message.mode) ? message.mode : null;
    if (!mode) {
      respond({ ok: false, error: "The approval mode is invalid" });
      return true;
    }
    const existing = store.bot(botId);
    if (!existing) {
      respond({ ok: false, error: "No such bot" });
      return true;
    }
    const currentMode = approvalModeFor(existing);
    const threadId = message.threadId;
    if (message.allThreads !== undefined && (typeof message.allThreads !== "boolean" ||
      (message.allThreads && (threadId !== undefined || message.threadOnly === true ||
        message.modelSelection !== undefined || message.updateBotDefault !== undefined ||
        (mode !== "full" && mode !== "ask"))))) {
      respond({ ok: false, error: "Invalid all-threads approval scope" });
      return true;
    }
    if (message.allThreads === true && mode === "ask") {
      const updated = store.setAllThreadApprovalMode(botId, "ask")!;
      void deps.stopBotForEmergencyApprovalDowngrade(botId).then(
        () => respond({ ok: true, bot: deps.wireBot(store.bot(botId) ?? updated) }),
        () => respond({ ok: false, error: "Approval was reset to Heel, but an active turn could not be stopped" }),
      );
      return true;
    }
    if (message.allThreads === true && (existing.approvalGrant || store.tasks(botId).some((task) =>
        deps.threadBusy(botId, task.threadId) || !deps.supportsApprovalMode(
          task.modelSelection ?? existing.modelSelection, mode)))) {
      respond({ ok: false, error: "Finish this dog's active turns and approval changes first. Every thread's provider must support Full access." });
      return true;
    }
    if (message.threadOnly !== undefined && typeof message.threadOnly !== "boolean") {
      respond({ ok: false, error: "Invalid thread approval scope" });
      return true;
    }
    if (message.refreshPermissions !== undefined && message.refreshPermissions !== true) {
      respond({ ok: false, error: "Invalid permission refresh" });
      return true;
    }
    if (message.refreshPermissions === true) {
      const target = typeof threadId === "string" ? store.projectBotForTask(botId, threadId) : null;
      const savedMode = approvalModeFor({ ...existing, approvalGrant: undefined });
      if (message.threadOnly !== true || !target || message.allThreads === true || message.modelSelection !== undefined || message.updateBotDefault !== undefined || savedMode !== mode) {
        respond({ ok: false, error: "Choose this dog's approval level in its settings before refreshing a thread" });
        return true;
      }
      if (existing.approvalGrant || deps.threadBusy(botId, target.threadId)) {
        respond({ ok: false, error: "Stop this thread and finish its pending approval change first" });
        return true;
      }
      if (!deps.supportsApprovalMode(target.modelSelection, mode)) {
        respond({ ok: false, error: "This thread's provider does not support that approval level" });
        return true;
      }
      if (mode === "full" || mode === "custom") {
        store.patchBot(botId, { approvalGrant: { requestId, mode, phase: "prepared", threadId: target.threadId, threadOnly: true, refreshPermissions: true } });
      } else if (!store.refreshTaskPermissions(botId, target.threadId)) {
        respond({ ok: false, error: "That thread is no longer available" });
        return true;
      }
      respond({ ok: true, bot: deps.wireTrustedApprovalBot(store.bot(botId)!) });
      return true;
    }
    if (message.threadOnly === true) {
      const target = typeof threadId === "string" ? store.projectBotForTask(botId, threadId) : null;
      if (!target || message.modelSelection !== undefined || message.updateBotDefault !== undefined) {
        respond({ ok: false, error: "Choose an existing thread for this approval change" });
        return true;
      }
      const clearsOwnGrant = mode === "ask" && existing.approvalGrant?.threadOnly && existing.approvalGrant.threadId === threadId;
      if ((existing.approvalGrant && !clearsOwnGrant) || deps.threadBusy(botId, target.threadId)) {
        respond({ ok: false, error: "Stop this thread and finish its pending approval change first" });
        return true;
      }
      if (!deps.supportsApprovalMode(target.modelSelection, mode)) {
        respond({ ok: false, error: "This thread's provider does not support that approval level" });
        return true;
      }
      if (mode === "full" || mode === "custom") {
        store.patchBot(botId, { approvalGrant: { requestId, mode, phase: "prepared", threadId: target.threadId, threadOnly: true } });
      } else {
        if (clearsOwnGrant) clearGrant(existing);
        store.patchTask(botId, target.threadId, { approvalMode: mode, autoApprove: mode === "auto", alwaysAllow: [] });
      }
      respond({ ok: true, bot: deps.wireTrustedApprovalBot(store.bot(botId)!) });
      return true;
    }
    if (message.modelSelection !== undefined) {
      const target = typeof threadId === "string" ? store.projectBotForTask(botId, threadId) : null;
      if (mode !== "ask" || !target || typeof message.updateBotDefault !== "boolean") {
        respond({ ok: false, error: "A confirmed model switch must select a thread and Ask permissions" });
        return true;
      }
      const checked = deps.checkedTaskModelSwitch(target, message.modelSelection, message.updateBotDefault, true, false, true);
      if (!checked.ok) { respond({ ok: false, error: checked.error }); return true; }
      const from = target.modelSelection;
      try {
        store.switchTaskModel(botId, threadId as string, checked.selection, message.updateBotDefault, true,
          { ...deps.resetHostedTask?.(target.modelSelection, checked.selection), ownerModelSelection: checked.selection });
        deps.followAccountPick(threadId as string, checked.selection, { from, sent: message.modelSelection, ...(message.updateBotDefault ? { dogId: botId } : {}) });
        const fresh = { ...deps.wireBot(store.bot(botId)!), approvalMode: approvalModeFor(store.bot(botId)!) };
        deps.broadcastBot(fresh);
        respond({ ok: true, bot: fresh });
      } catch {
        respond({ ok: false, error: "The model switch could not be saved. No settings were changed." });
      }
      return true;
    }
    if (threadId !== undefined) {
      const target = typeof threadId === "string" && /^[\w-]{1,128}$/.test(threadId)
        ? store.projectBotForTask(botId, threadId) : null;
      if (!target || (mode !== "full" && mode !== "custom") || currentMode !== mode || existing.approvalGrant) {
        respond({ ok: false, error: "Choose this dog's approval level in its settings before applying it to an existing thread" });
        return true;
      }
      if (deps.threadBusy(botId, threadId as string) ||
        deps.driverKindOf(target.modelSelection.instanceId) !== deps.driverKindOf(existing.modelSelection.instanceId)) {
        respond({ ok: false, error: "Stop this thread and use the dog's provider before applying its approval level" });
        return true;
      }
    }
    const emergencyDowngrade = existing.busy && isEmergencyApprovalDowngrade(currentMode, mode);
    const clearsPendingElevation = mode === "ask" && existing.approvalGrant !== undefined;
    if (existing.busy && !emergencyDowngrade && !clearsPendingElevation) {
      respond({ ok: false, error: "Stop this dog's turn before changing its approval level" });
      return true;
    }
    if (!deps.supportsApprovalMode(existing.modelSelection, mode)) {
      respond({
        ok: false,
        error: mode === "full"
          ? "This provider does not support Full access"
          : "Custom approval settings are available only for Codex dogs",
      });
      return true;
    }
    const updated = store.patchBot(botId, {
      approvalMode: mode,
      autoApprove: mode === "auto",
      approvalGrant: mode === "full" || mode === "custom"
        ? { requestId, mode, phase: "prepared", ...(typeof threadId === "string" ? { threadId } : {}), ...(message.allThreads === true ? { allThreads: true } : {}) }
        : undefined,
    });
    if (!updated) {
      respond({ ok: false, error: "No such bot" });
      return true;
    }
    if (emergencyDowngrade) {
      void deps.stopBotForEmergencyApprovalDowngrade(updated.id).then(
        () => respond({ ok: true, bot: deps.wireBot(store.bot(updated.id) ?? updated) }),
        (error) => respond({
          ok: false,
          error: `Approval was reset to Heel, but the active turn could not be stopped: ${
            error instanceof Error ? error.message : String(error)
          }`,
        }),
      );
      return true;
    }
    respond({ ok: true, bot: deps.wireTrustedApprovalBot(updated) });
    return true;
  };
}
