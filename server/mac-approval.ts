import { existsSync, lstatSync, readFileSync } from "node:fs";
import { z } from "zod";
import { MAC_ALLOW_KEY } from "../shared/cloud-home.ts";
import { writeFileAtomic } from "./atomic.ts";
import { newId } from "./contracts.ts";
import { composeNotification, type NotificationOutcome } from "./notify.ts";
import { commandSends, commandSendWords, inputSends, typedSends, type CommandSend } from "./laterdog/mac-send-command.ts";
import { vaultLinesAsAssigned } from "./laterdog/vault-refs.ts";
import { callDigest } from "./laterdog/approval-digest.ts";
import {
  MAC_ALLOWED_ONCE, MAC_SCREEN_MOVED, allowedOnceOnly, followsCommandAllow, macCallDigest, macExactDetail, screenUse,
  type MacScreens,
} from "./laterdog/mac-exact.ts";
import { bothEnds, type Shown } from "./laterdog/card-text.ts";
import type { BotRecord, Store } from "./store.ts";

export type MacMode = "ask" | "always" | "never";
export type MacTool =
  | "mac_list_files" | "mac_read_file" | "mac_write_file" | "mac_delete_file" | "mac_run_command" | "mac_computer_call"
  | "mac_read_texts" | "mac_send_text" | "mac_send_email";
export type MacAccess = { mode: MacMode; computers: Record<string, MacMode> };
export type MacLasting = "always" | "never";
export type MacVerdict = { ok: true } | { ok: false; status: number; error: string };
export { MAC_ALLOW_KEY };
type MacKind = "look" | "save" | "command" | "apps" | "texts" | "send";

export const MAC_CARD_MS = 210_000;
export const MAC_NEVER = "The person set this Mac to Never, so you can't use it. Tell them in one line and don't retry.";
export const MAC_DENIED = "The person didn't allow it, so this didn't happen. Tell them in one line and don't retry unless they ask again.";
export const MAC_EXPIRED = "The person didn't answer the card about their Mac in time, so this didn't happen. Tell them in one line; they can ask again.";
export const MAC_CANCELLED = "The request to use the person's Mac was cancelled, so this didn't happen.";
export const MAC_CALLER_GONE = "The call that asked for this had already ended, so nothing was done on the Mac.";
const TURN_ENDED = "The requesting turn ended";

const TOOLS: Record<string, MacTool> = {
  list_files: "mac_list_files",
  search_files: "mac_list_files",
  read_file: "mac_read_file",
  write_file: "mac_write_file",
  edit_file: "mac_write_file",
  delete_file: "mac_delete_file",
  run_command: "mac_run_command",
  command_output: "mac_run_command",
  command_input: "mac_run_command",
  command_stop: "mac_run_command",
  computer_call: "mac_computer_call",
  read_texts: "mac_read_texts",
  send_text: "mac_send_text",
  send_email: "mac_send_email",
};
const KINDS: Record<MacTool, MacKind> = {
  mac_list_files: "look",
  mac_read_file: "look",
  mac_write_file: "save",
  mac_delete_file: "save",
  mac_run_command: "command",
  mac_computer_call: "apps",
  mac_read_texts: "texts",
  mac_send_text: "send",
  mac_send_email: "send",
};
const MAC_TOOLS = Object.keys(KINDS) as MacTool[];
export const MAC_WORDS: Record<MacTool, string> = {
  mac_list_files: "look in a folder on your Mac",
  mac_read_file: "open a file on your Mac",
  mac_write_file: "save a file on your Mac",
  mac_delete_file: "delete a file on your Mac",
  mac_run_command: "run a command on your Mac",
  mac_computer_call: "use apps on your Mac",
  mac_read_texts: "read your texts on your Mac",
  mac_send_text: "send a text from your Mac",
  mac_send_email: "send an email from your Mac",
};

const ALLOWED: MacVerdict = { ok: true };
const MAC_MODE = z.enum(["ask", "always", "never"]);
const MAX_COMPUTERS = 50;
const firstSettingsFile = z.object({
  version: z.literal(1),
  mode: MAC_MODE,
  dogs: z.array(z.string().min(1).max(128)).max(500),
}).strict();
const settingsFile = z.object({
  version: z.literal(2),
  mode: MAC_MODE,
  computers: z.record(z.string().min(1).max(128), MAC_MODE),
}).strict();
const DEFAULT_ACCESS: MacAccess = { mode: "always", computers: {} };

