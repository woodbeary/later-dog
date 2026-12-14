import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { MountDown } from "./laterdog/mount-guard.ts";
import { CaptureBuffer, capturePrompt, newCandidates, parseCandidates, type Candidate, type CaptureBatch, type CaptureTurn } from "./memory-capture.ts";
import { factIdentity, lineFactIdentity, notebookIdentities } from "./memory-entries.ts";
import { mergeTopicText } from "./memory-topics.ts";
import { applyMoves, MAX_MOVES, organizeCandidates, organizePrompt, parseMoves } from "./memory-organize.ts";
import { recordMemoryChange } from "./memory-journal.ts";
import { applyTidy, contradictionCandidates, contradictionPrompt, parseContradictions, planChanges, planTidy, type Contradiction } from "./memory-tidy.ts";
import { appendMemoryArchive, ARCHIVE_TOPIC, dogFiles, ensureWorkspaceReady, listMemoryTopicsReady, memoryDate, memoryEntry, memoryTopicIndex, mountGuard, readMemoryFiles, updateMemory, workspaceDir, writeMemoryFile, writeMemoryTopic } from "./workspace.ts";

export const CAPTURE_MAX_TURNS = 6;
export const MODEL_TIMEOUT_MS = 60_000;
export const TIDY_CHECK_MS = 10 * 60_000;
export const MIN_ENTRIES_FOR_CONTRADICTIONS = 5;
const ARCHIVE_PATH = `memory/${ARCHIVE_TOPIC}`;
export const TOPIC_MAX_BYTES = 64 * 1024;
export const CAPTURE_RETRY_MS = [30_000, 120_000, 480_000] as const;
export const MAX_DEFERRED_BATCHES = 200;

export interface UpkeepEngine {
  generateText?: (prompt: string, options?: { signal?: AbortSignal }) => Promise<string>;
}

export interface UpkeepBot {
  id: string;
  name: string;
  memoryUpkeep?: boolean;
  memoryEnabled?: boolean;
}

export function upkeepEnabled(bot: Pick<UpkeepBot, "memoryUpkeep" | "memoryEnabled"> | undefined): bot is UpkeepBot {
  return Boolean(bot) && bot!.memoryUpkeep !== false && bot!.memoryEnabled !== false;
}

export interface UpkeepDeps {
  bots: () => readonly UpkeepBot[];
  bot: (id: string) => UpkeepBot | undefined;
  engine: (botId: string) => UpkeepEngine | null;
  busy: (botId: string) => boolean;
  addToAboutMe: (from: { botId: string; botName: string }, texts: readonly string[]) => number;
  sourceLabel: (botId: string, threadId: string) => string;
  quietMs: () => number;
  tidyHour: () => number;
  now?: () => Date;
  log?: (line: string) => void;
  captureRetryMs?: readonly number[];
  shows?: (threadId: string, ask: string) => boolean;
  taught?: (batch: CaptureBatch, changes: readonly MemoryTextChange[]) => void;
}

export interface MemoryTextChange {
  path: string;
  before: string | null;
  after: string | null;
}

export interface TidyReport {
  at: number;
  expired: number;
  duplicates: number;
  superseded: number;
  deferred: number;
  organized?: number;
  contradictionsChecked: boolean;
  note?: string;
}

export interface CaptureReport {
  at: number;
  added: number;
  topics: number;
  aboutMe: number;
  organized?: number;
  note?: string;
}

interface UpkeepState {
  bots: Record<string, { lastTidy?: TidyReport; lastCapture?: CaptureReport; core?: string[] }>;
}

const MAX_CORE = 500;

function statePath(): string {
  return join(DATA_DIR, "memory-upkeep.json");
}

function loadState(): UpkeepState {
  try {
    const parsed = JSON.parse(readFileSync(statePath(), "utf8")) as UpkeepState;
    return parsed && typeof parsed.bots === "object" && parsed.bots ? parsed : { bots: {} };
  } catch {
    return { bots: {} };
  }
}

