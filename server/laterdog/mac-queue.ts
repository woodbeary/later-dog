import { redactSecretsInText } from "../../shared/redact.ts";
import type { SharedComputerOperation } from "../shared-computers.ts";
import { macProgram, type MacWorkEntry } from "./mac-work.ts";

export const MAC_IN_FLIGHT = 6;
export const MAC_BACKLOG = 64;
export const MAC_BACKLOG_PER_CHAT = 8;
export const MAC_SLOT_WAIT_MS = 15_000;
export const MAC_HEAVY_AT_ONCE = 2;
export const MAC_HEAVY_LINE = 16;
export const MAC_HEAVY_WAIT_MS = 20_000;
export const MAC_HEAVY_HOLD_MAX_MS = 45 * 60_000;
export const MAC_PLACE_KEPT_MS = 15 * 60_000;
export const MAC_PLACE_RESERVED_MS = 2 * 60_000;
export const MAC_PORTABLE_REPEAT_MS = 15 * 60_000;
export const MAC_RECONNECT_WAIT_MS = 90_000;
export const MAC_AWAY_WAIT_MS = 25_000;
export const MAC_RECENTLY_SEEN_MS = 10 * 60_000;
export const MAC_BUSY_LOAD = 2;
export const MAC_BUSY_LONG = 3;
export const MAC_BUSY_SEEN_MS = 5 * 60_000;
export const MAC_BUSY_NOTICE_MS = 15 * 60_000;
export const MAC_LOAD_FRESH_MS = 2 * 60_000;

export type MacCommandKind = "light" | "heavy" | "portable";