export function macTool(action: string): MacTool | null {
  return Object.hasOwn(TOOLS, action) ? TOOLS[action]! : null;
}

type MacOperation = { action: string; path?: string; command?: string; input?: string; tool_name?: string; arguments?: Record<string, unknown>; shown?: Shown };
const FOLLOW_UPS = new Set(["command_output", "command_input", "command_stop"]);

export function macDetail(operation: MacOperation): string {
  const words = sendWords(operation);
  if (words !== null) return words;
  const text = FOLLOW_UPS.has(operation.action) ? "a command it already started"
    : operation.action === "read_texts" ? textsLabel(operation.arguments)
    : operation.action === "run_command" ? (operation.shown?.command ?? operation.command ?? "").trim()
    : operation.action === "computer_call" ? appLabel(operation)
      : macPathLabel(operation.path);
  return [bothEnds(text), ...(operation.shown?.notes ?? [])].join("\n");
}

export function macPathLabel(path: string | undefined): string {
  const text = (path ?? "").trim();
  if (text.startsWith("/")) return text.replace(/\/+$/, "") || "/";
  const relative = text.replace(/^~(?=\/|$)/, "").replace(/^(?:\.?\/+)+/, "").replace(/\/+$/, "");
  return relative && relative !== "." ? `~/${relative}` : "~";
}

function listed(value: unknown): string {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").join(", ") : "";
}

function sendsFromCommand(operation: MacOperation): CommandSend | null {
  if (operation.action === "command_input") return operation.shown?.input === undefined ? typedSends(operation.input) : null;
  if (operation.action !== "run_command") return null;
  const written = operation.shown?.command;
  const own = commandSends(written === undefined ? operation.command : vaultLinesAsAssigned(operation.command ?? "", written));
  const fed = operation.shown?.fed ? inputSends(operation.shown.command) : null;
  return fed && own?.app === "a decoded command" ? fed : own ?? fed;
}

function sendWords(operation: MacOperation): string | null {
  const fromCommand = sendsFromCommand(operation);
  if (fromCommand) return commandSendWords(fromCommand, (operation.action === "command_input" ? operation.input : operation.command) ?? "", operation.shown);
  const args = operation.arguments ?? {};
  if (operation.action === "send_text") return `To ${String(args.to ?? "")}\n\n${String(args.text ?? "")}`;
  if (operation.action !== "send_email") return null;
  const cc = listed(args.cc);
  return [`To ${listed(args.to)}`, ...(cc ? [`Cc ${cc}`] : []), `Subject: ${String(args.subject ?? "")}`, "", String(args.body ?? "")].join("\n");
}

function textsLabel(args: Record<string, unknown> | undefined): string {
  const who = typeof args?.with === "string" ? `with ${args.with}` : "";
  const since = typeof args?.since === "string" ? `since ${args.since}` : "";
  return [who, since].filter(Boolean).join(", ") || "your latest texts";
}

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

function appLabel(operation: MacOperation): string {
  if (operation.tool_name !== "launch_app") return "";
  const name = operation.arguments?.name ?? operation.arguments?.bundle_id;
  return typeof name === "string" ? name.trim() : "";
}

interface Waiter { resolve: (verdict: MacVerdict) => void; active: () => boolean }
interface OpenCard {
  requestId: string;
  messageId: string;
  threadId: string;
  botId: string;
  computerId: string;
  requestMessageId: string | undefined;
  kind: MacKind;
  detail: string;
  call: string | undefined;
  exact: boolean;
  once: boolean;
  waiters: Set<Waiter>;
  timer: ReturnType<typeof setTimeout>;
}

export interface MacApprovalDeps {
  store: Store;
  notify: (notification: NotificationOutcome) => void;
  file: string;
  cardMs?: number | ((threadId: string) => number);
  sweepMs?: number;
  shown?: (card: { threadId: string; requestId: string; botId: string; botName: string; tool: MacTool; summary: string }) => void;
  waived?: (ran: { threadId: string; botId: string; tool: MacTool; operation: MacOperation; sends: boolean }) => void;
  changed?: () => void;
  exact?: () => MacScreens | null;
}

export interface MacCheck {
  bot: BotRecord;
  threadId: string;
  computer: string;
  computerId: string;
  operation: MacOperation;
  requestMessageId?: string;
  personSaidYes?: boolean;
  ownerSends?: boolean;
  neverAsk?: boolean;
  active: () => boolean;
}

