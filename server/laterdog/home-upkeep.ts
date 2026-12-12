import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { chatTempDir, chatTempName, chatTempRoot, sweepChatTemps, tidyChatTemp, usedBy, type ChatTempSweep } from "./chat-temp.ts";
import { budgetUpkeep, type UpkeepRun, type UpkeepStep } from "./budget-upkeep.ts";
import { DELETED_CHAT_FOLDERS, removeDeletedChatFolders, startDeletedChatFolders } from "./deleted-chat-folders.ts";
import { createHomeSpace, type BudgetArea, type HomeSpace, type SpaceLevel } from "./disk-budget.ts";
import { floorWatch } from "./disk-floor.ts";
import { fileLadderStore, rebuildableSteps } from "./disk-ladder.ts";
import { openPaths, readHomeProcesses } from "./home-processes.ts";
import type { WorkspaceTask } from "./janitor.ts";
import { readProcesses } from "./process-reaper.ts";
import { REPO_CACHE_ROOT, sweepUnsharedCaches } from "./shared-clones.ts";
import { pruneCachesInBackground } from "./space-maker.ts";
import { startSpaceWatch, type SpaceWatch, type SpaceWatchDeps } from "./space-watch.ts";
import { endLeftovers, LEFTOVER_MODE } from "./turn-leftovers.ts";
import { turnUpkeep } from "./turn-upkeep.ts";

export interface HomeUpkeepDeps {
  subscribe(listener: (event: { type: string; threadId: string }) => void): void;
  atWork(threadId: string): boolean;
  chats(): WorkspaceTask[];
  chatsInSlices?: () => Promise<WorkspaceTask[]>;
  dataDir: string;
  home: string;
  workspacesDir: string;
  remoteWorkFolders?: boolean;
  storeChanges(listener: (change: { type: string; threadId?: string }) => void): void;
  tempRoot?: string;
  log?: (line: string) => void;
  space?: () => HomeSpace | null;
  steps?: () => UpkeepStep[];
  areaBytes?: () => Partial<Record<BudgetArea, number>> | null;
  onLevel?: (space: HomeSpace, previous: SpaceLevel | null) => void;
  onUpkeep?: (run: UpkeepRun) => void;
  measureAreas?: () => void;
  repoCacheRoot?: string;
  watch?: Pick<SpaceWatchDeps, "sampleMs" | "safetyMs" | "settleMs" | "quietGapMs" | "now">;
}

export interface HomeUpkeep {
  warning(): string | null;
  watch: SpaceWatch;
  lastRun(): UpkeepRun | null;
  clean(): Promise<UpkeepRun | null>;
  stop(): void;
}

const TURN_ENDS = new Set(["turn.completed", "session.exited"]);
export const AREA_MEASURE_GAP_MS = 30 * 60_000;

const mb = (bytes: number) => `${Math.round(bytes / 1024 ** 2)} MB`;

export function liveTempSweep(atWork: (threadId: string) => boolean): ChatTempSweep {
  const all = readHomeProcesses();
  return {
    atWork,
    engineAlive: (name) => all.some((proc) => proc.mark !== null && chatTempName(proc.mark) === name),
    inUse: usedBy(all.flatMap((proc) => [proc.cwd, ...openPaths(proc.pid)]), all.map((proc) => proc.argv)),
  };
}

function hasEntries(dir: string): boolean {
  try { return readdirSync(dir).length > 0; } catch { return false; }
}

export function emptyTempAfterTurn(root: string, threadId: string, sweep: () => ChatTempSweep, log: (line: string) => void): void {
  if (!hasEntries(chatTempDir(root, threadId))) return;
  const cleared = tidyChatTemp(root, chatTempName(threadId), sweep());
  if (cleared.removed.length) log(`laterdog home: chat ${threadId.slice(0, 8)} finished its turn; removed ${cleared.removed.length} temp item(s) nothing was using, freed ${mb(cleared.freed)}`);
}

export function startHomeUpkeep(deps: HomeUpkeepDeps): HomeUpkeep {
  const log = deps.log ?? ((line: string) => console.log(line));
  const root = deps.tempRoot ?? chatTempRoot();
  const emptyTemp = (threadId: string) => emptyTempAfterTurn(root, threadId, () => liveTempSweep(deps.atWork), log);
  deps.subscribe(turnUpkeep({ atWork: deps.atWork, endLeftovers: (mark) => endLeftovers({ mark, mode: LEFTOVER_MODE }), mode: LEFTOVER_MODE, emptyTemp, log }));
  const floor = floorWatch();
  const aside = join(deps.dataDir, DELETED_CHAT_FOLDERS);
  const stopDeleted = startDeletedChatFolders({ changes: deps.remoteWorkFolders ? () => {} : deps.storeChanges, workspaces: deps.workspacesDir, aside, log });
  let sliced: WorkspaceTask[] | null = null;
  const rebuildable = rebuildableSteps({
    prepare: deps.chatsInSlices ? async () => { sliced = await deps.chatsInSlices!(); } : undefined,
    chats: () => {
      const ready = sliced;
      sliced = null;
      return ready ?? deps.chats().map((chat) => ({ ...chat, busy: chat.busy || deps.atWork(basename(chat.dir)) }));
    },
    live: () => readProcesses(),
    openFiles: () => readHomeProcesses().flatMap((proc) => openPaths(proc.pid)),
    sweepTemp: () => {
      const temp = sweepChatTemps(root, liveTempSweep(deps.atWork));
      const caches = sweepUnsharedCaches(deps.repoCacheRoot ?? REPO_CACHE_ROOT());
      return { removed: [...temp.removed, ...caches.removed], freed: temp.freed + caches.freed };
    },
    pruneCaches: () => pruneCachesInBackground({ home: deps.home })?.freed ?? null,
    dropDeleted: (keepMs, now) => removeDeletedChatFolders(aside, now, keepMs).freed,
    store: fileLadderStore(join(deps.dataDir, "disk-ladder.json")),
  });
  const reader = deps.space ? null : createHomeSpace({ dataDir: deps.dataDir });
  const space = deps.space ?? (() => reader!.read());
  let lastRun: UpkeepRun | null = null;
  let measuredAt = Number.NEGATIVE_INFINITY;
  const now = deps.watch?.now ?? Date.now;
  const watch = startSpaceWatch({
    read: space,
    upkeep: async (reason, threadIds) => {
      if (deps.measureAreas && reason !== "turn" && now() - measuredAt >= AREA_MEASURE_GAP_MS) {
        measuredAt = now();
        try { deps.measureAreas(); } catch {}
      }
      const run = await budgetUpkeep({ space, steps: [...rebuildable, ...(deps.steps?.() ?? [])], areaBytes: deps.areaBytes, log, now }, reason, threadIds);
      lastRun = run;
      if (run.evicted) floor.climbed(run);
      deps.onUpkeep?.(run);
      return run;
    },
    onLevel: (current, previous) => {
      if (current.level !== "full") floor.climbed({ held: false });
      deps.onLevel?.(current, previous);
    },
    log,
    ...deps.watch,
  });
  deps.subscribe((event) => { if (TURN_ENDS.has(event.type)) watch.turnEnded(event.threadId); });
  return {
    warning: () => floor.warning(watch.last()),
    watch,
    lastRun: () => lastRun,
    clean: async () => {
      await watch.request("asked");
      return lastRun;
    },
    stop: () => {
      watch.stop();
      stopDeleted();
    },
  };
}