const HEAVY = [
  /\b(?:pnpm|npm|yarn|bun|npx)\s+(?:run\s+|-[\w-]+\s+\S+\s+)*(?:test|gate|verify|check|typecheck|lint|build|install|i|ci|e2e|bundle|dist|package|release|bench|train)\b/,
  /\b(?:vitest|jest|tsc|eslint|playwright|mocha|pytest)\b/,
  /\bnode\s+--test\b/,
  /\bcargo\s+(?:build|test|check|clippy)\b/,
  /\bgo\s+(?:build|test)\b/,
  /(?:^|[;&|(]\s*)make(?:\s|$)/,
  /\bdocker\s+(?:build|compose)\b/,
  /\bheavy\.sh\b/,
  /\bxcodebuild\b/,
  /\bsimctl\b/,
  /\beas\s+(?:build|update|submit)\b/,
  /\bexpo\s+(?:run:ios|prebuild|export)\b/,
  /\bpod\s+install\b/,
  /\bfastlane\b/,
  /\bnotarytool\b/,
  /\belectron-builder\b/,
  /\bswift\s+(?:build|test)\b/,
  /(?:^|[;&|(]\s*)["']?(?:[^\s"';&|]*\/)?(?:blender|ffmpeg)["']?(?=\s|$)/im,
];

const NEEDS_MAC = [
  /\bxcodebuild\b/, /\bxcrun\b/, /\bsimctl\b/, /\beas\b/, /\bexpo\s+(?:run:ios|prebuild|export)\b/, /\bpod\b/, /\bfastlane\b/,
  /\bnotarytool\b/, /\bcodesign\b/, /\belectron-builder\b/, /\bswift\b/, /\bosascript\b/, /\bopen\s+-a\b/, /\.app\b/,
  /\bios\b/i, /\bmacos\b/i, /\bdarwin\b/i, /\bmac\b/i, /\bdmg\b/i, /\bimessage\b/i, /\bkeychain\b/i, /\bsecurity\s+find-/,
  /\basc\s/, /\bplutil\b/, /\bdefaults\s+(?:read|write)\b/,
];

const RENDERER_APP = /[^\s"';&|]*\.app\/Contents\/MacOS\/(?=(?:blender|ffmpeg)\b)/gi;

function needsMac(command: string): boolean {
  const rest = command.replace(RENDERER_APP, "");
  return NEEDS_MAC.some((pattern) => pattern.test(rest));
}

export function macCommandKind(command: string): MacCommandKind {
  if (!HEAVY.some((pattern) => pattern.test(command))) return "light";
  return needsMac(command) ? "heavy" : "portable";
}

export interface MacAsker {
  chat: string;
  dog: string;
}

export interface MacQueueOptions {
  now?: () => number;
  log?: (line: string) => void;
  inFlight?: number;
  backlog?: number;
  backlogPerChat?: number;
  slotWaitMs?: number;
  heavyAtOnce?: number;
  heavyLine?: number;
  heavyWaitMs?: number;
  redirectPortable?: boolean;
  record?: (entry: Omit<MacWorkEntry, "at">) => void;
}

interface Holder { chat: string; dog: string; action: string; since: number }
interface HeavyHolder { key: string; chat: string; dog: string; command: string; since: number; commandId?: string; computer: string; seen: number; peek?: Peek }
interface Waiter { asker: MacAsker; grant: () => void }
interface Place { chat: string; dog: string; command: string; joined: number; asked: number; waiting: number }

interface MacLine {
  running: Map<symbol, Holder>;
  waiting: Map<string, Waiter[]>;
  order: string[];
  heavy: Map<string, HeavyHolder>;
  line: Place[];
  heavyWake: Set<() => void>;
  freedAt: number;
  finished: number[];
  load?: { perCore: number; at: number };
  long: Map<string, number>;
}

export interface MacQueueView {
  computer: string;
  running: { dog: string; action: string; seconds: number }[];
  waiting: number;
  heavy: { dog: string; command: string; minutes: number }[];
  line: { dog: string; command: string; minutes: number }[];
  typicalHeavyMinutes: number | null;
}

type Send = (operation: SharedComputerOperation) => Promise<unknown>;
export type Peek = (operation: SharedComputerOperation) => Promise<unknown>;
export const MAC_PEEK_AFTER_MS = 20_000;
const PEEK_WAIT_MS = 5_000;

export function macQueueResult(report: Record<string, unknown>): unknown {
  return { content: [{ type: "text", text: JSON.stringify(report) }], isError: true };
}

export function busyNote(why: string): string {
  return `Not run on the Mac: it is busy, ${why}. Run this on your own cloud computer (run_on_computer) and leave the Mac for what only it can do. If it needs this Mac (its apps, files or sign-ins), or you have no computer of your own, send the same command again and it runs here.`;
}

export function portableNote(): string {
  return "Not run on the Mac: this looks like a build, test, render or release that does not need macOS, so it runs on your own cloud computer (run_on_computer) by default, which keeps the person's Mac free for what only it can do. A key your computer lacks may be saved in the vault (vault_secret list). If you have no computer of your own, or this step really needs this Mac (Xcode, simulators, its graphics chip, signing, the person's apps, files or sign-ins), send the same command again and it runs here.";
}

function shortCommand(command: string): string {
  const flat = redactSecretsInText(command).replace(/\s+/g, " ").trim();
  return flat.length > 120 ? `${flat.slice(0, 117)}...` : flat;
}

function minutes(ms: number): number {
  return Math.max(0, Math.round(ms / 6_000) / 10);
}

interface MacReport { running?: unknown; command_id?: unknown; load_per_core?: unknown }

function reportOf(result: unknown): MacReport | null {
  const text = (result as { content?: { text?: unknown }[] } | null)?.content?.[0]?.text;
  if (typeof text !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as MacReport : null;
  } catch {
    return null;
  }
}

export function macReconnectWaitMs(known: readonly { lastSeenAt: number }[], now = Date.now()): number {
  return known.some((computer) => now - computer.lastSeenAt < MAC_RECENTLY_SEEN_MS) ? MAC_RECONNECT_WAIT_MS : MAC_AWAY_WAIT_MS;
}

export function createMacQueue(options: MacQueueOptions = {}) {
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.log(line));
  const inFlight = options.inFlight ?? MAC_IN_FLIGHT;
  const backlog = options.backlog ?? MAC_BACKLOG;
  const backlogPerChat = options.backlogPerChat ?? MAC_BACKLOG_PER_CHAT;
  const slotWaitMs = options.slotWaitMs ?? MAC_SLOT_WAIT_MS;
  const heavyAtOnce = options.heavyAtOnce ?? MAC_HEAVY_AT_ONCE;
  const heavyLine = options.heavyLine ?? MAC_HEAVY_LINE;
  const heavyWaitMs = options.heavyWaitMs ?? MAC_HEAVY_WAIT_MS;
  const redirectPortable = options.redirectPortable ?? true;
  const record = options.record ?? (() => {});
  const lines = new Map<string, MacLine>();
  const sentAway = new Map<string, number>();
  const busyTold = new Map<string, number>();
  let lastServed = "";

  const lineFor = (computer: string): MacLine => {
    let line = lines.get(computer);
    if (!line) {
      line = { running: new Map(), waiting: new Map(), order: [], heavy: new Map(), line: [], heavyWake: new Set(), freedAt: 0, finished: [], long: new Map() };
      lines.set(computer, line);
    }
    return line;
  };

  const waitingCount = (line: MacLine) => [...line.waiting.values()].reduce((sum, list) => sum + list.length, 0);

  const holdersText = (line: MacLine): string => {
    const named = [...line.running.values()].map((holder) => `${holder.dog} (${holder.action}, ${Math.round((now() - holder.since) / 1000)} s)`);
    return named.length ? named.join(", ") : "nobody";
  };

  const grantNext = (line: MacLine) => {
    while (line.running.size < inFlight) {
      const chats = line.order.filter((chat) => (line.waiting.get(chat)?.length ?? 0) > 0);
      if (!chats.length) return;
      const after = chats.findIndex((chat) => chat > lastServed);
      const chat = chats[after === -1 ? 0 : after]!;
      const list = line.waiting.get(chat)!;
      const next = list.shift()!;
      if (!list.length) { line.waiting.delete(chat); line.order = line.order.filter((entry) => entry !== chat); }
      lastServed = chat;
      next.grant();
    }
  };

  const slot = (computer: string, asker: MacAsker, action: string): Promise<(() => void) | Record<string, unknown>> => {
    const line = lineFor(computer);
    const take = (): (() => void) => {
      const key = Symbol(asker.chat);
      line.running.set(key, { chat: asker.chat, dog: asker.dog, action, since: now() });
      let done = false;
      return () => {
        if (done) return;
        done = true;
        line.running.delete(key);
        grantNext(line);
      };
    };
    if (line.running.size < inFlight && waitingCount(line) === 0) return Promise.resolve(take());
    const mine = line.waiting.get(asker.chat)?.length ?? 0;
    if (waitingCount(line) >= backlog || mine >= backlogPerChat) {
      const why = mine >= backlogPerChat ? `this chat already has ${mine} Mac actions waiting` : `${waitingCount(line)} Mac actions are already waiting`;
      log(`mac queue: busy for ${asker.dog}: ${why}`);
      return Promise.resolve({ busy: true, ran: false, reason: `The Mac is busy: ${why}, and ${line.running.size} are running now for ${holdersText(line)}.`, retry_after_seconds: 15, note: "Nothing was run. Carry on with other work and try this again shortly." });
    }
    return new Promise((resolve) => {
      const waiter: Waiter = {
        asker,
        grant: () => { clearTimeout(timer); resolve(take()); },
      };
      const timer = setTimeout(() => {
        const list = line.waiting.get(asker.chat);
        if (list) {
          const at = list.indexOf(waiter);
          if (at !== -1) list.splice(at, 1);
          if (!list.length) { line.waiting.delete(asker.chat); line.order = line.order.filter((entry) => entry !== asker.chat); }
        }
        log(`mac queue: ${asker.dog} waited ${Math.round(slotWaitMs / 1000)} s for a Mac slot`);
        resolve({ busy: true, ran: false, reason: `The Mac is busy: ${line.running.size} actions are running for ${holdersText(line)}, with ${waitingCount(line)} more waiting.`, retry_after_seconds: 15, note: "Nothing was run. Carry on with other work and try this again shortly." });
      }, slotWaitMs);
      timer.unref?.();
      const list = line.waiting.get(asker.chat) ?? [];
      list.push(waiter);
      line.waiting.set(asker.chat, list);
      if (!line.order.includes(asker.chat)) line.order.push(asker.chat);
    });
  };

  const expireHeavy = (line: MacLine) => {
    const at = now();
    for (const [key, holder] of line.heavy) if (at - holder.since > MAC_HEAVY_HOLD_MAX_MS) { line.heavy.delete(key); line.freedAt = at; }
    line.line = line.line.filter((place) => at - place.asked < MAC_PLACE_KEPT_MS);
  };

  const releaseHeavy = (line: MacLine, key: string) => {
    const holder = line.heavy.get(key);
    if (!holder) return;
    line.heavy.delete(key);
    line.freedAt = now();
    line.finished = [...line.finished, now() - holder.since].slice(-10);
    log(`mac queue: ${holder.dog} finished a long Mac command after ${minutes(now() - holder.since)} min`);
    for (const wake of Array.from(line.heavyWake)) wake();
  };

  const typical = (line: MacLine): number | null => {
    if (!line.finished.length) return null;
    const sorted = [...line.finished].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)]!;
  };

  const blockedByAhead = (line: MacLine, chat: string): boolean => {
    const at = now();
    for (const place of line.line) {
      if (place.chat === chat) return false;
      if (place.waiting > 0) return true;
      if (at - line.freedAt < MAC_PLACE_RESERVED_MS) return true;
    }
    return false;
  };

  const heavyBusyReport = (line: MacLine, chat: string): Record<string, unknown> => {
    const place = line.line.findIndex((entry) => entry.chat === chat);
    const holders = [...line.heavy.values()];
    const usual = typical(line);
    const longest = holders.length ? Math.max(...holders.map((holder) => now() - holder.since)) : 0;
    const etaMinutes = usual === null ? null : Math.max(1, Math.ceil((usual - Math.min(longest, usual)) / 60_000));
    return {
      busy: true, ran: false,
      reason: `The Mac is running ${holders.length} long command${holders.length === 1 ? "" : "s"}: ${holders.map((holder) => `${holder.dog}'s "${shortCommand(holder.command)}" for ${minutes(now() - holder.since)} min`).join("; ") || "none"}.`,
      ...(place >= 0 ? { place_in_line: place + 1, line_length: line.line.length } : {}),
      ...(etaMinutes !== null ? { usual_minutes: minutes(usual!), likely_free_in_minutes: etaMinutes } : {}),
      note: place >= 0
        ? `Nothing was run. Your place in line is kept for ${MAC_PLACE_KEPT_MS / 60_000} minutes: carry on with other work, then send the same command again.`
        : "Nothing was run. The line for long Mac commands is full: carry on with other work and try again later, or run it on your own computer if it does not need macOS.",
    };
  };

  const peekStale = async (line: MacLine) => {
    const at = now();
    const stale = [...line.heavy.values()].filter((holder) => holder.commandId && holder.peek && at - holder.seen >= MAC_PEEK_AFTER_MS);
    await Promise.all(stale.map(async (holder) => {
      holder.seen = at;
      const operation = { computer_id: holder.computer === "mac" ? undefined : holder.computer, action: "command_output", command_id: holder.commandId, wait_seconds: 0 } as SharedComputerOperation;
      const result = await Promise.race([
        holder.peek!(operation).catch(() => null),
        new Promise<null>((resolve) => { const timer = setTimeout(() => resolve(null), PEEK_WAIT_MS); timer.unref?.(); }),
      ]);
      if (reportOf(result)?.running === false) {
        line.long.delete(holder.commandId!);
        releaseHeavy(line, holder.key);
      }
    }));
  };

  const heavySlot = async (computer: string, asker: MacAsker, command: string, peek?: Peek): Promise<string | Record<string, unknown>> => {
    const line = lineFor(computer);
    expireHeavy(line);
    if (line.heavy.size >= heavyAtOnce) await peekStale(line);
    let place = line.line.find((entry) => entry.chat === asker.chat);
    const free = () => line.heavy.size < heavyAtOnce && !blockedByAhead(line, asker.chat);
    const claim = (): string => {
      line.line = line.line.filter((entry) => entry.chat !== asker.chat);
      const key = `${asker.chat}:${now()}:${Math.random()}`;
      line.heavy.set(key, { key, chat: asker.chat, dog: asker.dog, command, since: now(), computer, seen: now(), ...(peek ? { peek } : {}) });
      log(`mac queue: ${asker.dog} started a long Mac command`);
      return key;
    };
    if (!place && line.heavy.size < heavyAtOnce && !line.line.some((entry) => entry.waiting > 0 || now() - line.freedAt < MAC_PLACE_RESERVED_MS)) return claim();
    if (!place) {
      if (line.line.length >= heavyLine) {
        log(`mac queue: long-command line full for ${asker.dog}`);
        return heavyBusyReport(line, asker.chat);
      }
      place = { chat: asker.chat, dog: asker.dog, command, joined: now(), asked: now(), waiting: 0 };
      line.line.push(place);
    }
    place.asked = now();
    place.command = command;
    if (free()) return claim();
    place.waiting++;
    const got = await new Promise<boolean>((resolve) => {
      const wake = () => { if (free()) finish(true); };
      const finish = (ok: boolean) => { clearTimeout(timer); line.heavyWake.delete(wake); resolve(ok); };
      const timer = setTimeout(() => finish(false), heavyWaitMs);
      timer.unref?.();
      line.heavyWake.add(wake);
    });
    place.waiting--;
    if (got && free()) return claim();
    log(`mac queue: ${asker.dog} is ${line.line.indexOf(place) + 1} in line for a long Mac command`);
    return heavyBusyReport(line, asker.chat);
  };

  const observe = (computer: string, operation: SharedComputerOperation, report: MacReport | null) => {
    const line = lineFor(computer);
    if (typeof report?.load_per_core === "number") line.load = { perCore: report.load_per_core, at: now() };
    const commandId = operation.action === "run_command" ? report?.command_id : operation.command_id;
    if (typeof commandId !== "string") return;
    const ended = operation.action === "command_stop" || report?.running === false;
    if (ended) line.long.delete(commandId);
    else if (report?.running === true) line.long.set(commandId, now());
    for (const holder of Array.from(line.heavy.values())) {
      if (holder.commandId !== commandId) continue;
      holder.seen = now();
      if (ended) releaseHeavy(line, holder.key);
    }
  };

  const busyReason = (computer: string): string | null => {
    const line = lines.get(computer);
    if (!line) return null;
    const at = now();
    for (const [id, seen] of line.long) if (at - seen >= MAC_BUSY_SEEN_MS) line.long.delete(id);
    if (line.load && at - line.load.at < MAC_LOAD_FRESH_MS && line.load.perCore >= MAC_BUSY_LOAD) {
      return `with about ${Math.round(line.load.perCore)} times more work than its processor can do at once`;
    }
    return line.long.size >= MAC_BUSY_LONG ? `with ${line.long.size} long commands already running on it` : null;
  };

  return {
    async run(asker: MacAsker, operation: SharedComputerOperation, send: Send, peek?: Peek): Promise<unknown> {
      const computer = operation.computer_id ?? "mac";
      let heavyKey: string | null = null;
      let ran: Omit<MacWorkEntry, "at"> | null = null;
      if (operation.action === "run_command" && operation.command) {
        const kind = macCommandKind(operation.command);
        const written = operation.shown?.command ?? operation.command;
        const program = macProgram(written);
        let anyway = false;
        if (redirectPortable) {
          const key = `${asker.chat}\n${operation.cwd ?? ""}\n${written.trim()}`;
          const at = now();
          for (const [old, when] of sentAway) if (at - when > MAC_PORTABLE_REPEAT_MS) sentAway.delete(old);
          anyway = sentAway.has(key);
          const told = busyTold.get(asker.chat);
          const busy = anyway || needsMac(operation.command) || (told !== undefined && at - told < MAC_BUSY_NOTICE_MS)
            ? null
            : busyReason(computer);
          if (!anyway && (busy !== null || kind === "portable")) {
            sentAway.set(key, at);
            if (busy !== null) busyTold.set(asker.chat, at);
            log(busy !== null
              ? `mac queue: told ${asker.dog} the Mac is busy and to use its own computer`
              : `mac queue: sent ${asker.dog}'s build or test to its own computer instead of the Mac`);
            record({ dog: asker.dog, program, sentAway: busy !== null ? "mac-busy" : "build-or-test" });
            return macQueueResult({ ran: false, needs_mac: false, note: busy !== null ? busyNote(busy) : portableNote() });
          }
        }
        ran = { dog: asker.dog, program, ...(kind !== "light" ? { long: true } : {}), ...(anyway ? { anyway } : {}) };
        if (kind !== "light") {
          const claimed = await heavySlot(computer, asker, written, peek);
          if (typeof claimed !== "string") return macQueueResult(claimed);
          heavyKey = claimed;
        }
      }
      const got = await slot(computer, asker, operation.action);
      if (typeof got !== "function") {
        if (heavyKey) releaseHeavy(lineFor(computer), heavyKey);
        return macQueueResult(got);
      }
      try {
        const result = await send(operation);
        const report = reportOf(result);
        if (heavyKey) {
          const line = lineFor(computer);
          const holder = line.heavy.get(heavyKey);
          if (holder && report?.running === true && typeof report.command_id === "string") holder.commandId = report.command_id;
          else releaseHeavy(line, heavyKey);
        }
        observe(computer, operation, report);
        if (ran && typeof report?.command_id === "string") {
          const load = lineFor(computer).load;
          record({ ...ran, ...(report.running === true ? { long: true } : {}), ...(typeof report.load_per_core === "number" && load ? { load: load.perCore } : {}) });
        }
        return result;
      } catch (error) {
        if (heavyKey) releaseHeavy(lineFor(computer), heavyKey);
        throw error;
      } finally {
        got();
      }
    },
    view(): MacQueueView[] {
      const at = now();
      return [...lines.entries()].map(([computer, line]) => {
        expireHeavy(line);
        const usual = typical(line);
        return {
          computer,
          running: [...line.running.values()].map((holder) => ({ dog: holder.dog, action: holder.action, seconds: Math.round((at - holder.since) / 1000) })),
          waiting: waitingCount(line),
          heavy: [...line.heavy.values()].map((holder) => ({ dog: holder.dog, command: shortCommand(holder.command), minutes: minutes(at - holder.since) })),
          line: line.line.map((place) => ({ dog: place.dog, command: shortCommand(place.command), minutes: minutes(at - place.joined) })),
          typicalHeavyMinutes: usual === null ? null : minutes(usual),
        };
      }).filter((view) => view.running.length || view.waiting || view.heavy.length || view.line.length);
    },
  };
}
