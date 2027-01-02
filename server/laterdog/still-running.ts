import { isQuietCard } from "../../shared/quiet-card.ts";
import { redactSecretsInText } from "../../shared/redact.ts";
import type { WireMessage } from "../../shared/wire.ts";
import { requestNeedsInput } from "../guarded-requests.ts";
import type { SharedComputerOperation } from "../shared-computers.ts";
import { cardNeed } from "./delegated-needs-you.ts";
import { processLines, stillRunningScript, type LeftRunning } from "./left-running.ts";
import { readMacReport } from "./mac-waits.ts";

export const LONG_RUNNING_MS = 60 * 60_000;
export const STILL_RUNNING_SWEEP_MS = 5 * 60_000;
export const STILL_RUNNING_SHOWN = 12;
export const CARD_HOLD_TAIL = 200;
const unanswered = (card: WireMessage["card"]) => Boolean(card?.requestId && !card.answered && !card.dismissed && !card.expired && !isQuietCard(card));
export const holdsOpenCard = (message: WireMessage): boolean =>
  requestNeedsInput(message) || unanswered(message.card) || cardNeed(message)?.status === "waiting";
const PROBE_WAIT_MS = 10_000;
const KEPT = 500;
const WORDS = 100;
const MAC_FULL = /commands are already running on this Mac/;
const MAC_FORGOTTEN = /No such command on this Mac/;

type Who = { botId?: string; threadId?: string };
type Stage = "ended" | "long";

interface Item {
  key: string;
  what: string;
  words: string;
  startedAt: number;
  close: string;
  atTurnEnd: boolean;
  alive?: () => Promise<boolean | null>;
  process?: { pid: number; command: string };
}

type Tracked = Item & { botId: string; threadId: string };

export interface StillRunningHost {
  dog(threadId: string): string | null;
  request(threadId: string): string | undefined;
  free(botId: string, threadId: string): boolean;
  busy(botId: string, threadId: string): boolean;
  waitsOnPerson(botId: string, threadId: string): boolean;
  steer(botId: string, threadId: string, prompt: string): Promise<unknown> | null;
  start(botId: string, threadId: string, prompt: string, requestMessageId: string): Promise<unknown>;
  runs(threadId: string): readonly { id: string; words: string; startedAt: number }[];
  commands(threadId: string): readonly { id: string; label: string; startedAt: number }[];
  computer(botId: string, script: string): Promise<string | null>;
  now?: () => number;
  log?: (line: string) => void;
}

const short = (text: string) => {
  const flat = redactSecretsInText(text).replace(/\s+/g, " ").trim();
  return flat.length > WORDS ? `${flat.slice(0, WORDS - 3)}...` : flat;
};

const age = (ms: number) => {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return minutes < 90 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
};

const within = <T>(work: Promise<T>): Promise<T | null> => new Promise((resolve, reject) => {
  const timer = setTimeout(() => resolve(null), PROBE_WAIT_MS);
  timer.unref?.();
  work.then((value) => { clearTimeout(timer); resolve(value); }, (error: unknown) => { clearTimeout(timer); reject(error); });
});

function listed(items: readonly Item[], now: number): string {
  const shown = items.slice(0, STILL_RUNNING_SHOWN).map((item) => `- ${item.what}, ${age(now - item.startedAt)}: "${item.words}". To close it: ${item.close}.`);
  const more = items.length - shown.length;
  return [...shown, ...(more > 0 ? [`- and ${more} more`] : [])].join("\n");
}

export function stillRunningNote(items: readonly Item[], now: number): string {
  return "[later.dog note, not typed by the person: things you started are still running.\n"
    + `${listed(items, now)}\n`
    + "Look at each one. Close what is finished or no longer needed. Keep what is still wanted, such as work you are waiting on or a server someone is using. "
    + "Never close anything you did not start. Tell the person only what matters to them; otherwise answer in one short line.]";
}

