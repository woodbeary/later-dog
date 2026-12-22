import { randomUUID } from "node:crypto";
import type { DeviceApprovalCardData, DeviceApprovalEndedBy } from "../../shared/device-approval.ts";
import { isOpenDeviceApproval } from "../../shared/device-approval.ts";
import { isOpenTakeover, type TakeoverRequestCardData } from "../../shared/takeover.ts";
import type { SecretRequestCardData } from "../../shared/wire.ts";
import type { AppConfig } from "../config.ts";
import { credentialIsConfigured, VAULT_SECRET_TARGET } from "../../shared/credential-request.ts";
import type { SteerOutcome } from "../contracts.ts";
import { requestSourceForCard } from "../guarded-requests.ts";
import {
  PhoneSecretError,
  PhoneSecretSubmissionRegistry,
  assertPhoneSecretRequestMatches,
  phoneSecretOperationId,
  type PhoneSecretContext,
} from "../phone-secret.ts";
import type { BotRecord, GroupRecord, Message, Store } from "../store.ts";
import { isTurnAdmissionBlocked } from "../turn-dispatch-guard.ts";
import { deviceApprovalOutcome, deviceApprovalResumePrompt } from "./device-approval.ts";
import {
  deviceApprovalExpiredNotice,
  deviceApprovalRenewPrompt,
  deviceApprovalRenewable,
} from "./device-approval-wait.ts";
import type { HeldFollowUps } from "./held-follow-ups.ts";
import { updatesByChat } from "./parked-updates.ts";
import { steerWhileRunning } from "./queued-steer.ts";
import { steerParkedResume } from "./resume-steer.ts";
import { connectorNeedKey, SharedNeeds } from "./shared-needs.ts";
import { steerWords } from "./steer-images.ts";
import { finishTakeover, takeoverResumePrompt, type TakeoverCards, type TakeoverWait } from "./takeover.ts";
import { heldTakeoverCards, takeoversToHandBack } from "./takeover-hand-back.ts";

export type ConnectorResumeEntry = {
  botId: string;
  threadId: string;
  resumeKey: string;
  labels: string[];
};

export type ComputerResumeEntry = {
  botId: string;
  threadId: string;
  resource: string;
  generation: string;
  afterMessageId?: string;
};

export type SecretResumeEntry = {
  botId: string;
  threadId: string;
  messageId: string;
  label: string;
  outcome: "provided" | "dismissed";
  vaultName?: string;
};

export type TakeoverResumeEntry = TakeoverWait & { prompt: string };

export interface CardResumesGroupOperation {
  cancelled: boolean;
}

export interface CardResumesDeps {
  store: Pick<
    Store,
    "bot" | "bots" | "groups" | "tasks" | "groupByThread" | "messagesFor" | "activePath" | "appendMessage" | "patchMessage"
  >;
  cfg: AppConfig;
  connectorThread(botId: string, threadId: string): { bot: BotRecord; group: GroupRecord | undefined } | null;
  threadBusy(botId: string, threadId: string): boolean;
  canAdmitDirectTurn(botId: string, threadId: string): boolean;
  runningTurnAdapter(bot: BotRecord, threadId: string): {
    capabilities: { queueing?: boolean };
    steer?: (threadId: string, text: string, images?: ReturnType<typeof steerWords>["images"], onRead?: () => void) => Promise<SteerOutcome>;
  } | undefined;
  groupQueues: Map<string, Promise<void>>;
  beginGroupTurnOperation(groupId: string, threadId: string, botIds: string[]): CardResumesGroupOperation;
  finishGroupTurnOperation(groupId: string, operation: CardResumesGroupOperation): void;
  groupProviderHandshakeStarted(operation: CardResumesGroupOperation): void;
  groupProviderHandshakeSettled(operation: CardResumesGroupOperation): void;
  runGroupMemberTurn(
    groupId: string,
    threadId: string,
    botId: string,
    depth: number,
    seen: Set<string>,
    prompt: string,
    onDispatchError: (message: string) => void,
    isCancelled: () => boolean,
    onHandshakeStarted: () => void,
    onHandshakeSettled: () => void,
  ): Promise<unknown>;
  startDirectResumeTurn(
    botId: string,
    prompt: string,
    opts: { threadId: string; cardContinuation: true; requestMessageId?: string; onDispatchError: (message: string) => void },
  ): Promise<unknown>;
  activeInternalGeneration(threadId: string): string | undefined;
  turnResourceFree(resource: string): boolean;
  vaultStore: {
    available: boolean;
    secrets(): Array<{ site: string }>;
    saveSecret(name: string, value: string, by: string): unknown;
  };
  phoneSecrets: {
    provide(context: PhoneSecretContext): Promise<unknown>;
  };
  takeoverWaits: {
    settle(
      key: string,
      snapshot: { held: boolean; helpOpen: boolean },
      cards: TakeoverCards,
    ): Array<{ wait: TakeoverWait; outcome: "done" | "skipped"; step: string }>;
    remove(wait: TakeoverWait): void;
    waiting(key: string): readonly TakeoverWait[];
  };
  controlNotes: {
    drop(threadId: string): void;
  };
  computerControl: {
    leased(key: string): boolean;
    snapshot(key: string): { held: boolean; helpReason: string | null };
    release(key: string): unknown;
    dismissHelp(key: string): unknown;
  };
  deviceApprovals: {
    remove(wait: { threadId: string; messageId: string }): void;
    waitingIn(threadId: string): Array<{ botId: string; messageId: string; check?: unknown; pid?: unknown }>;
  };
  announceHelpersChanged(threadId: string): void;
  notifyTakeover(bot: BotRecord, threadId: string, detail: string, group?: { id: string; name: string }): void;
}

