import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFileAtomicWhileCurrent } from "../atomic.ts";
import { noteDiagnostic } from "./diagnostics-journal.ts";

export const UNANSWERED_COMMAND_TEXT = "Not run this time. A command with exactly this text was already sent to your cloud computer and no answer came back, so it may have run. Check whether it took effect, and send it again only if it is still needed.";

const KEPT_MS = 24 * 60 * 60_000;
export const SCREEN_HOLD_MS = 15 * 60_000;
const KEPT = 200;
const KEPT_SCREENS = 100;
const WRITE_WAIT_MS = 2_000;
const NOT_RUNNING = /^The computer is not running/;
const NEVER_CONNECTED = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"]);
const UNREACHABLE_ON_CONNECT = new Set(["ENETUNREACH", "EHOSTUNREACH", "EADDRNOTAVAIL", "ETIMEDOUT"]);

type CommandResult = { exitCode: number | null; stderr?: string; refused?: boolean };

export const neverRan = (result: CommandResult): boolean => Boolean(result.refused) || result.exitCode === null && NOT_RUNNING.test(result.stderr ?? "");

function failedToConnect(error: unknown): boolean {
  const { code, syscall } = (error ?? {}) as { code?: unknown; syscall?: unknown };
  return NEVER_CONNECTED.has(String(code)) || syscall === "connect" && UNREACHABLE_ON_CONNECT.has(String(code));
}

export function neverConnected(error: unknown): boolean {
  let cause = error;
  for (let depth = 0; depth < 4 && cause && typeof cause === "object"; depth += 1) {
    const { errors } = cause as { errors?: unknown };
    if (Array.isArray(errors) && errors.length ? errors.every(failedToConnect) : failedToConnect(cause)) return true;
    cause = (cause as { cause?: unknown }).cause;
  }
  return false;
}

export function refusedBeforeSending(error: unknown): boolean {
  const status = error && typeof error === "object" ? (error as { status?: unknown }).status : undefined;
  return neverConnected(error) || typeof status === "number" && status >= 400 && status < 500 && status !== 408;
}

export interface CommandTicket {
  send(): Promise<void>;
  saw(result: CommandResult): void;
  notSent(): void;
  close(delivered: boolean): Promise<void>;
}

export interface OpenOptions {
  refusal?: string;
  untilSeen?: string;
}

export interface DogCommands {
  open(command: string, wanted?: () => boolean, options?: OpenOptions): { refusal: string } | { ticket: CommandTicket };
  seen(screen: string): void;
}

export interface UnansweredCommands {
  for(botId: string): DogCommands;
  settled(): Promise<void>;
}

type Copy = { answer: "none" | "ran" | "not_sent"; reported: boolean; wanted: () => boolean };
type Held = { at: number; lost: boolean; copies: Set<Copy>; screen?: string };

const owesReport = (copy: Copy): boolean => !copy.reported && copy.answer !== "not_sent";
const abandoned = (copy: Copy): boolean => owesReport(copy) && !copy.wanted();