export function createStillRunning(host: StillRunningHost) {
  const tracked = new Map<string, Tracked>();
  const watched = new Set<string>();
  const asked = new Set<string>();
  const asking = new Set<string>();
  const now = host.now ?? Date.now;
  const log = host.log ?? ((line: string) => console.info(line));

  const keep = (set: Set<string>, value: string) => {
    set.add(value);
    if (set.size > KEPT) set.delete(set.values().next().value!);
  };

  const track = (item: Tracked) => {
    tracked.set(item.key, item);
    keep(watched, item.threadId);
    if (tracked.size > KEPT) tracked.delete(tracked.keys().next().value!);
  };

  const items = (threadId: string): Item[] => [
    ...[...tracked.values()].filter((item) => item.threadId === threadId),
    ...host.runs(threadId).map((run): Item => ({
      key: `run:${run.id}`, what: "a run on your cloud computer", words: short(run.words), startedAt: run.startedAt, atTurnEnd: false,
      close: `run \`grep -l -a -F LATERDOG_RUN_ID=${run.id} /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3 | xargs -r kill\` on your cloud computer`,
    })),
    ...host.commands(threadId).map((command): Item => ({
      key: `background:${command.id}`, what: "a background command", words: short(command.label), startedAt: command.startedAt, atTurnEnd: false,
      close: `stop background task ${command.id} with your task tools`,
    })),
  ];

  const running = async (botId: string, candidates: readonly Item[]): Promise<Item[]> => {
    const processes = candidates.flatMap((item) => item.process ? [item.process] : []);
    const output = processes.length ? await within(host.computer(botId, stillRunningScript(processes.map((entry) => entry.pid)))).catch(() => null) : null;
    const seen = output === null ? null : new Set(processLines(output).map((entry) => `${entry.pid}\t${entry.command}`));
    const checked = await Promise.all(candidates.map(async (item) => {
      const alive = item.process ? seen && seen.has(`${item.process.pid}\t${item.process.command}`) : item.alive ? await item.alive() : true;
      if (alive === false) tracked.delete(item.key);
      return alive === true ? item : null;
    }));
    return checked.filter((item): item is Item => item !== null);
  };

  const ask = async (threadId: string, stage: Stage): Promise<boolean> => {
    const botId = host.dog(threadId);
    if (!botId || asking.has(threadId) || !host.request(threadId) || host.waitsOnPerson(botId, threadId)) return false;
    const due = items(threadId).filter((item) => !asked.has(`${stage}:${item.key}`)
      && (stage === "ended" ? item.atTurnEnd : now() - item.startedAt >= LONG_RUNNING_MS));
    if (!due.length || !(host.free(botId, threadId) || (stage === "long" && host.busy(botId, threadId)))) return false;
    asking.add(threadId);
    try {
      const left = await running(botId, due);
      if (!left.length) return false;
      const request = host.request(threadId);
      if (!request || host.waitsOnPerson(botId, threadId)) return false;
      const prompt = stillRunningNote(left, now());
      const free = host.free(botId, threadId);
      const steering = !free && stage === "long" && host.busy(botId, threadId) ? host.steer(botId, threadId, prompt) : null;
      if (!free && !steering) return false;
      for (const item of left) {
        keep(asked, `${stage}:${item.key}`);
        if (now() - item.startedAt >= LONG_RUNNING_MS) keep(asked, `long:${item.key}`);
      }
      log(`still running: asking ${threadId} about ${left.length} thing(s) it started`);
      await (steering ?? host.start(botId, threadId, prompt, request));
      return true;
    } catch (error) {
      log(`still running: could not ask ${threadId}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    } finally {
      asking.delete(threadId);
    }
  };

  return {
    watch(threadId: string): void {
      keep(watched, threadId);
    },

    mac(who: Required<Who>, operation: SharedComputerOperation, result: unknown, probe: (operation: SharedComputerOperation) => Promise<unknown>): void {
      const report = readMacReport(result);
      const id = operation.command_id ?? report?.command_id;
      if (!id) return;
      const key = `mac:${id}`;
      if (report?.running === false || (operation.action === "command_stop" && report?.running !== true)) {
        tracked.delete(key);
        return;
      }
      if (operation.action !== "run_command" || report?.running !== true) return;
      const check = { ...(operation.computer_id ? { computer_id: operation.computer_id } : {}), action: "command_output", command_id: id, wait_seconds: 0 } as SharedComputerOperation;
      track({
        ...who, key, what: "a command on the Mac", words: short(operation.shown?.command ?? operation.command ?? ""), startedAt: now(), atTurnEnd: true,
        close: `command_stop on the Mac with command_id ${id}`,
        alive: async () => {
          try {
            const state = readMacReport(await within(probe(check)))?.running;
            return typeof state === "boolean" ? state : null;
          } catch (error) {
            return error instanceof Error && MAC_FORGOTTEN.test(error.message) ? false : null;
          }
        },
      });
    },

    macFull(botId: string, error: unknown): unknown {
      if (!(error instanceof Error) || !MAC_FULL.test(error.message)) return error;
      const mine = [...tracked.values()].filter((item) => item.botId === botId && item.key.startsWith("mac:"));
      error.message += mine.length
        ? `\nStarted by you and last seen running:\n${listed(mine, now())}\nStop the ones you no longer need. Do not stop any you did not start.`
        : " later.dog has none on record as started by you, so leave them and try again later.";
      return error;
    },

    computerLeft(found: LeftRunning, who: Who): void {
      const { botId, threadId } = who;
      if (!botId || !threadId) return;
      for (const process of found.processes) {
        track({
          botId, threadId, process, key: `process:${found.computer}:${process.pid}`, what: "a process on your cloud computer", words: short(process.command),
          startedAt: now(), atTurnEnd: true, close: `run \`kill ${process.pid}\` on your cloud computer`,
        });
      }
    },

    async ended(threadId: string): Promise<void> {
      keep(watched, threadId);
      await ask(threadId, "ended");
    },

    async sweep(): Promise<void> {
      for (const threadId of Array.from(watched)) {
        if (!items(threadId).length) continue;
        if (!await ask(threadId, "ended")) await ask(threadId, "long");
      }
    },
  };
}
