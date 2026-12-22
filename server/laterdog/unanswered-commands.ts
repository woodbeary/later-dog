import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFileAtomicWhileCurrent } from "../atomic.ts";
import { noteDiagnostic } from "./diagnostics-journal.ts";

export const UNANSWERED_COMMAND_TEXT = "Not run this time. A command with exactly this text was already sent to your cloud computer and no answer came back, so it may have run. Check whether it took effect, and send it again only if it is still needed.";

const KEPT_MS = 24 * 60 * 60_000;
const KEPT = 200;
const WRITE_WAIT_MS = 2_000;
const NOT_RUNNING = /^The computer is not running/;
const NEVER_CONNECTED = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"]);

type CommandResult = { exitCode: number | null; stderr?: string; refused?: boolean };

export const neverRan = (result: CommandResult): boolean => Boolean(result.refused) || result.exitCode === null && NOT_RUNNING.test(result.stderr ?? "");

export function neverConnected(error: unknown): boolean {
  let cause = error;
  for (let depth = 0; depth < 4 && cause && typeof cause === "object"; depth += 1) {
    if (NEVER_CONNECTED.has(String((cause as { code?: unknown }).code))) return true;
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
  abandon(): Promise<void>;
  close(delivered: boolean): Promise<void>;
}

export interface DogCommands {
  open(command: string): { refusal: string } | { ticket: CommandTicket };
}

export interface UnansweredCommands {
  for(botId: string): DogCommands;
  settled(): Promise<void>;
}

type Held = { at: number; lost: boolean; running: number; told: number };

export function openUnansweredCommands(file: string, options: { now?: () => number } = {}): UnansweredCommands {
  const now = options.now ?? Date.now;
  const held = new Map<string, Held>();
  let writes: Promise<unknown> = Promise.resolve();

  try {
    const saved = JSON.parse(readFileSync(file, "utf8")) as { commands?: unknown };
    for (const [hash, at] of Object.entries(saved.commands ?? {})) {
      if (/^[0-9a-f]{64}$/.test(hash) && typeof at === "number") held.set(hash, { at, lost: true, running: 0, told: 0 });
    }
  } catch {}

  const prune = () => {
    const oldest = now() - KEPT_MS;
    for (const [hash, entry] of held) if (!entry.running && entry.at < oldest) held.delete(hash);
    const spare = [...held].filter(([, entry]) => !entry.running).sort((left, right) => left[1].at - right[1].at);
    for (const [hash] of spare.slice(0, Math.max(0, held.size - KEPT))) held.delete(hash);
  };

  const save = async () => {
    prune();
    const text = JSON.stringify({ commands: Object.fromEntries([...held].map(([hash, entry]) => [hash, entry.at])) });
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
      open(command) {
        const hash = createHash("sha256").update(`${botId}\0${command.trim()}`).digest("hex");
        prune();
        const earlier = held.get(hash);
        if (earlier?.lost) {
          earlier.lost = false;
          earlier.told += 1;
          if (!earlier.running) held.delete(hash);
          void save();
          noteDiagnostic("commands.unanswered-held-back", { botId });
          return { refusal: UNANSWERED_COMMAND_TEXT };
        }
        let sent = false;
        let answer: "none" | "ran" | "not_sent" = "none";
        let closed = false;
        let toldWhenSent = 0;
        const unreported = (entry: Held) => entry.told === toldWhenSent;
        return {
          ticket: {
            async send() {
              answer = "none";
              if (sent) return;
              sent = true;
              const entry = held.get(hash) ?? { at: now(), lost: false, running: 0, told: 0 };
              entry.at = now();
              entry.running += 1;
              toldWhenSent = entry.told;
              held.set(hash, entry);
              await save();
            },
            saw(result) {
              if (neverRan(result)) answer = "not_sent";
              else answer = result.exitCode === null ? "none" : "ran";
            },
            notSent() {
              answer = "not_sent";
            },
            async abandon() {
              const entry = held.get(hash);
              if (!sent || closed || answer !== "ran" || !entry || !unreported(entry)) return;
              entry.lost = true;
              entry.at = now();
              await save();
            },
            async close(delivered) {
              if (!sent || closed) return;
              closed = true;
              const entry = held.get(hash);
              if (!entry) return;
              entry.running -= 1;
              if (unreported(entry) && (answer === "none" || (answer === "ran" && !delivered))) {
                entry.lost = true;
                entry.at = now();
              } else if (!entry.lost && !entry.running) held.delete(hash);
              await save();
            },
          },
        };
      },
    }),
    settled: async () => { await writes; },
  };
}
