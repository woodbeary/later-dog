import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFileAtomicWhileCurrent } from "../atomic.ts";
import { noteDiagnostic } from "./diagnostics-journal.ts";

export const UNANSWERED_COMMAND_TEXT = "Not run this time. A command with exactly this text was already sent to your cloud computer and no answer came back, so it may have run. Check whether it took effect, and send it again only if it is still needed.";

const KEPT_MS = 24 * 60 * 60_000;
const KEPT = 200;
const WRITE_WAIT_MS = 2_000;
const NEVER_RAN = /^The computer is not running/;

export interface CommandTicket {
  send(): Promise<void>;
  saw(result: { exitCode: number | null; stderr?: string; refused?: boolean }): void;
  notSent(): void;
  close(delivered: boolean): Promise<void>;
}

export interface DogCommands {
  open(command: string): { refusal: string } | { ticket: CommandTicket };
}

export interface UnansweredCommands {
  for(botId: string): DogCommands;
  settled(): Promise<void>;
}

type Held = { at: number; lost: boolean; running: number };

export function openUnansweredCommands(file: string, options: { now?: () => number } = {}): UnansweredCommands {
  const now = options.now ?? Date.now;
  const held = new Map<string, Held>();
  let writes: Promise<unknown> = Promise.resolve();

  try {
    const saved = JSON.parse(readFileSync(file, "utf8")) as { commands?: unknown };
    for (const [hash, at] of Object.entries(saved.commands ?? {})) {
      if (/^[0-9a-f]{64}$/.test(hash) && typeof at === "number") held.set(hash, { at, lost: true, running: 0 });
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
          if (!earlier.running) held.delete(hash);
          void save();
          noteDiagnostic("commands.unanswered-held-back", { botId });
          return { refusal: UNANSWERED_COMMAND_TEXT };
        }
        let sent = false;
        let answer: "none" | "ran" | "not_sent" = "none";
        let closed = false;
        return {
          ticket: {
            async send() {
              answer = "none";
              if (sent) return;
              sent = true;
              const entry = held.get(hash) ?? { at: now(), lost: false, running: 0 };
              entry.at = now();
              entry.running += 1;
              held.set(hash, entry);
              await save();
            },
            saw(result) {
              if (result.refused || NEVER_RAN.test(result.stderr ?? "")) answer = "not_sent";
              else answer = result.exitCode === null ? "none" : "ran";
            },
            notSent() {
              answer = "not_sent";
            },
            async close(delivered) {
              if (!sent || closed) return;
              closed = true;
              const entry = held.get(hash);
              if (!entry) return;
              entry.running -= 1;
              if (answer === "none" || (answer === "ran" && !delivered)) {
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
