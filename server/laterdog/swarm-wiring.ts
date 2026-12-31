import { join } from "node:path";
import type { ModelSelection } from "../../shared/wire.ts";
import { latestPlanRow } from "../plan-usage.ts";
import { INTERNAL_ROUTES } from "../routes/internal.ts";
import { createSwarmRoute, createSwarmSettingRoutes } from "../routes/swarm.ts";
import { ROUTES } from "../routes/table.ts";
import type { Store } from "../store.ts";
import type { ThreadStarters } from "../thread-starters.ts";
import type { AccountBattery, BatteryAccount } from "./account-battery.ts";
import { childOutcome, DELETED, NO_REPLY } from "./child-work.ts";
import { startedFromTask } from "./dog-tasks.ts";
import type { MachineSizeBook } from "./machine-size.ts";
import { notePlacement } from "./engine-placement.ts";
import { CUT_REPORT_NOTE, reportHeard, reportSender } from "./report-delivery.ts";
import type { SwarmHold } from "./swarm-hold.ts";
import {
  gatherLine, gatherText, interimDue, KEPT_FOR_PERSON, nextLaunches, OPEN_SWARMS_PER_DOG, partSelection, QUIET_PART_MS, saveSwarmSetting, startedSwarmWords, SwarmBook,
  swarmChosen, swarmSetting, SWARM_SETTLE_RETRIES_MS, SWARM_TOO_MANY, SWARM_WATCH_MS, takesSwarmSlot, type Limits, type SwarmPart, type SwarmRecord,
} from "./swarm.ts";
import { taskLineService, taskMachineSetting } from "./task-machines.ts";
import type { TurnCause } from "./restart-pickup.ts";

const CAP_FRESH_MS = 60_000;
const RETRY_START_MS = 5_000;

export interface SwarmWiring {
  dataDir: string;
  store: Store;
  machineSizes: MachineSizeBook;
  threadStarters: ThreadStarters;
  accountBattery: AccountBattery;
  batteryAccounts: () => BatteryAccount[];
  openerFrom: (threadId: string) => string | undefined;
  startTurn: (botId: string, text: string, opts: { threadId: string; onTurnSettled?: (ran?: boolean) => void; onDispatchError?: (message: string) => void; cardContinuation?: boolean; unattended?: boolean; cause?: TurnCause }) => Promise<unknown>;
  unattended?: (threadId: string) => boolean;
  threadBusy: (botId: string, threadId: string) => boolean;
  helping?: (threadId: string) => boolean;
  waiting?: (threadId: string) => boolean;
  stopped?: (threadId: string) => boolean;
  report?: (botId: string, threadId: string, start: () => Promise<unknown>) => Promise<unknown>;
  markInternalTurn: (threadId: string) => void;
  capabilityActive: (capability: unknown) => boolean;
  dogThreadLimit: () => number;
  changed?: (parentThreadId: string) => void;
  held?: (startedAt: number) => boolean;
  cut?: () => boolean;
  turnHold?: (threadId: string) => SwarmHold | undefined;
  now?: () => number;
}