export function phoneSecretSubmissionKey(threadId: string, messageId: string, requestKey: string): string {
  return `${threadId}:${messageId}:${requestKey}`;
}

export function credentialDesktopHandoff(label: string): string {
  return `Securely provide the ${label} from later.dog on your phone or computer. It is never added to chat.`;
}

export function vaultCardHandoff(label: string): string {
  return `Securely provide the ${label} from later.dog on your phone or computer. It goes to your vault and is never added to chat.`;
}

export interface CardResumes {
  credentialNeeds: SharedNeeds;
  connectorNeeds: SharedNeeds;
  phoneSecretSubmissions: PhoneSecretSubmissionRegistry;
  takeoverCards: TakeoverCards;
  steerNoteIntoTurn(botId: string, threadId: string, prompt: string, onRead: () => void): Promise<SteerOutcome> | null;
  connectorMessage(botId: string, threadId: string, messageId: string): Message | null;
  connectorCards(threadId: string, resumeKey: string): Message[];
  maybeResumeConnectors(botId: string, threadId: string, resumeKey: string): boolean;
  drainConnectorResumes(): void;
  registerComputerResume(entry: ComputerResumeEntry): void;
  drainComputerResumes(): void;
  hasComputerResume(threadId: string): boolean;
  deleteComputerResume(threadId: string): boolean;
  hasAnyComputerResumes(): boolean;
  claimPhoneSecretBotDeletion(botId: string): (() => void) | null;
  secretCardSaved(secret: SecretRequestCardData): boolean;
  saveVaultCard(botId: string, threadId: string, messageId: string, value: string): { status: number; body: Record<string, unknown> };
  askForVaultSecret(input: { name: string; label: string; reason: string; senderId: string; threadId: string }): { text: string } | { error: string; status: number };
  secretMessage(botId: string, threadId: string, messageId: string): Message | null;
  currentSecretState(botId: string, threadId: string, messageId: string): { provided: boolean; resumed: boolean } | null;
  dismissSecretCard(botId: string, threadId: string, messageId: string): boolean;
  resumeSecretCard(botId: string, threadId: string, messageId: string, outcome: SecretResumeEntry["outcome"]): boolean;
  provideSecretFromPhone(context: PhoneSecretContext, authenticatedDeviceId: string): Promise<{ provided: boolean; resumed: boolean }>;
  drainSecretResumes(): void;
  takeoverMessage(wait: TakeoverWait): Message | null;
  settleTakeoverWaits(key: string, snapshot: { held: boolean; helpReason: string | null }): void;
  endTakeover(wait: TakeoverWait, outcome: "done" | "skipped" | "replied", controlKey: string): TakeoverRequestCardData | null;
  deviceApprovalMessage(botId: string, threadId: string, messageId: string): Message | null;
  endDeviceApproval(botId: string, threadId: string, messageId: string, endedBy: DeviceApprovalEndedBy): DeviceApprovalCardData | null;
  renewDeviceApproval(botId: string, threadId: string, messageId: string): DeviceApprovalCardData | null;
  answerDeviceApprovalsByTyping(threadId: string): void;
  handBackTakeovers(bot: BotRecord, controlKey: string): number;
  answerTakeoverByTyping(botId: string, threadId: string): void;
  dispatchTakeoverResume(entry: TakeoverResumeEntry): void;
  drainTakeoverResumes(): void;
  drainAll(): void;
  heldFollowUps(): HeldFollowUps;
  parkHeldFollowUps(held: HeldFollowUps): void;
}