export function openUnansweredCommands(file: string, options: { now?: () => number } = {}): UnansweredCommands {
  const now = options.now ?? Date.now;
  const held = new Map<string, Held>();
  let writes: Promise<unknown> = Promise.resolve();

  try {
    const saved = JSON.parse(readFileSync(file, "utf8")) as { commands?: unknown; screens?: unknown };
    for (const [hash, at] of Object.entries(saved.commands ?? {})) {
      if (/^[0-9a-f]{64}$/.test(hash) && typeof at === "number") held.set(hash, { at, lost: true, copies: new Set() });
    }
    for (const [hash, entry] of Object.entries(saved.screens ?? {})) {
      const [at, screen] = Array.isArray(entry) ? entry as unknown[] : [];
      if (/^[0-9a-f]{64}$/.test(hash) && typeof at === "number" && typeof screen === "string") held.set(hash, { at, screen, lost: true, copies: new Set() });
    }
  } catch {}

  const prune = () => {
    const at = now();
    for (const [hash, entry] of held) if (!entry.copies.size && entry.at < at - (entry.screen ? SCREEN_HOLD_MS : KEPT_MS)) held.delete(hash);
    for (const screens of [false, true]) {
      const kind = [...held].filter(([, entry]) => Boolean(entry.screen) === screens);
      const spare = kind.filter(([, entry]) => !entry.copies.size).sort((left, right) => left[1].at - right[1].at);
      for (const [hash] of spare.slice(0, Math.max(0, kind.length - (screens ? KEPT_SCREENS : KEPT)))) held.delete(hash);
    }
  };

  const save = async () => {
    prune();
    const owed = [...held].filter(([, entry]) => entry.lost || [...entry.copies].some(owesReport));
    const screens = owed.filter(([, entry]) => entry.screen).map(([hash, entry]) => [hash, [entry.at, entry.screen]]);
    const text = JSON.stringify({
      commands: Object.fromEntries(owed.filter(([, entry]) => !entry.screen).map(([hash, entry]) => [hash, entry.at])),
      ...(screens.length ? { screens: Object.fromEntries(screens) } : {}),
    });
    const write = writes.then(() => writeFileAtomicWhileCurrent(file, text, () => true, { durable: false, mode: 0o600 })).catch((error: unknown) => {
      noteDiagnostic("commands.unanswered-unsaved", { note: error instanceof Error ? error.message : String(error) });
    });
    writes = write;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([write, new Promise<void>((resolve) => { timer = setTimeout(resolve, WRITE_WAIT_MS); })]);
    clearTimeout(timer);
  };

  return {
    for: (botId) => ({
      open(command, wanted = () => true, { refusal = UNANSWERED_COMMAND_TEXT, untilSeen } = {}) {
        const hash = createHash("sha256").update(`${botId}\0${command.trim()}`).digest("hex");
        prune();
        const earlier = held.get(hash);
        const gone = earlier ? [...earlier.copies].filter(abandoned) : [];
        if (earlier && (earlier.lost || gone.length)) {
          earlier.lost = false;
          for (const copy of gone) copy.reported = true;
          if (!earlier.copies.size) held.delete(hash);
          void save();
          noteDiagnostic("commands.unanswered-held-back", { botId });
          return { refusal };
        }
        const copy: Copy = { answer: "none", reported: false, wanted };
        let sent = false;
        let closed = false;
        const neverLeft = () => {
          copy.answer = "not_sent";
          if (sent && !closed) void save();
        };
        return {
          ticket: {
            async send() {
              copy.answer = "none";
              if (!sent) {
                sent = true;
                const entry: Held = held.get(hash) ?? { at: now(), lost: false, copies: new Set<Copy>(), ...(untilSeen ? { screen: `${botId}\0${untilSeen}` } : {}) };
                entry.at = now();
                entry.copies.add(copy);
                held.set(hash, entry);
              }
              await save();
            },
            saw(result) {
              if (neverRan(result)) neverLeft();
              else copy.answer = result.exitCode === null ? "none" : "ran";
            },
            notSent: neverLeft,
            async close(delivered) {
              if (!sent || closed) return;
              closed = true;
              const entry = held.get(hash);
              if (!entry) return;
              entry.copies.delete(copy);
              if (!copy.reported && (copy.answer === "none" || (copy.answer === "ran" && !delivered))) {
                entry.lost = true;
                entry.at = now();
              } else if (!entry.lost && !entry.copies.size) held.delete(hash);
              await save();
            },
          },
        };
      },
      seen(screen) {
        const seenScreen = `${botId}\0${screen}`;
        let released = false;
        for (const [hash, entry] of held) {
          if (entry.screen !== seenScreen) continue;
          const gone = [...entry.copies].filter(abandoned);
          if (!entry.lost && !gone.length) continue;
          entry.lost = false;
          for (const copy of gone) copy.reported = true;
          if (!entry.copies.size) held.delete(hash);
          released = true;
        }
        if (released) void save();
      },
    }),
    settled: async () => { await writes; },
  };
}