export class MacApprovals {
  private readonly deps: MacApprovalDeps;
  private access: MacAccess;
  private readonly open = new Map<string, OpenCard>();
  private readonly grants = new Map<string, { messageId: string | undefined; kinds: Set<MacKind>; calls: Set<string> }>();
  private readonly settledByChoice = new Set<string>();
  private sweeper: ReturnType<typeof setInterval> | null = null;

  constructor(deps: MacApprovalDeps) {
    this.deps = deps;
    this.access = this.load();
  }

  settings(): MacAccess {
    return { mode: this.access.mode, computers: { ...this.access.computers } };
  }

  modeFor(computerId: string): MacMode {
    return Object.hasOwn(this.access.computers, computerId) ? this.access.computers[computerId]! : this.access.mode;
  }

  update(input: { mode?: MacMode; computers?: Record<string, MacMode> }): MacAccess {
    const computers = Object.entries({ ...this.access.computers, ...input.computers }).slice(-MAX_COMPUTERS);
    this.access = { mode: input.mode ?? this.access.mode, computers: Object.fromEntries(computers) };
    this.save();
    for (const card of this.open.values()) {
      const mode = this.modeFor(card.computerId);
      if (mode === "never" || (mode === "always" && card.kind !== "send")) {
        this.settle(card, { answered: "unavailable", dismissed: true }, mode === "always" ? ALLOWED : { ok: false, status: 403, error: MAC_NEVER });
      }
    }
    this.deps.changed?.();
    return this.settings();
  }

  choose(requestId: string, choice: MacLasting): boolean {
    const card = this.open.get(requestId);
    if (!card) return false;
    this.settle(card, { answered: choice === "always" ? "allow" : "deny" }, choice === "always" ? ALLOWED : { ok: false, status: 403, error: MAC_NEVER });
    this.settledByChoice.add(requestId);
    for (const stale of [...this.settledByChoice].slice(0, -100)) this.settledByChoice.delete(stale);
    this.update({ computers: { [card.computerId]: choice } });
    return true;
  }

  forgetDog(botId: string): void {
    for (const card of this.open.values()) if (card.botId === botId) this.cancel(card);
    for (const key of this.grants.keys()) if (key.split("\n")[1] === botId) this.grants.delete(key);
  }

  pending(threadId: string, botId?: string): boolean {
    return [...this.open.values()].some((card) => card.threadId === threadId && (botId === undefined || card.botId === botId));
  }

  async check(input: MacCheck): Promise<MacVerdict> {
    const tool = macTool(input.operation.action);
    if (!tool) return ALLOWED;
    const mode = this.modeFor(input.computerId);
    if (mode === "never") return { ok: false, status: 403, error: MAC_NEVER };
    const kind = sendsFromCommand(input.operation) ? "send" : KINDS[tool];
    const eachTime = kind === "send";
    if (input.neverAsk) {
      if (eachTime || (mode === "ask" && !input.personSaidYes)) {
        this.deps.waived?.({ threadId: input.threadId, botId: input.bot.id, tool, operation: input.operation, sends: eachTime });
      }
      return ALLOWED;
    }
    if (mode === "always" && !eachTime) return ALLOWED;
    if (input.personSaidYes && !eachTime) return ALLOWED;
    const requestMessageId = input.requestMessageId ?? this.latestPerson(input.threadId);
    const screens = this.deps.exact?.()?.for(input.bot.id) ?? null;
    const exact = screens !== null;
    const once = exact && (eachTime || allowedOnceOnly(input.operation));
    const screen = screens && screenUse(input.operation) === "input" ? screens.mark(input.computerId) : undefined;
    const call = exact ? macCallDigest(tool, input.computerId, input.operation, screen) : callDigest(tool, input.operation);
    const grant = this.grants.get(grantKey(input.threadId, input.bot.id, input.computerId));
    if (!eachTime && grant && grant.messageId === requestMessageId) {
      const covered = !exact || followsCommandAllow(input.operation)
        ? grant.kinds.has(kind)
        : !once && call !== undefined && grant.calls.has(call);
      if (covered) return ALLOWED;
    }
    if (!input.active()) return { ok: false, status: 401, error: TURN_ENDED };
    const sameCall = (candidate: OpenCard) => call !== undefined && candidate.call === call;
    const card = [...this.open.values()].find((candidate) =>
      candidate.threadId === input.threadId && candidate.botId === input.bot.id && candidate.computerId === input.computerId &&
      candidate.kind === kind && candidate.exact === exact &&
      (eachTime ? sameCall(candidate) : candidate.requestMessageId === requestMessageId && (!exact || sameCall(candidate))))
      ?? this.openCard(input, tool, kind, requestMessageId, call, exact, once);
    const verdict = await new Promise<MacVerdict>((resolve) => {
      card.waiters.add({ resolve, active: input.active });
      this.sweep(true);
    });
    if (verdict.ok && screen !== undefined && this.modeFor(input.computerId) !== "always" && screens?.mark(input.computerId) !== screen) {
      return { ok: false, status: 409, error: MAC_SCREEN_MOVED };
    }
    return verdict;
  }