export function installSwarm(deps: SwarmWiring) {
  const { dataDir, store } = deps;
  const now = deps.now ?? Date.now;
  const book = new SwarmBook(join(dataDir, "swarms.json"), now);
  const note = (text: string) => notePlacement(dataDir, `[swarm] ${text}`);
  let lineCap: { at: number; cap: number } | undefined;
  let capReading = false;
  const reports = reportSender({
    now,
    rows: (threadId) => store.activePath(threadId),
    stopped: deps.stopped,
    cut: deps.cut,
    note,
  });

  const held = (record: SwarmRecord) => deps.held?.(record.startedAt) === true;
  const liveOpen = () => book.open().filter((record) => !held(record));
  const liveRunning = () => book.running().filter(({ record }) => !held(record));
  const working = (botId: string, threadId: string) => deps.threadBusy(botId, threadId) || deps.helping?.(threadId) === true;
  const paused = (record: SwarmRecord, part: SwarmPart) =>
    part.state === "running" && part.threadId !== undefined && !working(record.botId, part.threadId) && deps.waiting?.(part.threadId) === true;

  const readCap = () => {
    if (capReading || (lineCap && now() - lineCap.at < CAP_FRESH_MS)) return;
    const line = taskLineService();
    if (!line) return;
    capReading = true;
    void line.line().then(
      (view) => {
        const cap = (view as { settings?: { cap?: unknown } }).settings?.cap;
        if (typeof cap === "number" && cap > 0) lineCap = { at: now(), cap };
      },
      (error: Error) => note(`task line cap unread: ${error.message}`),
    ).finally(() => { capReading = false; });
  };

  const limits = (): Limits => {
    const setting = swarmSetting(dataDir);
    let home = setting.parallel;
    if (taskMachineSetting(dataDir).enabled) {
      readCap();
      if (lineCap) home = Math.min(home, lineCap.cap);
    }
    return { home, perSwarm: Math.min(setting.perSwarm, home), room: dogRoom, paused };
  };

  const dogRoom = (botId: string) => {
    const parts = new Set(liveRunning().filter(({ record, part }) => record.botId === botId && !paused(record, part)).map(({ part }) => part.threadId));
    const busyElsewhere = store.tasks(botId).filter((task) => !parts.has(task.threadId) && deps.threadBusy(botId, task.threadId)).length;
    return deps.dogThreadLimit() - KEPT_FOR_PERSON - busyElsewhere - parts.size;
  };

  const resting = (accounts: readonly BatteryAccount[]) => (account: BatteryAccount, model: string) =>
    deps.accountBattery.restOf(account, accounts, model) !== undefined;

  const selectionFor = (record: SwarmRecord, index: number): ModelSelection | undefined => {
    const sender = store.bot(record.botId);
    if (!sender) return undefined;
    const parent = (store.projectBotForTask(sender.id, record.parentThreadId) ?? sender).modelSelection;
    const accounts = deps.batteryAccounts();
    const routed = deps.accountBattery.route(parent, accounts, record.parentThreadId);
    const preferred = deps.accountBattery.preferredFor(record.parentThreadId);
    return partSelection({ parent: routed, key: `${record.id}:${index}`, accounts, usage: latestPlanRow, resting: resting(accounts), now: now(), pinned: sender.accountPinned === true, ...(preferred ? { preferred } : {}) });
  };

  const launch = (record: SwarmRecord, index: number) => {
    const part = record.parts[index]!;
    const sender = store.bot(record.botId);
    if (!sender || !part.instruction) { book.failedToStart(record, index, "the dog or its instruction is gone"); return; }
    let threadId = part.threadId;
    let instanceId = part.instanceId;
    if (!threadId || !store.taskByThread(sender.id, threadId)) {
      const selection = selectionFor(record, index);
      if (!selection) { book.failedToStart(record, index, "the dog is gone"); return; }
      const sameAsDog = selection.instanceId === sender.modelSelection.instanceId && selection.model === sender.modelSelection.model;
      const task = store.createTask(sender.id, part.title, false, undefined,
        { botId: sender.id, name: sender.name, kind: "work", threadId: record.parentThreadId, at: now() }, undefined, sameAsDog ? undefined : selection);
      if (!task) { book.failedToStart(record, index, "it couldn't be opened"); return; }
      if (part.machine) deps.machineSizes.setTaskSize(sender.id, task.threadId, part.machine);
      deps.threadStarters.set(task.threadId, deps.openerFrom(record.parentThreadId));
      threadId = task.threadId;
      instanceId = selection.instanceId;
    }
    const partThread = threadId;
    book.launched(record, index, partThread, instanceId ?? sender.modelSelection.instanceId);
    deps.changed?.(record.parentThreadId);
    note(`${record.id.slice(0, 8)} part ${index + 1}/${record.parts.length} on ${instanceId} in ${partThread.slice(0, 8)}${part.tries ? ` (try ${part.tries + 1})` : ""}`);
    void deps.startTurn(sender.id, part.instruction, { threadId: partThread, unattended: deps.unattended?.(record.parentThreadId) === true, onTurnSettled: () => settledSoon(partThread) }).catch((error: Error & { status?: number }) => {
      const began = store.activePath(partThread).some((message) => message.role === "user");
      if (error.status === 409 && !began) {
        const state = book.requeue(partThread, error.message);
        note(`${record.id.slice(0, 8)} part ${index + 1} ${state === "waiting" ? "waits to start again" : "gave up"}: ${error.message}`);
        if (state === "failed") after();
        else setTimeout(pump, RETRY_START_MS).unref?.();
        return;
      }
      book.ended(partThread, "failed", undefined, `it couldn't start: ${error.message}`);
      after();
    });
  };

  let pumping = false;
  const pump = () => {
    if (pumping) return;
    pumping = true;
    try {
      if (!swarmSetting(dataDir).enabled) {
        for (const record of liveOpen()) record.parts.forEach((part, index) => { if (part.state === "waiting") book.failedToStart(record, index, "swarm mode was turned off before it started"); });
        return;
      }
      for (const { record, index } of nextLaunches(liveOpen(), limits())) launch(record, index);
    } finally {
      pumping = false;
    }
  };

  const settle = (threadId: string, quietCheck: boolean): boolean => {
    const record = book.partOf(threadId);
    const part = record?.parts.find((entry) => entry.threadId === threadId);
    if (!record || !part || part.state !== "running" || record.gatheredAt !== undefined || held(record)) return false;
    if (!store.taskByThread(record.botId, threadId)) return ended(record, book.ended(threadId, "failed", undefined, DELETED));
    if (working(record.botId, threadId) || deps.waiting?.(threadId) === true) { book.quiet(threadId, false); return false; }
    const path = store.activePath(threadId);
    const since = part.launchedAt ?? record.startedAt;
    const outcome = childOutcome(path, since);
    if (outcome.state === "done") return ended(record, book.ended(threadId, "done", outcome.reply));
    if (!quietCheck) return false;
    const lastAt = path.at(-1)?.at ?? since;
    const quietFor = Math.min(book.quiet(threadId, true) ?? 0, now() - lastAt);
    if (quietFor < QUIET_PART_MS) return false;
    return ended(record, book.ended(threadId, "failed", undefined, outcome.state === "failed" ? outcome.why : NO_REPLY));
  };

  const ended = (record: SwarmRecord, result: SwarmRecord | undefined): boolean => {
    if (result) deps.changed?.(record.parentThreadId);
    return Boolean(result);
  };

  const stopFrom = (botId: string, parentThreadId: string, only?: readonly string[]) => {
    const stopped = book.stopFrom(botId, parentThreadId, only);
    if (!stopped.length) return stopped;
    for (const swarm of stopped) note(`${swarm.id.slice(0, 8)} stopped from ${parentThreadId.slice(0, 8)}: ${swarm.done} done, ${swarm.stopped} stopped, ${swarm.unstarted} never started`);
    deps.changed?.(parentThreadId);
    pump();
    return stopped;
  };

  const gather = () => {
    reports.check();
    if (deps.cut?.()) return;
    for (const record of liveOpen()) book.pause(record.id, record.parts.some((part) => paused(record, part)));
    const due = book.due().filter((record) => !held(record));
    for (const record of due) if (!store.bot(record.botId)) book.gathered(record.id);
    passOn(due.filter((record) => store.bot(record.botId)), false);
    passOn(liveOpen().filter((record) => store.bot(record.botId) && !due.includes(record) && interimDue(record, now(), (part) => paused(record, part))), true);
  };

  const passOn = (records: readonly SwarmRecord[], interim: boolean) => {
    const byParent = new Map<string, SwarmRecord[]>();
    for (const record of records) {
      const key = `${record.botId}\0${record.parentThreadId}`;
      byParent.set(key, [...(byParent.get(key) ?? []), record]);
    }
    for (const [parent, found] of byParent) {
      const { botId, parentThreadId } = found[0]!;
      const batch = `${parent}\0${interim ? "interim" : "results"}\0${found.map((record) => record.id).join(",")}`;
      const parentBusy = () => deps.threadBusy(botId, parentThreadId) || deps.waiting?.(parentThreadId) === true;
      if (!reports.ready(parent, batch) || parentBusy()) continue;
      const heard = found.filter((record) => record.sending && reportHeard(store.activePath(parentThreadId), record.sending.at));
      if (heard.length) {
        for (const record of heard) book.delivered(record.id, record.sending!.interim === true);
        continue;
      }
      const text = (found.some((record) => record.sending) ? CUT_REPORT_NOTE : "") + gatherText(found, now(), interim);
      if (!interim) for (const record of found) book.seal(record.id);
      if (found.some((record) => !record.announced)) {
        store.appendMessage(parentThreadId, { role: "bot", kind: "activity", tool: { name: gatherLine(found, interim), ok: true } });
        for (const record of found) book.announced(record.id);
      }
      deps.markInternalTurn(parentThreadId);
      note(`gathering ${found.map((record) => record.id.slice(0, 8)).join(",")} into ${parentThreadId.slice(0, 8)}${interim ? " while parts wait" : ""} (${text.length} chars)`);
      for (const record of found) book.sending(record.id, interim);
      const delivered = () => { for (const record of found) book.delivered(record.id, interim); };
      reports.send(parent, batch, parentThreadId, (turn) => {
        const report = () => deps.startTurn(botId, text, { threadId: parentThreadId, cardContinuation: true, cause: { kind: "redelivered" }, onTurnSettled: turn.settled, onDispatchError: turn.failed });
        return deps.report ? deps.report(botId, parentThreadId, report) : report();
      }, { busy: parentBusy, started: delivered, notStarted: () => { for (const record of found) book.unsent(record.id); }, abandon: delivered });
    }
  };

  const after = () => {
    pump();
    gather();
  };

  const settledSoon = (threadId: string) => {
    for (const delay of SWARM_SETTLE_RETRIES_MS) {
      setTimeout(() => { if (settle(threadId, false)) after(); }, delay).unref?.();
    }
  };

  const watch = () => {
    for (const { part } of liveRunning()) settle(part.threadId!, true);
    after();
  };

  const timer = setInterval(watch, SWARM_WATCH_MS);
  timer.unref?.();
  setTimeout(watch, 5_000).unref?.();

  const start = (sender: { id: string }, threadId: string, input: Parameters<SwarmBook["create"]>[2]) => {
    if (book.openFor(sender.id).filter((record) => !held(record) && takesSwarmSlot(record)).length >= OPEN_SWARMS_PER_DOG) return { ok: false as const, status: 409, error: SWARM_TOO_MANY };
    const record = book.create(sender.id, threadId, input);
    const shown = limits();
    pump();
    note(`${record.id.slice(0, 8)} started by ${sender.id.slice(0, 8)} in ${threadId.slice(0, 8)}: ${record.parts.length} parts, ${shown.perSwarm} at once, ${shown.home} across the home`);
    return { ok: true as const, record, text: startedSwarmWords(record, shown) };
  };

  INTERNAL_ROUTES.push(createSwarmRoute({
    active: deps.capabilityActive,
    chosen: (sender) => swarmChosen(swarmSetting(dataDir), sender.id),
    insideTask: (sender, threadId) => startedFromTask(store.taskByThread(sender.id, threadId)?.openedBy, sender.id),
    turnHold: (threadId) => deps.turnHold?.(threadId),
    start,
  }));
  ROUTES.push(createSwarmSettingRoutes({
    read: () => swarmSetting(dataDir),
    save: (setting) => { const saved = saveSwarmSetting(dataDir, setting); pump(); return saved; },
    open: () => book.open(),
    recent: () => book.list().filter((record) => record.gatheredAt !== undefined).slice(-10),
  }));

  return { book, start, pump, watch, stopFrom, runningFrom: (parentThreadId: string) => liveRunning().filter(({ record }) => record.parentThreadId === parentThreadId).length, stop: () => clearInterval(timer) };
}

export function swarmOn(dataDir: string, store: Pick<Store, "taskByThread" | "groupByThread">, botId: string, threadId: string): boolean {
  return swarmChosen(swarmSetting(dataDir), botId) && !store.groupByThread(threadId) &&
    !startedFromTask(store.taskByThread(botId, threadId)?.openedBy, botId);
}