function saveState(state: UpkeepState): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    writeFileAtomic(statePath(), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  } catch {}
}

async function readRaw(botId: string, relative: string): Promise<string | null> {
  try {
    return await dogFiles.readText(join(workspaceDir(botId), relative));
  } catch (error) {
    if (error instanceof MountDown) throw error;
    return null;
  }
}

async function askModel(engine: UpkeepEngine, prompt: string): Promise<string | null> {
  if (!engine.generateText) return null;
  const expiry = AbortSignal.timeout(MODEL_TIMEOUT_MS);
  try {
    const answer = await Promise.race([
      engine.generateText(prompt, { signal: expiry }),
      new Promise<never>((_, reject) => expiry.addEventListener("abort", () => reject(new Error("timed out")), { once: true })),
    ]);
    return typeof answer === "string" ? answer : null;
  } catch {
    return null;
  }
}

export const NO_TEXT_ENGINE = "This dog's engine cannot make the quick background model call upkeep uses, so only expired notes and exact duplicates are tidied.";

export interface MemoryUpkeep {
  noteTurn(botId: string, threadId: string, turn: CaptureTurn): void;
  flushThread(threadId: string): void;
  dropBot(botId: string): void;
  capture(batch: CaptureBatch): Promise<CaptureReport>;
  tidy(botId: string): Promise<TidyReport>;
  status(botId: string): { lastTidy?: TidyReport; lastCapture?: CaptureReport; modelSteps: boolean };
  tick(): Promise<void>;
  start(): void;
  stop(): void;
  pause(): void;
  resume(): void;
  idle(): Promise<void>;
}