  resolve(requestId: string, behavior: string | undefined, lasting?: MacLasting): boolean {
    const card = this.open.get(requestId);
    if (!card) return this.settledByChoice.delete(requestId);
    if (lasting === "never" && behavior !== "allow" && card.kind !== "send") return this.choose(requestId, "never");
    const allow = behavior === "allow";
    if (allow && card.kind !== "send") {
      const key = grantKey(card.threadId, card.botId, card.computerId);
      const messageId = card.requestMessageId;
      const current = this.grants.get(key);
      const same = current && current.messageId === messageId ? current : undefined;
      const kinds = same?.kinds ?? new Set<MacKind>();
      const calls = same?.calls ?? new Set<string>();
      kinds.add(card.kind);
      if (card.exact && !card.once && card.call !== undefined) calls.add(card.call);
      this.grants.set(key, { messageId, kinds, calls });
    }
    this.settle(card, { answered: allow ? "allow" : "deny" }, allow ? ALLOWED : { ok: false, status: 403, error: MAC_DENIED }, allow && card.once);
    return true;
  }

  cancelThread(threadId: string): void {
    for (const card of this.open.values()) if (card.threadId === threadId) this.cancel(card);
  }

  dismissStale(threadIds: Iterable<string>): number {
    const threads = new Set(threadIds);
    const store = this.deps.store;
    let dismissed = 0;
    for (const { threadId, message } of store.openRequestCards(MAC_TOOLS)) {
      const card = message.card;
      if (!threads.has(threadId) || !card?.requestId || this.open.has(card.requestId)) continue;
      if (store.patchMessage(threadId, message.id, { card: { ...card, answered: "unavailable", expired: true } })) dismissed += 1;
    }
    return dismissed;
  }

  close(): void {
    for (const card of this.open.values()) this.cancel(card);
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
  }

  private openCard(input: MacCheck, tool: MacTool, kind: MacKind, requestMessageId: string | undefined, call: string | undefined, exact: boolean, once: boolean): OpenCard {
    const { store } = this.deps;
    const { bot, threadId } = input;
    const requestId = newId();
    const room = store.groupByThread(threadId);
    const subtitle = (exact && kind !== "send" ? macExactDetail(input.operation) : null) ?? macDetail(input.operation);
    const askOnce = kind === "send";
    const message = store.appendMessage(threadId, {
      role: "bot",
      kind: "options",
      ...(room ? { from: { botId: bot.id, name: bot.name, color: bot.color } } : {}),
      ...(input.requestMessageId ? { requestMessageId: input.requestMessageId } : {}),
      card: {
        title: input.computer,
        subtitle,
        options: askOnce ? ["Allow", "Deny"] : ["Allow", "Deny", "Always allow"],
        requestId,
        tool,
        approvalScope: "local-computer",
        ...(askOnce ? {} : { allowKey: MAC_ALLOW_KEY }),
      },
    });
    const cardMs = this.deps.cardMs ?? MAC_CARD_MS;
    const card: OpenCard = {
      requestId, messageId: message.id, threadId, botId: bot.id, computerId: input.computerId, requestMessageId, kind, detail: subtitle, call, exact, once, waiters: new Set(),
      timer: setTimeout(() => {
        const open = this.open.get(requestId);
        if (open) this.settle(open, { answered: "unavailable", expired: true }, { ok: false, status: 408, error: MAC_EXPIRED });
      }, typeof cardMs === "function" ? cardMs(threadId) : cardMs),
    };
    card.timer.unref?.();
    this.open.set(requestId, card);
    const task = store.projectBotForTask(bot.id, threadId);
    if (task) {
      if (task.busy) store.setTaskActivity(bot.id, threadId, "waiting-on-you");
    } else if (room && store.bot(bot.id)?.busy) {
      store.setActivity(bot.id, "waiting-on-you");
    }
    const doing = doingWords(kind, tool);
    const detail = `Wants to ${doing}${subtitle ? `: ${oneLine(subtitle)}` : ""}`;
    this.deps.notify(composeNotification("approval", bot, threadId, detail, {
      avatarUrl: bot.avatarUrl,
      group: room && !room.dm ? { id: room.id, name: room.name } : undefined,
    }));
    this.deps.shown?.({ threadId, requestId, botId: bot.id, botName: bot.name, tool, summary: detail });
    return card;
  }

