import { folderExclusions, folderMounts, legacyWorkFolderScope, startWorkFolderMounts } from "./work-folder-mounts.mjs";
import { projectPreviousCloudBackup } from "./previous-backup-compat.mjs";
import { randomBytes } from "node:crypto";
import { createArchiver, serveArchive } from "./archive.mjs";
import { launcherOwnsNoFile } from "./archive-launcher.mjs";
import { archiveCompatible, rebuildsMessages, takesMessagesLater } from "./archive-capability.mjs";
import { fileIsUnopened } from "./archive-ownership.mjs";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SWITCH_DRAIN_FILE, devCodeWatcher, holdNewTurns, homeActivity, letNewTurnsStart } from "./dev-code.mjs";
import { CLOUD_HOME_MARKER, noteHomeHealth, outputTail, pushedCodeFellBack, shouldFallBackFromPushed } from "./home-health.mjs";
import { seedIncluded } from "./included.mjs";
import { SAVE_STATUS_PATH, saveRecorder, slowCopies, writeSaveStatus } from "./save-status.mjs";
import { RESTORE_POINTS, appRelease, upgradeFrom, upgradeKeeper } from "./restore-points.mjs";
import { FINAL_SAVE_MS, collectGarbageWithin, createHttpStore, settleWithin, snapshot } from "./sync.mjs";
import { BOOT_RESTORE_PARALLEL, MESSAGES_DB, pieceSpread, messagesCanComeLater, restoredFirst, restoresLater, startRestore } from "./restore-engine.mjs";
import { restoreUntilDone } from "./restore-until-done.mjs";
import { switchLauncher } from "./launcher-switch.mjs";
import { pinFolderHelper } from "./folder-helper.mjs";
import { holdStopsWhileRestoring } from "./restore-signals.mjs";
import { MESSAGES_REBUILDING, excludingAlso, mayCarryMessages, mayLeaveMessagesOut, readCarryNote, readMessagesSaves } from "./messages-carry.mjs";
import { chosenSaveEngine, ENGINE_SAVE_PARALLEL, SaveEngineFailed } from "./save-engine.mjs";
import { machineUptimeSeconds, startTiming, whenServerAnswers } from "./start-timing.mjs";
import { mountsBesideRestore } from "./start-order.mjs";
import { failedPushedCode, rememberFailedPushedCode, serverRecovery } from "./server-recovery.mjs";

const DATA = process.env.HOME || "/data";
const SCRATCH = "/tmp/laterdog-sync";
const MEMORY_SCRATCH = "/run/laterdog-sync";
const SERVER_DIR = "/app/dist-server";
const LAUNCHER = join(SERVER_DIR, "cloud-home-start.js");
const DEV_CODE_DIR = "/tmp/laterdog-dev-server";
const HEALTH_DIR = process.env.LATERDOG_HOME || join(process.env.HOME || "/data", ".laterdog");
const SERVER_PORT = Number(process.env.LATERDOG_SERVER_PORT || 8799);
const PUSHED_CODE_GRACE_MS = 30_000;
const INTERVAL_MS = Number(process.env.LATERDOG_SYNC_INTERVAL_MS || 60_000);
const SAVE_BUDGET_MS = Math.max(5_000, INTERVAL_MS - 15_000);
const FINAL_SAVE_BUDGET_MS = FINAL_SAVE_MS - 30_000;
const GC_EVERY_SAVES = Number(process.env.LATERDOG_GC_EVERY_SAVES || 30);
const CLEANUP_BUDGET_MS = 15_000;
const KEPT_RESTORE_POINTS = Number(process.env.LATERDOG_RESTORE_POINTS || RESTORE_POINTS);
const RESTORE_PARALLEL = Number(process.env.LATERDOG_RESTORE_PARALLEL || BOOT_RESTORE_PARALLEL);
const APP = appRelease();
const LATER_RESTORE_WAIT_MS = 120_000;

function log(message) {
  process.stderr.write(`laterdog home: ${message}\n`);
}