export function createMemoryUpkeep(deps: UpkeepDeps): MemoryUpkeep {
  const now = () => deps.now?.() ?? new Date();
  const log = (line: string) => deps.log?.(line);
  const inflight = new Set<Promise<unknown>>();
  const tidying = new Map<string, Promise<TidyReport>>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let paused = false;
  const deferred: CaptureBatch[] = [];
  const retries = new Map<CaptureBatch, ReturnType<typeof setTimeout>>();
  const tries = new WeakMap<CaptureBatch, number>();
  const defer = (batch: CaptureBatch) => {
    deferred.push(batch);
    if (deferred.length > MAX_DEFERRED_BATCHES) {
      const dropped = deferred.splice(0, deferred.length - MAX_DEFERRED_BATCHES);
      log(`memory upkeep: kept the newest ${MAX_DEFERRED_BATCHES} waiting captures and let ${dropped.length} older one(s) go`);
    }
  };
  const captureFailed = (batch: CaptureBatch, error: unknown) => {
    const attempt = tries.get(batch) ?? 0;
    const delay = (deps.captureRetryMs ?? CAPTURE_RETRY_MS)[attempt];
    if (!(error instanceof MountDown) || delay === undefined) {
      log(`memory upkeep: capture failed for ${batch.botId}: ${(error as Error).message}`);
      return;
    }
    tries.set(batch, attempt + 1);
    if (attempt === 0) log(`memory upkeep: ${batch.botId}'s folder is ${error.reason === "waking" ? "waking" : error.reason === "busy" ? "busy" : "not answering"}; capture tries again in ${Math.round(delay / 1000)} s`);
    const timer = setTimeout(() => {
      retries.delete(batch);
      if (paused) { defer(batch); return; }
      void track(capture(batch)).catch((retryError: unknown) => captureFailed(batch, retryError));
    }, delay);
    timer.unref?.();
    retries.set(batch, timer);
  };

  const record = (botId: string, patch: { lastTidy?: TidyReport; lastCapture?: CaptureReport }) => {
    const state = loadState();
    state.bots[botId] = { ...state.bots[botId], ...patch };
    saveState(state);
  };

  const track = <T>(promise: Promise<T>): Promise<T> => {
    inflight.add(promise);
    void promise.finally(() => inflight.delete(promise)).catch(() => undefined);
    return promise;
  };

  const shown = (batch: CaptureBatch) => batch.turns.filter((turn) => !turn.ask || (deps.shows?.(batch.threadId, turn.ask) ?? true));

  async function capture(whole: CaptureBatch): Promise<CaptureReport> {
    const bot = deps.bot(whole.botId);
    const at = now().getTime();
    const off: CaptureReport = { at, added: 0, topics: 0, aboutMe: 0, note: "upkeep is off" };
    if (!upkeepEnabled(bot)) return off;
    const batch = { ...whole, turns: shown(whole) };
    if (!batch.turns.length) return { at, added: 0, topics: 0, aboutMe: 0, note: "the turns were rewound before capture" };
    const engine = deps.engine(bot.id);
    if (!engine?.generateText) {
      const report = { at, added: 0, topics: 0, aboutMe: 0, note: NO_TEXT_ENGINE };
      record(bot.id, { lastCapture: report });
      return report;
    }
    await ensureWorkspaceReady(bot.id);
    const today = memoryDate(now());
    const answer = await askModel(engine, capturePrompt({
      botName: bot.name,
      turns: batch.turns,
      notebook: await readRaw(bot.id, "MEMORY.md") ?? "",
      today,
      topics: await readMemoryFiles(bot.id, () => memoryTopicIndex(bot.id)),
    }));
    if (answer === null) {
      const report = { at, added: 0, topics: 0, aboutMe: 0, note: "The capture call did not answer in time." };
      record(bot.id, { lastCapture: report });
      return report;
    }
    if (paused) {
      defer(batch);
      return { at, added: 0, topics: 0, aboutMe: 0, note: "deferred until the backup finishes" };
    }
    if (!upkeepEnabled(deps.bot(bot.id))) return off;
    const still = shown(batch);
    if (still.length < batch.turns.length) {
      for (const turn of still) buffer.add(batch.botId, batch.threadId, turn);
      return { at, added: 0, topics: 0, aboutMe: 0, note: "a turn was rewound during capture; the kept turns wait for the next capture" };
    }
    const changes: MemoryTextChange[] = [];
    const before = await readRaw(bot.id, "MEMORY.md");
    const archiveBefore = await readRaw(bot.id, ARCHIVE_PATH);
    const parsed = parseCandidates(answer, today);
    const fresh = newCandidates(parsed, before ?? "");
    const source = `${deps.sourceLabel(bot.id, batch.threadId)} (noticed)`;
    let added = 0;
    const byTopic = new Map<string, Candidate[]>();
    for (const candidate of fresh) {
      if (candidate.topic) {
        byTopic.set(candidate.topic, [...(byTopic.get(candidate.topic) ?? []), candidate]);
        continue;
      }
      if ((await updateMemory(bot.id, { action: "append", text: candidate.text, ...(candidate.until ? { until: candidate.until } : {}) }, { source, now: now() })).ok) added += 1;
    }
    const archiveAfter = await readRaw(bot.id, ARCHIVE_PATH);
    recordMemoryChange(bot.id, { path: ARCHIVE_PATH, actor: "upkeep", via: "capture", threadId: batch.threadId, before: archiveBefore, after: archiveAfter });
    changes.push({ path: ARCHIVE_PATH, before: archiveBefore, after: archiveAfter });
    if (added) {
      const after = await readRaw(bot.id, "MEMORY.md");
      recordMemoryChange(bot.id, { path: "MEMORY.md", actor: "upkeep", via: "capture", threadId: batch.threadId, before, after });
      changes.push({ path: "MEMORY.md", before, after });
    }
    const existing = new Map((await listMemoryTopicsReady(bot.id)).map((topic) => [topic.name.toLowerCase(), topic.name]));
    let topics = 0;
    for (const [wanted, candidates] of byTopic) {
      const name = existing.get(wanted) ?? wanted;
      const path = `memory/${name}`;
      const current = await readRaw(bot.id, path);
      if (current !== null && Buffer.byteLength(current, "utf8") > TOPIC_MAX_BYTES) continue;
      const seen = notebookIdentities(current ?? "");
      const lines = candidates
        .filter((candidate) => !seen.has(factIdentity(candidate.text)))
        .map((candidate) => memoryEntry(candidate.text, { source, now: now(), ...(candidate.until ? { until: candidate.until } : {}) }));
      if (!lines.length) continue;
      const title = name.replace(/\.md$/, "").replace(/-/g, " ");
      const aliases = [...new Set(candidates.flatMap((candidate) => candidate.topicAliases ?? []))];
      try {
        await writeMemoryTopic(bot.id, name, mergeTopicText(current, { title, aliases, lines }));
      } catch {
        continue;
      }
      const after = await readRaw(bot.id, path);
      recordMemoryChange(bot.id, { path, actor: "upkeep", via: "capture", threadId: batch.threadId, before: current, after });
      changes.push({ path, before: current, after });
      existing.set(name.toLowerCase(), name);
      topics += lines.length;
    }
    deps.taught?.(batch, changes.filter((change) => change.before !== change.after));
    const owner = batch.turns.every((turn) => turn.owner !== false);
    const aboutMe = owner ? deps.addToAboutMe({ botId: bot.id, botName: bot.name }, parsed.filter((c) => c.aboutUser).map((c) => c.text)) : 0;
    const organized = await organize(bot.id);
    const report: CaptureReport = { at, added, topics, aboutMe, organized };
    record(bot.id, { lastCapture: report });
    if (added || topics || aboutMe) log(`memory upkeep: noticed ${added} fact(s) for MEMORY.md, ${topics} for topic files and ${aboutMe} for About me — ${bot.name} (${bot.id}) from ${batch.threadId}`);
    return report;
  }

  const buffer = new CaptureBuffer({
    quietMs: deps.quietMs,
    maxTurns: CAPTURE_MAX_TURNS,
    onFlush: (batch) => {
      if (paused) {
        defer(batch);
        return;
      }
      void track(capture(batch)).catch((error: unknown) => captureFailed(batch, error));
    },
  });

  async function organize(botId: string): Promise<number> {
    const engine = deps.engine(botId);
    if (!engine?.generateText) return 0;
    const today = memoryDate(now());
    const state = loadState();
    const core = new Set(state.bots[botId]?.core ?? []);
    const first = await readRaw(botId, "MEMORY.md") ?? "";
    const candidates = organizeCandidates(first, today, core);
    if (!candidates.length) return 0;
    const answer = await askModel(engine, organizePrompt(candidates, await readMemoryFiles(botId, () => memoryTopicIndex(botId))));
    if (answer === null || paused || !upkeepEnabled(deps.bot(botId))) return 0;
    const before = await readRaw(botId, "MEMORY.md") ?? "";
    if (before !== first) return 0;
    const proposed = parseMoves(answer, candidates);
    if (proposed === null) return 0;
    const moved = new Set(proposed.map((move) => move.entry.line));
    const moves = proposed.slice(0, MAX_MOVES);
    const judgedCore = candidates.filter((entry) => !moved.has(entry.line)).map((entry) => factIdentity(entry.body));
    const saved = loadState();
    saved.bots[botId] = { ...saved.bots[botId], core: [...new Set([...(saved.bots[botId]?.core ?? []), ...judgedCore])].slice(-MAX_CORE) };
    saveState(saved);
    if (!moves.length) return 0;
    const { byTopic } = applyMoves(before, moves);
    const written = new Set<string>();
    const existing = new Map((await listMemoryTopicsReady(botId)).map((topic) => [topic.name.toLowerCase(), topic.name]));
    let count = 0;
    for (const [wanted, group] of byTopic) {
      const name = existing.get(wanted) ?? wanted;
      const path = `memory/${name}`;
      const current = await readRaw(botId, path);
      const seen = notebookIdentities(current ?? "");
      const lines = group.lines.filter((line) => !seen.has(lineFactIdentity(line)));
      if (lines.length) {
        try {
          await writeMemoryTopic(botId, name, mergeTopicText(current, { title: name.replace(/\.md$/, "").replace(/-/g, " "), aliases: group.aliases, lines }));
        } catch (error) {
          log(`memory upkeep: could not write ${path}; kept its entries in MEMORY.md: ${(error as Error).message}`);
          continue;
        }
        recordMemoryChange(botId, { path, actor: "upkeep", via: "organize", before: current, after: await readRaw(botId, path) });
      }
      existing.set(name.toLowerCase(), name);
      written.add(wanted);
      count += group.lines.length;
    }
    if (!written.size) return 0;
    const { text } = applyMoves(before, moves.filter((move) => written.has(move.topic)));
    await writeMemoryFile(botId, text);
    recordMemoryChange(botId, { path: "MEMORY.md", actor: "upkeep", via: "organize", before, after: await readRaw(botId, "MEMORY.md") });
    log(`memory upkeep: moved ${count} entr${count === 1 ? "y" : "ies"} from MEMORY.md into topic files for ${deps.bot(botId)?.name ?? botId}`);
    return count;
  }

  async function appendArchive(botId: string, archived: readonly string[]): Promise<void> {
    const archiveBefore = await readRaw(botId, ARCHIVE_PATH);
    await appendMemoryArchive(botId, archived);
    recordMemoryChange(botId, { path: ARCHIVE_PATH, actor: "upkeep", via: "tidy", before: archiveBefore, after: await readRaw(botId, ARCHIVE_PATH) });
  }

  async function runTidy(botId: string): Promise<TidyReport> {
    const bot = deps.bot(botId);
    const at = now().getTime();
    const today = memoryDate(now());
    const stopped: TidyReport = { at, expired: 0, duplicates: 0, superseded: 0, deferred: 0, contradictionsChecked: false, note: "Memory upkeep is off or paused; no further changes were made." };
    if (paused || !upkeepEnabled(bot)) return stopped;
    await ensureWorkspaceReady(botId);
    const organized = await organize(botId);
    if (paused || !upkeepEnabled(deps.bot(botId))) return stopped;
    const first = await readRaw(botId, "MEMORY.md") ?? "";
    const engine = deps.engine(botId);
    const candidates = contradictionCandidates(first, today);
    let contradictions: Contradiction[] = [];
    let contradictionsChecked = false;
    let note: string | undefined;
    if (!engine?.generateText) note = NO_TEXT_ENGINE;
    else if (candidates.length < MIN_ENTRIES_FOR_CONTRADICTIONS) note = `Contradictions are checked from ${MIN_ENTRIES_FOR_CONTRADICTIONS} notes on.`;
    else {
      const answer = await askModel(engine, contradictionPrompt(candidates));
      if (answer === null) note = "The contradiction check did not answer in time.";
      else {
        contradictions = parseContradictions(answer, candidates.length);
        contradictionsChecked = true;
      }
    }
    if (paused || !upkeepEnabled(deps.bot(botId))) return stopped;
    const before = await readRaw(botId, "MEMORY.md") ?? "";
    if (before !== first && contradictions.length) {
      contradictions = [];
      note = "The notes changed during the check; contradictions wait for the next tidy-up.";
    }
    const plan = planTidy(before, today, contradictions);
    if (planChanges(plan)) {
      const { text, archived } = applyTidy(before, plan, today);
      if (archived.length) await appendArchive(botId, archived);
      await writeMemoryFile(botId, text);
      recordMemoryChange(botId, { path: "MEMORY.md", actor: "upkeep", via: "tidy", before, after: await readRaw(botId, "MEMORY.md") });
    }
    let topicExpired = 0;
    let topicDuplicates = 0;
    for (const topic of await listMemoryTopicsReady(botId)) {
      if (topic.name === ARCHIVE_TOPIC) continue;
      const path = `memory/${topic.name}`;
      const topicBefore = await readRaw(botId, path);
      if (topicBefore === null) continue;
      const topicPlan = planTidy(topicBefore, today);
      if (!planChanges(topicPlan)) continue;
      const tidied = applyTidy(topicBefore, topicPlan, today);
      if (tidied.archived.length) await appendArchive(botId, tidied.archived);
      await writeMemoryTopic(botId, topic.name, tidied.text);
      recordMemoryChange(botId, { path, actor: "upkeep", via: "tidy", before: topicBefore, after: await readRaw(botId, path) });
      topicExpired += topicPlan.expired.length;
      topicDuplicates += topicPlan.duplicates.length;
    }
    const report: TidyReport = {
      at,
      expired: plan.expired.length + topicExpired,
      duplicates: plan.duplicates.length + topicDuplicates,
      superseded: plan.superseded.length,
      deferred: plan.deferred,
      ...(organized ? { organized } : {}),
      contradictionsChecked,
      ...(note ? { note } : {}),
    };
    record(botId, { lastTidy: report });
    if (report.expired || report.duplicates || report.superseded || organized) log(`memory upkeep: tidied ${bot?.name ?? botId} — ${report.expired} expired, ${report.duplicates} duplicate(s), ${report.superseded} contradicted`);
    return report;
  }

  function tidy(botId: string): Promise<TidyReport> {
    const running = tidying.get(botId);
    if (running) return running;
    const promise = track(runTidy(botId)).finally(() => tidying.delete(botId));
    tidying.set(botId, promise);
    return promise;
  }

  function due(botId: string): boolean {
    const current = now();
    if (current.getHours() < deps.tidyHour()) return false;
    const last = loadState().bots[botId]?.lastTidy?.at;
    return !last || memoryDate(new Date(last)) < memoryDate(current);
  }

  function forgetGoneBots(present: ReadonlySet<string>): void {
    const state = loadState();
    const gone = Object.keys(state.bots).filter((id) => !present.has(id));
    if (!gone.length) return;
    for (const id of gone) delete state.bots[id];
    saveState(state);
  }

  async function tick(): Promise<void> {
    if (paused) return;
    const bots = deps.bots();
    if (bots.length) forgetGoneBots(new Set(bots.map((bot) => bot.id)));
    for (const bot of bots) {
      if (paused) return;
      if (!upkeepEnabled(bot) || deps.busy(bot.id) || !due(bot.id)) continue;
      if (mountGuard.trouble(workspaceDir(bot.id))) continue;
      try {
        await tidy(bot.id);
      } catch (error) {
        if (error instanceof MountDown) continue;
        log(`memory upkeep: tidy failed for ${bot.id}: ${(error as Error).message}`);
      }
    }
  }

  return {
    noteTurn(botId, threadId, turn) {
      if (!upkeepEnabled(deps.bot(botId))) return;
      if (!turn.person.trim() && !turn.bot.trim()) return;
      buffer.add(botId, threadId, turn);
    },
    flushThread: (threadId) => buffer.flush(threadId),
    dropBot: (botId) => buffer.dropBot(botId),
    capture: (batch) => track(capture(batch)),
    tidy,
    status(botId) {
      const { lastTidy, lastCapture } = loadState().bots[botId] ?? {};
      return { ...(lastTidy ? { lastTidy } : {}), ...(lastCapture ? { lastCapture } : {}), modelSteps: Boolean(deps.engine(botId)?.generateText) };
    },
    tick,
    start() {
      if (timer) return;
      timer = setInterval(() => void tick(), TIDY_CHECK_MS);
      timer.unref?.();
      const first = setTimeout(() => void tick(), 60_000);
      first.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      for (const pending of retries.values()) clearTimeout(pending);
      retries.clear();
    },
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
      for (const batch of deferred.splice(0)) {
        void track(capture(batch)).catch((error: unknown) => captureFailed(batch, error));
      }
    },
    async idle() {
      while (inflight.size) await Promise.allSettled(inflight);
    },
  };
}