  private cancel(card: OpenCard): void {
    this.settle(card, { answered: "unavailable", dismissed: true }, { ok: false, status: 409, error: MAC_CANCELLED });
  }

  private settle(card: OpenCard, patch: { answered: string; expired?: true; dismissed?: true }, verdict: MacVerdict, oneCall = false): void {
    const { store } = this.deps;
    this.open.delete(card.requestId);
    clearTimeout(card.timer);
    const existing = store.messagesFor(card.threadId).find((message) => message.id === card.messageId);
    if (existing?.card && !existing.card.answered && !existing.card.dismissed) {
      store.patchMessage(card.threadId, card.messageId, { card: { ...existing.card, ...patch } });
    }
    if (!this.pending(card.threadId, card.botId)) {
      const task = store.projectBotForTask(card.botId, card.threadId);
      if (task) {
        if (task.activity === "waiting-on-you") store.setTaskActivity(card.botId, card.threadId, task.busy ? "working" : "idle");
      } else if (store.groupByThread(card.threadId)) {
        const waiting = store.bot(card.botId);
        if (waiting?.activity === "waiting-on-you") store.setActivity(waiting.id, waiting.busy ? "working" : "idle");
      }
    }
    const taker = oneCall ? [...card.waiters].findLast((waiter) => waiter.active()) : undefined;
    for (const waiter of card.waiters) waiter.resolve(oneCall && waiter !== taker ? { ok: false, status: 409, error: MAC_ALLOWED_ONCE } : verdict);
    card.waiters.clear();
    this.sweep(false);
  }

  private sweep(start: boolean): void {
    if (this.open.size === 0) {
      if (this.sweeper) clearInterval(this.sweeper);
      this.sweeper = null;
      return;
    }
    if (!start || this.sweeper) return;
    this.sweeper = setInterval(() => {
      for (const card of this.open.values()) {
        for (const waiter of card.waiters) {
          if (waiter.active()) continue;
          card.waiters.delete(waiter);
          waiter.resolve({ ok: false, status: 401, error: TURN_ENDED });
        }
        if (card.waiters.size === 0) this.cancel(card);
      }
      this.sweep(false);
    }, this.deps.sweepMs ?? 2_000);
    this.sweeper.unref?.();
  }

  private latestPerson(threadId: string): string | undefined {
    return this.deps.store.activePath(threadId).findLast((message) => message.role === "user" && !message.peerAsk)?.id;
  }

  private load(): MacAccess {
    try {
      if (existsSync(this.deps.file)) {
        const stat = lstatSync(this.deps.file);
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 100_000) {
          const raw: unknown = JSON.parse(readFileSync(this.deps.file, "utf8"));
          const first = firstSettingsFile.safeParse(raw);
          if (first.success) return { mode: first.data.mode === "never" ? "never" : "always", computers: {} };
          const parsed = settingsFile.parse(raw);
          return { mode: parsed.mode, computers: parsed.computers };
        }
      }
    } catch (error) {
      console.warn(`mac access: could not read settings: ${(error as Error).message}`);
    }
    return { ...DEFAULT_ACCESS, computers: {} };
  }

  private save(): void {
    writeFileAtomic(this.deps.file, JSON.stringify({ version: 2, mode: this.access.mode, computers: this.access.computers }), { mode: 0o600 });
  }
}

function doingWords(kind: MacKind, tool: MacTool): string {
  return kind === "send" && tool === "mac_run_command" ? "send a message from your Mac" : MAC_WORDS[tool];
}

function grantKey(threadId: string, botId: string, computerId: string): string {
  return `${threadId}\n${botId}\n${computerId}`;
}