function dogOwner() {
  for (const line of readFileSync("/etc/passwd", "utf8").split("\n")) {
    const [user, , uid, gid] = line.split(":");
    if (user === "dog") return { uid: Number(uid), gid: Number(gid) };
  }
  throw new Error("the dog user is missing from this image");
}

async function main() {
  const timing = startTiming({ machineUp: await machineUptimeSeconds() });
  const url = process.env.LATERDOG_STATE_URL;
  const token = process.env.LATERDOG_STATE_TOKEN;
  const store = url && token ? createHttpStore(url, token) : null;
  const recovery = serverRecovery({ image: LAUNCHER, failed: await failedPushedCode(HEALTH_DIR) });
  const devCode = store && process.env.LATERDOG_DEV_CODE === "1"
    ? devCodeWatcher({ store, base: SERVER_DIR, root: DEV_CODE_DIR, log, onCode: (next) => reload(next), refuse: (hash) => recovery.refuses(hash),
      activity: () => homeActivity({ secret: process.env.LATERDOG_CLOUD_BOOTSTRAP_SECRET, port: SERVER_PORT }),
      drain: (holdMs) => holdNewTurns(SWITCH_DRAIN_FILE, Date.now() + holdMs),
      undrain: () => letNewTurnsStart(SWITCH_DRAIN_FILE),
    })
    : null;
  const firstCode = devCode ? devCode.first() : Promise.resolve(null);
  let letLaterRestore;
  const serverAnswered = new Promise((resolve) => { letLaterRestore = resolve; });
  setTimeout(() => letLaterRestore(), LATER_RESTORE_WAIT_MS).unref();
  const placement = store ? await store.workFolderPlacement() : null;
  const mounts = folderMounts(DATA, placement);
  const capabilities = { workFolders: mounts.length > 0 };
  const exclude = MESSAGES_REBUILDING.reduce((kept, path) => excludingAlso(kept, path), mounts.length ? folderExclusions(mounts) : undefined);
  const exactScope = legacyWorkFolderScope(DATA, placement);
  const environment = { ...process.env };
  let child = null;
  const pinHelper = (from) => pinFolderHelper(from).then(
    (path) => { process.env.LATERDOG_FOLDER_HELPER = environment.LATERDOG_FOLDER_HELPER = path; },
    (error) => log(`the folder helper of ${from} could not be pinned: ${error.message}`),
  );
  const early = mountsBesideRestore({
    code: firstCode,
    compatible: (launcher) => store ? archiveCompatible(launcher, capabilities) : Promise.resolve(true),
    pin: (launcher) => pinHelper(launcher ?? LAUNCHER),
    mount: () => startWorkFolderMounts({ home: DATA, placement, mounts, owner: dogOwner(), server: SERVER_DIR,
      onLost: () => { log("Work folder transport stopped; restarting the coordinator."); if (child) child.kill("SIGTERM"); else process.exit(1); },
    }),
  });
  let manifest = null;
  let upgraded = null;
  let restoring = null;
  let messagesLater = false;
  let rebuildable = false;
  if (store) {
    const restoreStore = placement?.mode === "folders" ? { ...store, async manifest() {
      const current = await store.manifest();
      return current && projectPreviousCloudBackup(current, placement);
    } } : store;
    const owner = dogOwner();
    const held = holdStopsWhileRestoring({ log });
    timing.mark("work folder placement");
    const read = await restoreUntilDone(async () => ({ manifest: await restoreStore.manifest() }), { log });
    manifest = read.manifest;
    timing.mark("reading the save list");
    messagesLater = messagesCanComeLater(manifest);
    rebuildable = messagesLater && !manifest.entries.some((entry) => entry.path === MESSAGES_DB);
    restoring = manifest ? startRestore({ root: DATA, manifest, pieces: store.pieces, owner, exclude, exactScope, later: restoresLater(Date.now(), { messagesLater }), laterAfter: serverAnswered, scratch: MEMORY_SCRATCH, parallel: RESTORE_PARALLEL, log }) : null;
    const booted = restoring ? await restoring.boot : null;
    timing.mark("files needed to start");
    const servingFrom = Date.now();
    if (restoring?.pending().has(MESSAGES_DB)) {
      void restoring.want([MESSAGES_DB]).then(() => {
        const line = `messages.db is back ${Math.round((Date.now() - servingFrom) / 100) / 10} s after the files needed to start; the home served meanwhile`;
        log(line);
        noteHomeHealth(HEALTH_DIR, line, { owner, home: DATA });
      });
    }
    const signalled = held.release();
    upgraded = upgradeFrom(manifest, APP);
    const restoredLine = booted ? `restored ${booted.files} files needed to start in ${Math.round(booted.ms / 1000)} s after ${booted.attempts} attempt(s)${pieceSpread(booted.pieceMs) ? `, pieces ${pieceSpread(booted.pieceMs)}` : ""}; ${restoring.pending().size} more come back while the home serves` : "a new home: nothing to restore";
    log(restoredLine);
    for (const note of [...read.notes, ...(booted?.notes ?? []), ...signalled.map(({ signal, at }) => `${signal} arrived ${Math.round((at - Date.now() + read.ms + (booted?.ms ?? 0)) / 1000)} s into the restore and was held until it finished`), restoredLine]) noteHomeHealth(HEALTH_DIR, note, { owner, home: DATA });
    restoring?.done.then((all) => {
      const line = `restored all ${all.files} files (${Math.round(all.bytes / 1e6)} MB) in ${Math.round(all.ms / 1000)} s, peak engine memory ${Math.round(all.peakMemoryBytes / 1e6)} MB${all.kept.length ? `; kept the newer copy the home wrote of ${all.kept.length} file(s), first ${all.kept[0]}` : ""}`;
      log(line);
      noteHomeHealth(HEALTH_DIR, line, { owner, home: DATA });
    }, () => {});
    if (upgraded) log(`${APP} replaces ${upgraded.app ?? "an earlier version"}; keeping a restore point before the first save`);
  } else {
    log("no state store: this home keeps nothing across restarts");
  }
  timing.mark("restore notes");
  const included = await seedIncluded(process.env.LATERDOG_HOME || join(DATA, ".laterdog"), { key: process.env.LATERDOG_INCLUDED_KEY, api: process.env.LATERDOG_INCLUDED_API }, dogOwner());
  if (included === "seeded" || included === "replaced") log("included later.dog AI, voice and decisions are ready");
  timing.mark("included services");
  if (store && !await archiveCompatible(LAUNCHER, capabilities)) throw new Error("the image cannot serve the active home storage format");
  timing.mark("checking the image's server");
  if (messagesLater && restoring?.pending().has(MESSAGES_DB)) environment.LATERDOG_MESSAGES_LATER = "1";
  const readyFor = async (next) => {
    delete environment.LATERDOG_MESSAGES_REBUILD;
    if (rebuildable && !existsSync(join(DATA, MESSAGES_DB))) {
      if (await rebuildsMessages(next)) {
        environment.LATERDOG_MESSAGES_LATER = environment.LATERDOG_MESSAGES_REBUILD = "1";
        return;
      }
      delete environment.LATERDOG_MESSAGES_LATER;
      log("this server cannot bring messages.db back from the chat objects; it starts with an empty one and fills each chat from its object as it checks it");
      return;
    }
    if (!restoring?.pending().has(MESSAGES_DB) || await takesMessagesLater(next)) return;
    log("this server reads messages.db as it starts; starting it once messages.db is back");
    await restoring.want([MESSAGES_DB]);
  };
  const archiveCodexSessions = process.env.LATERDOG_ARCHIVE_CODEX_SESSIONS === "1";
  const archiver = store ? createArchiver({ root: DATA, store, owner: dogOwner(), log, archiveCodexSessions, canRemove: async (file, entry) => {
    const launcher = child;
    if (!await launcherOwnsNoFile(launcher, entry)) return false;
    const clear = await fileIsUnopened(file, { asOwner: dogOwner(), launcherPid: launcher.pid, maxDescriptors: 50_000 });
    return clear && launcher === child && launcher.exitCode === null && launcher.signalCode === null;
  } }) : null;
  const archive = archiver ? await serveArchive(restoring ? restoredFirst(archiver, restoring, log) : archiver, { token: environment.LATERDOG_CLOUD_ARCHIVE_TOKEN = randomBytes(32).toString("hex") }) : null;
  if (archive) environment.LATERDOG_CLOUD_ARCHIVE_URL = archive.url;
  if (archiver) void archiver.loadIndex().catch((error) => log(`archive index not loaded early: ${error.message}`));
  delete environment.LATERDOG_STATE_URL;
  delete environment.LATERDOG_STATE_TOKEN;
  delete environment.LATERDOG_SYNC_INTERVAL_MS;
  delete environment.LATERDOG_GC_EVERY_SAVES;
  delete environment.LATERDOG_RESTORE_POINTS;
  delete environment.LATERDOG_INCLUDED_KEY;
  delete environment.LATERDOG_INCLUDED_API;
  timing.mark("archive service");
  const { offered, pushed } = await early.chosen;
  timing.mark("pushed server code");
  if (offered && !pushed) log("the pushed server cannot serve the active home storage format; using this image");
  if (pushed) log(`running pushed server code ${pushed.hash.slice(0, 12)}${pushed.label ? ` (${pushed.label})` : ""}`);
  let launcher = pushed?.launcher ?? LAUNCHER;
  let launcherHash = pushed?.hash ?? null;
  timing.mark("checking the pushed server");
  const { folders: folderMount, ms: mountedMs } = await early.mounted;
  timing.mark("waiting for the work folders");
  if (folderMount) log(`work folders mounted ${Math.round(mountedMs / 100) / 10} s after the start script began, beside the restore`);
  if (folderMount) {
    environment.LATERDOG_WORK_FOLDER_LAYOUT = folderMount.file;
    environment.LATERDOG_WORK_FOLDER_CHECKPOINT_SOCKET = folderMount.checkpoint;
  }
  let reloading = false;
  let running = null;
  let saves = 0;
  let cleanupLeft = false;
  let resumeAfter;
  const restorePoints = upgradeKeeper(store, upgraded, { app: APP, limit: KEPT_RESTORE_POINTS, log });
  const saveStatus = saveRecorder({ write: (status) => writeSaveStatus(SAVE_STATUS_PATH, status) });
  let restoredAll = !restoring;
  let messagesSavedFrom = null;
  let saveEngine = null;
  const willCarryMessages = async () => mayCarryMessages({
    note: await readCarryNote(HEALTH_DIR),
    savedFrom: messagesSavedFrom,
    entry: manifest?.entries.find((candidate) => candidate.path === MESSAGES_DB),
    serverTakesMessagesLater: await takesMessagesLater(launcher),
  });
  let leftOut = false;
  const leavesMessagesOut = async () => mayLeaveMessagesOut({
    saves: await readMessagesSaves(HEALTH_DIR),
    note: await readCarryNote(HEALTH_DIR),
    serverRebuilds: await rebuildsMessages(launcher),
  });
  const save = ({ final = false } = {}) => {
    if (!store || (!final && !restoredAll) || !existsSync(join(DATA, CLOUD_HOME_MARKER))) return Promise.resolve();
    if (running) return running;
    const saveStarted = Date.now();
    let carriedMessages = false;
    running = restorePoints.keep()
      .then(async () => {
        void saveStatus.started({ final });
        const carry = new Map(restoring ? restoring.pending() : []);
        let saveExclude = exclude;
        const entry = manifest?.entries.find((candidate) => candidate.path === MESSAGES_DB);
        const leaving = !carry.has(MESSAGES_DB) && await leavesMessagesOut();
        if (leaving !== leftOut) {
          leftOut = leaving;
          const line = leaving ? "saves leave messages.db out: every chat's object holds every message, and a restart brings messages.db back from them" : "saves copy messages.db again";
          log(line);
          noteHomeHealth(HEALTH_DIR, line, { owner: dogOwner(), home: DATA });
        }
        if (leaving) saveExclude = excludingAlso(exclude, MESSAGES_DB);
        else if (final && !carry.has(MESSAGES_DB) && entry && await willCarryMessages()) {
          carry.set(MESSAGES_DB, entry);
          saveExclude = excludingAlso(exclude, MESSAGES_DB);
          carriedMessages = true;
          const line = "the last save keeps messages.db as last saved: every chat's object holds what was written since, and the next start brings it back from them";
          log(line);
          noteHomeHealth(HEALTH_DIR, line, { owner: dogOwner(), home: DATA });
        }
        const options = { scratch: SCRATCH, memoryScratch: MEMORY_SCRATCH, onCopy: (copy) => void saveStatus.copying(copy), exclude: saveExclude, exactScope, carry: carry.size ? carry : null, app: APP, budgetMs: final ? FINAL_SAVE_BUDGET_MS : SAVE_BUDGET_MS, resumeAfter };
        return snapshot(DATA, store, manifest, { ...options, engine: chosenSaveEngine(HEALTH_DIR), parallel: ENGINE_SAVE_PARALLEL, onEngine: (child) => { saveEngine = final ? null : child; } }).catch((error) => {
          if (!(error instanceof SaveEngineFailed) || (stopping && !final)) throw error;
          log(`${error.message}; this save runs in the home's own process`);
          return snapshot(DATA, store, manifest, { ...options, engine: "node" });
        });
      })
      .then(async (result) => {
        void saveStatus.finished(result);
        for (const line of slowCopies(result.copies)) log(line);
        manifest = result.manifest;
        resumeAfter = result.resumeAfter;
        if (!carriedMessages && !result.deferred && !result.unsaved.includes(MESSAGES_DB) && manifest?.entries.some((candidate) => candidate.path === MESSAGES_DB)) messagesSavedFrom = saveStarted;
        if (result.written) log(`saved (${result.uploaded} changed files)`);
        if (result.unsaved.length) log(`could not save ${result.unsaved.length} file(s) this time, first ${result.unsaved[0]} (${result.unsavedReason}); the next save tries again`);
        if (result.deferred) log(`${result.deferred} changed file(s) wait for the next save, which carries on where this one stopped`);
        saves += 1;
        if (final || stopping || (!cleanupLeft && saves % GC_EVERY_SAVES !== 0)) return;
        try {
          const cleanup = await collectGarbageWithin(store, manifest, { pending: restorePoints.pending(), budgetMs: CLEANUP_BUDGET_MS, stopped: () => stopping });
          cleanupLeft = !cleanup.finished;
          if (cleanup.removed) log(`removed ${cleanup.removed} saved pieces nothing uses any more${cleanupLeft ? "; the next save removes more" : ""}`);
        } catch (error) {
          log(`cleanup failed: ${error.message}`);
        }
      })
      .catch((error) => {
        void saveStatus.failed(error);
        log(`save failed: ${error.message}`);
      })
      .finally(() => {
        running = null;
      });
    return running;
  };
  restoring?.done.then(() => {
    restoredAll = true;
    void save();
  }, () => {});
  const timer = setInterval(() => void save(), INTERVAL_MS);
  const alive = () => child && child.exitCode === null && child.signalCode === null;
  let stopping = false;
  let shuttingDown = null;
  const shutdown = (code, signal) => {
    stopping = true;
    if (shuttingDown) return shuttingDown;
    shuttingDown = (async () => {
      clearInterval(timer);
      devCode?.stop();
      await archive?.close();
      await restoring?.stop();
      if (running && saveEngine && saveEngine.exitCode === null && await willCarryMessages()) {
        const line = "stopping: the save under way is cut short, since the last save keeps messages.db as last saved";
        log(line);
        noteHomeHealth(HEALTH_DIR, line, { owner: dogOwner(), home: DATA });
        saveEngine.kill("SIGKILL");
      }
      const finished = await settleWithin((running ?? Promise.resolve()).then(() => save({ final: true })), FINAL_SAVE_MS);
      if (finished === "late") log(`the last save did not finish within ${FINAL_SAVE_MS / 1000} seconds; stopping anyway`);
      await folderMount?.stop();
      process.exit(code ?? (signal ? 1 : 0));
    })();
    return shuttingDown;
  };
  const forward = (signal) => () => {
    stopping = true;
    reloading = false;
    if (alive()) child.kill(signal);
  };
  process.on("SIGTERM", forward("SIGTERM"));
  process.on("SIGINT", forward("SIGINT"));
  let startedAt = 0;
  const stderrTail = outputTail();
  let answered = false;
  const stopped = async (code, signal) => {
    if (reloading) return;
    const plan = recovery.after({ stopping, code, signal, launcher, hash: launcherHash, answered });
    if (plan.action === "restart") {
      const said = plan.launcher === LAUNCHER && launcher !== LAUNCHER && shouldFallBackFromPushed({ stopping, code, signal, elapsedMs: Date.now() - startedAt, graceMs: PUSHED_CODE_GRACE_MS })
        ? pushedCodeFellBack({ code, signal, tail: stderrTail.text() })
        : plan.line;
      log(said);
      noteHomeHealth(HEALTH_DIR, said, { owner: dogOwner(), home: DATA });
      if (plan.failedHash) await rememberFailedPushedCode(HEALTH_DIR, plan.failedHash).catch(() => {});
      if (plan.launcher !== launcher) void pinHelper(plan.launcher);
      launcher = plan.launcher;
      launcherHash = plan.hash;
      devCode?.running(plan.hash);
      start();
      return;
    }
    log(`the launcher stopped (exit code ${code ?? "none"}, signal ${signal ?? "none"})${plan.why ? `; ${plan.why}` : ""}`);
    await shutdown(code, signal);
  };
  const start = () => {
    startedAt = Date.now();
    stderrTail.clear();
    answered = false;
    const mine = spawn(process.execPath, ["--no-global-search-paths", launcher], { stdio: ["inherit", "inherit", "pipe", "ipc"], env: environment });
    child = mine;
    const running = launcher;
    const runningHash = launcherHash;
    void whenServerAnswers(SERVER_PORT, { alive: () => child === mine && mine.exitCode === null && mine.signalCode === null }).then((ok) => {
      if (!ok || child !== mine) return;
      answered = true;
      recovery.answered(running, runningHash);
    });
    child.stderr.on("data", (chunk) => {
      process.stderr.write(chunk);
      stderrTail.push(chunk);
    });
    child.on("exit", stopped);
  };
  const reload = async (next) => {
    if (stopping) return false;
    if (archive && !await archiveCompatible(next.launcher, capabilities)) {
      log("the pushed server cannot serve the active home storage format; keeping the current server");
      return false;
    }
    await readyFor(next.launcher);
    if (stopping || !alive()) return false;
    reloading = true;
    const switched = await switchLauncher({
      previous: child,
      carryOn: () => !stopping && reloading,
      start: () => {
        letNewTurnsStart(SWITCH_DRAIN_FILE);
        void pinHelper(next.launcher);
        launcher = next.launcher;
        launcherHash = next.hash;
        reloading = false;
        log(`running pushed server code ${next.hash.slice(0, 12)}${next.label ? ` (${next.label})` : ""}`);
        start();
      },
      save: () => (running ?? Promise.resolve()).then(() => save()),
    });
    if (!switched && stopping) await shutdown(0, null);
    return switched;
  };
  timing.mark("work folders");
  letNewTurnsStart(SWITCH_DRAIN_FILE);
  await readyFor(launcher);
  timing.mark("waiting for messages.db");
  start();
  timing.mark("starting the server");
  devCode?.start();
  const first = child;
  void whenServerAnswers(SERVER_PORT, { alive: () => child === first && alive() }).then((answered) => {
    letLaterRestore();
    if (!answered) return;
    timing.mark("server start until it answered");
    const line = timing.line(timing.sinceStart());
    log(line);
    noteHomeHealth(HEALTH_DIR, line, { owner: dogOwner(), home: DATA });
  });
}

main().catch((error) => {
  log(`could not start: ${error.message}`);
  process.exit(1);
});