export function createCardResumes(deps: CardResumesDeps): CardResumes {
  const { store, cfg } = deps;
  const pendingConnectorResumes = new Map<string, ConnectorResumeEntry>();
  const pendingComputerResumes = new Map<string, ComputerResumeEntry>();
  const pendingSecretResumes = new Map<string, SecretResumeEntry>();
  const pendingTakeoverResumes = new Map<string, TakeoverResumeEntry>();
  const credentialNeeds = new SharedNeeds();
  const connectorNeeds = new SharedNeeds();
  const phoneSecretSubmissions = new PhoneSecretSubmissionRegistry();

  function steerNoteIntoTurn(botId: string, threadId: string, prompt: string, onRead: () => void): Promise<SteerOutcome> | null {
    const bot = store.bot(botId);
    if (!bot || store.groupByThread(threadId) || !deps.threadBusy(botId, threadId)) return null;
    const adapter = deps.runningTurnAdapter(bot, threadId);
    if (!adapter?.capabilities.queueing || !adapter.steer) return null;
    const words = steerWords(prompt);
    return steerWhileRunning(() => adapter.steer!(threadId, words.text, words.images, onRead), () => deps.threadBusy(botId, threadId));
  }

  function steerResumeIntoTurn<Entry extends { botId: string; threadId: string }>(
    parked: Map<string, Entry>,
    key: string,
    entry: Entry,
    prompt: string,
  ): void {
    const bot = store.bot(entry.botId);
    if (!bot || store.groupByThread(entry.threadId) || !deps.threadBusy(entry.botId, entry.threadId)) return;
    const adapter = deps.runningTurnAdapter(bot, entry.threadId);
    if (!adapter?.capabilities.queueing || !adapter.steer) return;
    const words = steerWords(prompt);
    void steerParkedResume(parked, key, entry, {
      steer: (onRead) => adapter.steer!(entry.threadId, words.text, words.images, onRead),
      running: () => deps.threadBusy(entry.botId, entry.threadId),
    });
  }

  function dispatchTurnResume(input: {
    botId: string;
    threadId: string;
    prompt: string;
    requestMessageId?: string;
    checkAdmission: boolean;
    park: () => void;
    steerOnBlock?: () => void;
    onFailed: (error: string) => void;
  }): void {
    const owner = deps.connectorThread(input.botId, input.threadId);
    if (!owner) return;
    if (input.checkAdmission && !deps.canAdmitDirectTurn(input.botId, input.threadId)) {
      input.park();
      input.steerOnBlock?.();
      return;
    }
    if (owner.group) {
      const groupId = owner.group.id;
      const operation = deps.beginGroupTurnOperation(groupId, input.threadId, [input.botId]);
      const previous = deps.groupQueues.get(groupId) ?? Promise.resolve();
      const next = previous.then(async () => {
        if (operation.cancelled) return;
        const current = deps.connectorThread(input.botId, input.threadId);
        if (!current?.group) return;
        if (current.bot.busy) {
          input.park();
          return;
        }
        await deps.runGroupMemberTurn(
          current.group.id,
          input.threadId,
          input.botId,
          0,
          new Set(),
          input.prompt,
          input.onFailed,
          () => operation.cancelled,
          () => deps.groupProviderHandshakeStarted(operation),
          () => deps.groupProviderHandshakeSettled(operation),
        );
      });
      const tracked = next.finally(() => deps.finishGroupTurnOperation(groupId, operation));
      deps.groupQueues.set(
        groupId,
        tracked.catch((error) => {
          input.onFailed(error instanceof Error ? error.message : String(error));
        }),
      );
      return;
    }
    void deps.startDirectResumeTurn(input.botId, input.prompt, {
      threadId: input.threadId,
      cardContinuation: true,
      ...(input.requestMessageId ? { requestMessageId: input.requestMessageId } : {}),
      onDispatchError: input.onFailed,
    }).catch((error) => {
      if (isTurnAdmissionBlocked(error)) input.park();
      else input.onFailed(error instanceof Error ? error.message : String(error));
    });
  }

  function connectorMessage(botId: string, threadId: string, messageId: string) {
    if (!deps.connectorThread(botId, threadId)) return null;
    const message = store.messagesFor(threadId).find((candidate) => candidate.id === messageId);
    return message?.kind === "connector" && message.connector ? message : null;
  }

  function connectorCards(threadId: string, resumeKey: string) {
    return store.messagesFor(threadId).filter(
      (message) => message.kind === "connector" && message.connector?.resumeKey === resumeKey,
    );
  }

  function markConnectorResumeFailed(threadId: string, resumeKey: string, error: string) {
    for (const message of connectorCards(threadId, resumeKey)) {
      if (!message.connector) continue;
      store.patchMessage(threadId, message.id, {
        connector: { ...message.connector, resumed: false, error: error.slice(0, 180) },
      });
    }
  }

  function dispatchConnectorResume(entry: ConnectorResumeEntry) {
    const names = entry.labels.join(", ");
    const prompt = `later.dog connection update: the person securely connected ${names}. Continue the task that paused for this connection. Do not ask them to connect it again.`;
    const key = `${entry.threadId}:${entry.resumeKey}`;
    dispatchTurnResume({
      botId: entry.botId,
      threadId: entry.threadId,
      prompt,
      checkAdmission: true,
      park: () => { pendingConnectorResumes.set(key, entry); },
      steerOnBlock: () => steerResumeIntoTurn(pendingConnectorResumes, key, entry, prompt),
      onFailed: (message) => markConnectorResumeFailed(entry.threadId, entry.resumeKey, message),
    });
  }

  function maybeResumeConnectors(botId: string, threadId: string, resumeKey: string) {
    const cards = connectorCards(threadId, resumeKey);
    if (!cards.length || cards.some((message) => message.connector?.dismissed || message.connector?.status !== "connected")) return false;
    if (cards.every((message) => message.connector?.resumed)) return true;
    const labels = cards.map((message) => message.connector!.label);
    for (const message of cards) {
      store.patchMessage(threadId, message.id, { connector: { ...message.connector!, resumed: true, error: undefined } });
    }
    dispatchConnectorResume({ botId, threadId, resumeKey, labels });
    for (const message of cards) {
      for (const waiter of connectorNeeds.settled(connectorNeedKey(message.connector!), threadId, message.id)) {
        dispatchConnectorResume({ botId: waiter.botId, threadId: waiter.threadId, resumeKey: waiter.ref, labels: [message.connector!.label] });
      }
    }
    return true;
  }

  function drainConnectorResumes() {
    for (const [key, entry] of pendingConnectorResumes) {
      if (!deps.canAdmitDirectTurn(entry.botId, entry.threadId)) continue;
      pendingConnectorResumes.delete(key);
      dispatchConnectorResume(entry);
    }
  }

  function registerComputerResume(entry: ComputerResumeEntry): void {
    pendingComputerResumes.set(entry.threadId, entry);
    queueMicrotask(drainComputerResumes);
  }

  function markComputerResumeFailed(entry: ComputerResumeEntry, message: string): void {
    const owner = deps.connectorThread(entry.botId, entry.threadId);
    if (!owner) return;
    store.appendMessage(entry.threadId, {
      role: "bot", kind: "activity",
      ...(owner.group ? { from: { botId: owner.bot.id, name: owner.bot.name, color: owner.bot.color } } : {}),
      tool: { name: `Parked turn could not continue: ${message.slice(0, 160)}`, ok: false },
    });
  }

  function dispatchComputerResume(entry: ComputerResumeEntry): void {
    const prompt = "later.dog computer update: the computer this conversation waited for is free again. Continue the task that parked waiting for it.";
    dispatchTurnResume({
      botId: entry.botId,
      threadId: entry.threadId,
      prompt,
      checkAdmission: false,
      park: () => { pendingComputerResumes.set(entry.threadId, entry); },
      onFailed: (message) => markComputerResumeFailed(entry, message),
    });
  }

  function drainComputerResumes(): void {
    for (const [key, entry] of pendingComputerResumes) {
      if (!deps.connectorThread(entry.botId, entry.threadId)) {
        pendingComputerResumes.delete(key);
        continue;
      }
      const latestUser = store.activePath(entry.threadId).findLast((message) => message.role === "user")?.id;
      if (entry.afterMessageId !== undefined && latestUser !== entry.afterMessageId) {
        pendingComputerResumes.delete(key);
        continue;
      }
      const activeGeneration = deps.activeInternalGeneration(entry.threadId);
      if (activeGeneration !== undefined && activeGeneration !== entry.generation) {
        pendingComputerResumes.delete(key);
        continue;
      }
      if (deps.threadBusy(entry.botId, entry.threadId)) continue;
      if (!deps.turnResourceFree(entry.resource)) continue;
      pendingComputerResumes.delete(key);
      dispatchComputerResume(entry);
    }
  }

  function claimPhoneSecretBotDeletion(botId: string): (() => void) | null {
    const scopes = [
      { botId },
      ...store.groups
        .filter((group) => group.memberIds.includes(botId))
        .map((group) => ({ groupId: group.id })),
    ];
    const releases: Array<() => void> = [];
    for (const scope of scopes) {
      const release = phoneSecretSubmissions.claimMutation(scope);
      if (!release) {
        for (const undo of releases.reverse()) undo();
        return null;
      }
      releases.push(release);
    }
    return () => {
      for (const release of releases.reverse()) release();
    };
  }

  function secretCardSaved(secret: SecretRequestCardData): boolean {
    if (secret.target !== VAULT_SECRET_TARGET) return credentialIsConfigured(cfg, secret.target);
    const name = secret.vaultName;
    return Boolean(name && deps.vaultStore.secrets().some((item) => item.site === name));
  }

  function secretMessage(botId: string, threadId: string, messageId: string): Message | null {
    const owner = deps.connectorThread(botId, threadId);
    if (!owner) return null;
    const message = store.activePath(threadId).find((candidate) => candidate.id === messageId);
    if (owner.group && message?.from?.botId !== botId) return null;
    return message?.kind === "secret" && message.secret ? message : null;
  }

  function currentSecretState(botId: string, threadId: string, messageId: string) {
    const message = secretMessage(botId, threadId, messageId);
    if (!message?.secret) return null;
    return {
      provided: message.secret.provided === true,
      resumed: message.secret.resumed === true,
    };
  }

  function markSecretResumeFailed(threadId: string, messageId: string, error: string) {
    const message = store.messagesFor(threadId).find((candidate) => candidate.id === messageId);
    if (!message?.secret) return;
    store.patchMessage(threadId, message.id, {
      secret: { ...message.secret, resumed: false, error: error.slice(0, 180) },
    });
  }

  function dispatchSecretResume(entry: SecretResumeEntry) {
    const prompt =
      entry.outcome === "provided"
        ? `later.dog credential update: the person securely provided ${entry.label}.${entry.vaultName ? ` It is in the vault as ${entry.vaultName}: hand it to a command by that name with the vault field of your command tools.` : ""} Continue the task that paused for it. You do not receive the secret and must not ask them to paste it into chat.`
        : `later.dog credential update: the person declined to provide ${entry.label}. Continue without it if possible, or briefly explain the limitation. Do not ask them to paste it into chat.`;
    const key = `${entry.threadId}:${entry.messageId}`;
    dispatchTurnResume({
      botId: entry.botId,
      threadId: entry.threadId,
      prompt,
      checkAdmission: true,
      park: () => { pendingSecretResumes.set(key, entry); },
      steerOnBlock: () => steerResumeIntoTurn(pendingSecretResumes, key, entry, prompt),
      onFailed: (message) => markSecretResumeFailed(entry.threadId, entry.messageId, message),
    });
  }

  function resumeSecretCard(botId: string, threadId: string, messageId: string, outcome: SecretResumeEntry["outcome"]) {
    const message = secretMessage(botId, threadId, messageId);
    if (!message?.secret) return false;
    if (message.secret.resumed) return true;
    store.patchMessage(threadId, message.id, {
      secret: {
        ...message.secret,
        provided: outcome === "provided" ? true : message.secret.provided,
        dismissed: outcome === "dismissed" ? true : message.secret.dismissed,
        resumed: true,
        error: undefined,
      },
    });
    dispatchSecretResume({ botId, threadId, messageId, label: message.secret.label, outcome, ...(message.secret.vaultName ? { vaultName: message.secret.vaultName } : {}) });
    for (const waiter of credentialNeeds.settled(message.secret.target, threadId, message.id)) {
      dispatchSecretResume({ botId: waiter.botId, threadId: waiter.threadId, messageId: waiter.ref, label: message.secret.label, outcome });
    }
    return true;
  }

  function saveVaultCard(botId: string, threadId: string, messageId: string, value: string): { status: number; body: Record<string, unknown> } {
    const message = secretMessage(botId, threadId, messageId);
    const secret = message?.secret;
    if (!message || !secret || secret.target !== VAULT_SECRET_TARGET || !secret.vaultName) return { status: 404, body: { error: "no such vault request" } };
    if (secret.dismissed) return { status: 409, body: { error: "this request was dismissed" } };
    if (secret.superseded) return { status: 409, body: { error: "this request was replaced by a newer one" } };
    if (!value) return { status: 400, body: { error: "Paste the value first." } };
    if (!secret.provided) {
      try {
        deps.vaultStore.saveSecret(secret.vaultName, value, store.bot(botId)?.name ?? "a dog");
      } catch (error) {
        return { status: 409, body: { error: error instanceof Error ? error.message : String(error) } };
      }
    }
    if (!resumeSecretCard(botId, threadId, message.id, "provided")) return { status: 409, body: { error: "this request is no longer available" } };
    const state = currentSecretState(botId, threadId, message.id);
    return state ? { status: 200, body: state } : { status: 409, body: { error: "this request is no longer available" } };
  }

  function askForVaultSecret(input: { name: string; label: string; reason: string; senderId: string; threadId: string }): { text: string } | { error: string; status: number } {
    const from = store.bot(input.senderId);
    const owner = from ? deps.connectorThread(from.id, input.threadId) : null;
    if (!from || !owner) return { error: "source conversation does not belong to sender", status: 403 };
    if (!deps.vaultStore.available) return { error: "The vault is part of later.dog Cloud, and this later.dog has none. Tell the person in one line what the key is for and that saving it needs later.dog Cloud; never ask them to paste it into chat.", status: 409 };
    const message = store.appendMessage(input.threadId, {
      role: "bot",
      kind: "secret",
      text: vaultCardHandoff(input.label),
      ...(owner.group ? { from: { botId: from.id, name: from.name, color: from.color } } : {}),
      secret: {
        target: VAULT_SECRET_TARGET,
        vaultName: input.name,
        label: input.label,
        description: `${input.reason || `${from.name} needs it to carry on.`} It is saved in your vault as ${input.name}; ${from.name} can use it but never read it back.`,
        placeholder: "Paste it here",
        helpUrl: "",
        requestKey: randomUUID(),
      },
    });
    for (const prior of store.activePath(input.threadId)) {
      if (prior.id === message.id || prior.kind !== "secret" || !prior.secret) continue;
      if (prior.secret.target !== VAULT_SECRET_TARGET || prior.secret.vaultName !== input.name) continue;
      if (prior.secret.provided || prior.secret.dismissed || prior.secret.superseded) continue;
      store.patchMessage(input.threadId, prior.id, { secret: { ...prior.secret, superseded: true } });
    }
    return { text: `A sealed card asking for the ${input.label} is showing; it saves as ${input.name}. End your turn now: later.dog wakes you when they save it or decline.` };
  }

  function dismissSecretCard(botId: string, threadId: string, messageId: string): boolean {
    const message = secretMessage(botId, threadId, messageId);
    if (!message?.secret || message.secret.superseded) return false;
    if (phoneSecretSubmissions.has(phoneSecretSubmissionKey(threadId, message.id, message.secret.requestKey))) return false;
    return resumeSecretCard(botId, threadId, message.id, "dismissed");
  }

  async function provideSecretFromPhone(
    context: PhoneSecretContext,
    authenticatedDeviceId: string,
  ): Promise<{ provided: boolean; resumed: boolean }> {
    const owner = deps.connectorThread(context.botId, context.threadId);
    const message = secretMessage(context.botId, context.threadId, context.messageId);
    if (!owner || !message?.secret) throw new PhoneSecretError("No such credential request", 404);
    if (message.secret.dismissed) throw new PhoneSecretError("This credential request was dismissed", 409);
    if (message.secret.superseded) throw new PhoneSecretError("This credential request was superseded by a newer one", 409);
    assertPhoneSecretRequestMatches(context, authenticatedDeviceId, {
      target: message.secret.target,
      requestKey: message.secret.requestKey,
    });
    const operationId = phoneSecretOperationId(context);
    if (message.secret.phoneOperationId && message.secret.phoneOperationId !== operationId) {
      throw new PhoneSecretError(
        "This credential request was already completed by another submission",
        409,
      );
    }
    if (message.secret.phoneOperationId === operationId && !message.secret.provided) {
      if (!secretCardSaved(message.secret)) {
        throw new PhoneSecretError(`${message.secret.label} is no longer configured`, 409);
      }
      if (!resumeSecretCard(context.botId, context.threadId, context.messageId, "provided")) {
        throw new PhoneSecretError("This credential request is no longer available", 409);
      }
      const recovered = currentSecretState(context.botId, context.threadId, context.messageId);
      if (!recovered) throw new PhoneSecretError("This credential request is no longer available", 409);
      return recovered;
    }
    if (message.secret.provided) {
      if (message.secret.phoneOperationId !== operationId) {
        throw new PhoneSecretError(
          "This credential request was already completed by another submission",
          409,
        );
      }
      if (!secretCardSaved(message.secret)) {
        throw new PhoneSecretError(`${message.secret.label} is no longer configured`, 409);
      }
      if (!message.secret.resumed && !resumeSecretCard(
        context.botId,
        context.threadId,
        context.messageId,
        "provided",
      )) {
        throw new PhoneSecretError("This credential request is no longer available", 409);
      }
      const recovered = currentSecretState(context.botId, context.threadId, context.messageId);
      if (!recovered) throw new PhoneSecretError("This credential request is no longer available", 409);
      return recovered;
    }

    const submissionKey = phoneSecretSubmissionKey(context.threadId, context.messageId, context.requestKey);
    await phoneSecretSubmissions.run({
      cardKey: submissionKey,
      botId: context.botId,
      threadId: context.threadId,
      ...(owner.group ? { groupId: owner.group.id } : {}),
    }, operationId, async () => {
      await deps.phoneSecrets.provide(context);
      const current = secretMessage(context.botId, context.threadId, context.messageId);
      if (!current?.secret || current.secret.requestKey !== context.requestKey) {
        throw new PhoneSecretError("This credential request is no longer available", 409);
      }
      if (current.secret.dismissed) {
        throw new PhoneSecretError("This credential request was dismissed", 409);
      }
      if (current.secret.superseded) {
        throw new PhoneSecretError("This credential request was superseded by a newer one", 409);
      }
      if (!secretCardSaved(current.secret)) {
        throw new PhoneSecretError(`${current.secret.label} was not saved yet`, 409);
      }
      store.patchMessage(context.threadId, current.id, {
        secret: { ...current.secret, phoneOperationId: operationId },
      });
      if (!resumeSecretCard(context.botId, context.threadId, context.messageId, "provided")) {
        throw new PhoneSecretError("This credential request is no longer available", 409);
      }
    });
    const settled = currentSecretState(context.botId, context.threadId, context.messageId);
    if (!settled) throw new PhoneSecretError("This credential request is no longer available", 409);
    return settled;
  }

  function drainSecretResumes() {
    for (const [key, entry] of pendingSecretResumes) {
      if (!deps.canAdmitDirectTurn(entry.botId, entry.threadId)) continue;
      pendingSecretResumes.delete(key);
      dispatchSecretResume(entry);
    }
  }

  function takeoverMessage(wait: TakeoverWait): Message | null {
    const owner = deps.connectorThread(wait.botId, wait.threadId);
    if (!owner) return null;
    const message = store.activePath(wait.threadId).find((candidate) => candidate.id === wait.messageId);
    if (owner.group && message?.from?.botId !== wait.botId) return null;
    return message?.kind === "options" && message.card?.takeoverRequest ? message : null;
  }

  const takeoverCards: TakeoverCards = {
    read: (wait) => takeoverMessage(wait)?.card?.takeoverRequest ?? null,
    write: (wait, next) => {
      const message = takeoverMessage(wait);
      if (message?.card) store.patchMessage(wait.threadId, message.id, { card: { ...message.card, takeoverRequest: next } });
    },
  };

  function markTakeoverResumeFailed(entry: TakeoverWait, error: string): void {
    const owner = deps.connectorThread(entry.botId, entry.threadId);
    if (!owner) return;
    store.appendMessage(entry.threadId, {
      role: "bot", kind: "activity",
      ...(owner.group ? { from: { botId: owner.bot.id, name: owner.bot.name, color: owner.bot.color } } : {}),
      tool: { name: `Could not pick the task back up: ${error.slice(0, 160)}`, ok: false },
    });
  }

  function dispatchTakeoverResume(entry: TakeoverResumeEntry): void {
    const key = `${entry.threadId}:${entry.messageId}`;
    const requestMessageId = requestSourceForCard(store.messagesFor(entry.threadId), entry.messageId);
    dispatchTurnResume({
      botId: entry.botId,
      threadId: entry.threadId,
      prompt: entry.prompt,
      requestMessageId,
      checkAdmission: true,
      park: () => { pendingTakeoverResumes.set(key, entry); },
      steerOnBlock: () => steerResumeIntoTurn(pendingTakeoverResumes, key, entry, entry.prompt),
      onFailed: (message) => markTakeoverResumeFailed(entry, message),
    });
  }

  function settleTakeoverWaits(key: string, snapshot: { held: boolean; helpReason: string | null }): void {
    for (const settled of deps.takeoverWaits.settle(key, { held: snapshot.held, helpOpen: snapshot.helpReason !== null }, takeoverCards)) {
      queueMicrotask(() => dispatchTakeoverResume({ ...settled.wait, prompt: takeoverResumePrompt(settled.outcome, settled.step) }));
    }
  }

  function endTakeover(wait: TakeoverWait, outcome: "done" | "skipped" | "replied", controlKey: string): TakeoverRequestCardData | null {
    deps.controlNotes.drop(wait.threadId);
    const card = takeoverCards.read(wait);
    const next = card && finishTakeover(card, outcome, { leased: deps.computerControl.leased(controlKey) });
    if (!card || !next) return null;
    takeoverCards.write(wait, next);
    deps.takeoverWaits.remove(wait);
    const control = deps.computerControl.snapshot(controlKey);
    if (control.held) deps.computerControl.release(controlKey);
    else if (control.helpReason !== null) deps.computerControl.dismissHelp(controlKey);
    if (outcome !== "replied") dispatchTakeoverResume({ ...wait, prompt: takeoverResumePrompt(outcome, card.step) });
    return next;
  }

  function deviceApprovalMessage(botId: string, threadId: string, messageId: string): Message | null {
    const owner = deps.connectorThread(botId, threadId);
    if (!owner) return null;
    const message = store.activePath(threadId).find((candidate) => candidate.id === messageId);
    if (owner.group && message?.from?.botId !== botId) return null;
    return message?.kind === "options" && message.card?.deviceApproval ? message : null;
  }

  function noticeDeviceApprovalExpired(botId: string, threadId: string, card: DeviceApprovalCardData): void {
    const owner = deps.connectorThread(botId, threadId);
    if (!owner) return;
    deps.announceHelpersChanged(threadId);
    deps.notifyTakeover(
      owner.bot,
      threadId,
      deviceApprovalExpiredNotice(card),
      owner.group ? { id: owner.group.id, name: owner.group.name } : undefined,
    );
  }

  function endDeviceApproval(botId: string, threadId: string, messageId: string, endedBy: DeviceApprovalEndedBy): DeviceApprovalCardData | null {
    deps.deviceApprovals.remove({ threadId, messageId });
    const message = deviceApprovalMessage(botId, threadId, messageId);
    const card = message?.card?.deviceApproval;
    if (!message?.card || !card || !isOpenDeviceApproval(card)) return null;
    const next: DeviceApprovalCardData = { ...card, status: deviceApprovalOutcome(endedBy), endedBy, ...(endedBy === "expiry" ? { renew: "offered" as const } : {}) };
    store.patchMessage(threadId, message.id, { card: { ...message.card, deviceApproval: next } });
    if (endedBy === "expiry") noticeDeviceApprovalExpired(botId, threadId, next);
    else if (endedBy !== "reply" && endedBy !== "replaced") {
      dispatchTakeoverResume({ botId, threadId, messageId, prompt: deviceApprovalResumePrompt(card, endedBy) });
    }
    return next;
  }

  function renewDeviceApproval(botId: string, threadId: string, messageId: string): DeviceApprovalCardData | null {
    const message = deviceApprovalMessage(botId, threadId, messageId);
    const card = message?.card?.deviceApproval;
    if (!message?.card || !card || !deviceApprovalRenewable(card)) return null;
    const next: DeviceApprovalCardData = { ...card, renew: "asked" };
    store.patchMessage(threadId, message.id, { card: { ...message.card, deviceApproval: next } });
    deps.announceHelpersChanged(threadId);
    dispatchTakeoverResume({ botId, threadId, messageId, prompt: deviceApprovalRenewPrompt(card) });
    return next;
  }

  function answerDeviceApprovalsByTyping(threadId: string): void {
    for (const wait of deps.deviceApprovals.waitingIn(threadId)) {
      if (wait.check || wait.pid) continue;
      endDeviceApproval(wait.botId, threadId, wait.messageId, "reply");
    }
  }

  function handBackTakeovers(bot: BotRecord, controlKey: string): number {
    const threads = [...new Set([bot.threadId, ...store.tasks(bot.id).map((task) => task.threadId)])]
      .map((threadId) => ({ threadId, messages: store.activePath(threadId) }));
    const ending = takeoversToHandBack(deps.takeoverWaits.waiting(controlKey), heldTakeoverCards(bot.id, threads), takeoverCards.read);
    for (const wait of ending) endTakeover(wait, "done", controlKey);
    return ending.length;
  }

  function answerTakeoverByTyping(botId: string, threadId: string): void {
    const bot = store.bot(botId);
    if (!bot) return;
    for (const message of store.activePath(threadId)) {
      const request = message.kind === "options" ? message.card?.takeoverRequest : undefined;
      if (!request || !isOpenTakeover(request.status)) continue;
      endTakeover({ botId: message.from?.botId ?? botId, threadId, messageId: message.id }, "replied", (store.bot(message.from?.botId ?? botId) ?? bot).id);
    }
  }

  function drainTakeoverResumes(): void {
    for (const [key, entry] of pendingTakeoverResumes) {
      if (!deps.connectorThread(entry.botId, entry.threadId)) pendingTakeoverResumes.delete(key);
    }
    for (const { keys, entry } of updatesByChat(pendingTakeoverResumes)) {
      if (!deps.canAdmitDirectTurn(entry.botId, entry.threadId)) continue;
      for (const key of keys) pendingTakeoverResumes.delete(key);
      dispatchTakeoverResume(entry);
    }
  }

  function heldFollowUps(): HeldFollowUps {
    const idle = <Entry extends { botId: string; threadId: string }>(parked: Map<string, Entry>) =>
      [...parked.values()].filter((entry) => !deps.threadBusy(entry.botId, entry.threadId));
    return { connector: idle(pendingConnectorResumes), secret: idle(pendingSecretResumes), takeover: idle(pendingTakeoverResumes) };
  }

  function parkHeldFollowUps(held: HeldFollowUps): void {
    for (const entry of held.connector) pendingConnectorResumes.set(`${entry.threadId}:${entry.resumeKey}`, entry);
    for (const entry of held.secret) pendingSecretResumes.set(`${entry.threadId}:${entry.messageId}`, entry);
    for (const entry of held.takeover) pendingTakeoverResumes.set(`${entry.threadId}:${entry.messageId}`, entry);
  }

  function drainAll(): void {
    drainConnectorResumes();
    drainComputerResumes();
    drainSecretResumes();
    drainTakeoverResumes();
  }

  return {
    credentialNeeds,
    connectorNeeds,
    phoneSecretSubmissions,
    takeoverCards,
    steerNoteIntoTurn,
    connectorMessage,
    connectorCards,
    maybeResumeConnectors,
    drainConnectorResumes,
    registerComputerResume,
    drainComputerResumes,
    hasComputerResume: (threadId: string) => pendingComputerResumes.has(threadId),
    deleteComputerResume: (threadId: string) => pendingComputerResumes.delete(threadId),
    hasAnyComputerResumes: () => pendingComputerResumes.size > 0,
    claimPhoneSecretBotDeletion,
    secretCardSaved,
    saveVaultCard,
    askForVaultSecret,
    secretMessage,
    currentSecretState,
    dismissSecretCard,
    resumeSecretCard,
    provideSecretFromPhone,
    drainSecretResumes,
    takeoverMessage,
    settleTakeoverWaits,
    endTakeover,
    deviceApprovalMessage,
    endDeviceApproval,
    renewDeviceApproval,
    answerDeviceApprovalsByTyping,
    handBackTakeovers,
    answerTakeoverByTyping,
    dispatchTakeoverResume,
    drainTakeoverResumes,
    drainAll,
    heldFollowUps,
    parkHeldFollowUps,
  };
}
