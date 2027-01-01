import { projectDependents, releaseGuestProject } from "./engine-folder-release.ts";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ENGINE_FOLDER_STATE, FOLDER_GONE_EXIT, FolderGone, guestFolderDir, retireEmptyGuestFolder, syncFolder, type EngineWorkFolder } from "./engine-folder-sync.ts";
import {
  busyMessage,
  CHECKOUT_LOCK,
  checkoutLockArgs,
  FOLDER_TIMEOUT_PREFIX,
  holderNow,
  LOCK_CONFLICT_EXIT,
  liveHolder,
  lockTrySeconds,
  reclaimStaleLock,
  removeHolder,
  staleHolderMs,
  touchHolder,
  writeHolder,
  type LockHolder,
} from "./folder-lock-holder.ts";

const entry = fileURLToPath(import.meta.url);

export const LOCK_WAIT_MS = 2 * 60_000;
const HOLDER_TOUCH_INTERVAL_MS = 15_000;

export class FolderBusy extends Error {}

export async function runLocked(path: string, state: string, input: string, waitMs = LOCK_WAIT_MS, action: "locked" | "save-locked" = "locked"): Promise<void> {
  const dir = guestFolderDir(path, state);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const initialReclaim = await reclaimStaleLock(dir, path);
  if (initialReclaim.status === "reclaimed") {
    process.stderr.write(`reclaimed stale working folder checkout lock on ${path} (pid ${initialReclaim.holder.pid}, ${initialReclaim.holder.program})\n`);
  }
  const giveUpAt = Date.now() + waitMs;
  for (;;) {
    const code = await new Promise<number | null>((ok, fail) => {
      const child = spawn(
        "flock",
        checkoutLockArgs(join(dir, CHECKOUT_LOCK), lockTrySeconds(giveUpAt - Date.now()), [process.execPath, entry, action, path, state]),
        { stdio: ["pipe", "inherit", "inherit"] },
      );
      child.once("error", fail);
      child.stdin.on("error", () => {});
      child.once("close", ok);
      child.stdin.end(input);
    });
    if (code === 0) return;
    if (code === FOLDER_GONE_EXIT) throw new FolderGone("The assigned working folder is deleted or was never published in durable storage: " + path);
    if (code !== LOCK_CONFLICT_EXIT) throw new Error("Working folder checkout did not complete");
    const reclaimed = await reclaimStaleLock(dir, path);
    if (reclaimed.status === "reclaimed") {
      process.stderr.write(`reclaimed stale working folder checkout lock on ${path} (pid ${reclaimed.holder.pid}, ${reclaimed.holder.program})\n`);
      continue;
    }
    if (Date.now() >= giveUpAt) throw new FolderBusy(busyMessage(path, liveHolder(dir)));
  }
}

async function lockedWork(action: string, path: string, state: string, input: string, dataRoot: string): Promise<void> {
  const dir = guestFolderDir(path, state);
  const holder = holderNow(action);
  writeHolder(dir, holder);
  const holdLimitMs = staleHolderMs();
  const abort = new AbortController();
  const timer = setTimeout(() => {
    abort.abort(new Error(`${FOLDER_TIMEOUT_PREFIX} after ${Math.max(1, Math.round(holdLimitMs / 1000))} s`));
  }, holdLimitMs);
  timer.unref();
  try {
    await lockedSync(action, path, state, input, dataRoot, dir, holder, abort.signal);
  } finally {
    clearTimeout(timer);
    removeHolder(dir, process.pid);
  }
}

async function flushRegistered(file: string, name: string, state: string): Promise<void> {
  const binding = JSON.parse(readFileSync(file, "utf8")) as EngineWorkFolder;
  if (guestFolderDir(binding.path, state) !== join(state, name))
    throw new Error("Invalid guest working folder registration");
  try {
    await runLocked(binding.path, state, "", LOCK_WAIT_MS, "save-locked");
  } catch (error) {
    if (error instanceof FolderGone) {
      process.stderr.write(`skipped a working folder that is deleted or was never published in durable storage, so there is nothing to save it into: ${binding.path}\n`);
      return;
    }
    if (!(error instanceof FolderBusy)) throw error;
    process.stderr.write(`skipped a working folder another checkout holds; its saved copy stays in durable storage: ${binding.path}\n`);
  }
}

async function main() {
  const [, , action, path, state = ENGINE_FOLDER_STATE] = process.argv;
  const dataRoot = process.env.LATERDOG_FOLDER_DATA_ROOT ?? "/data";
  if (action === "release-member" && path) {
    const expected = JSON.parse(Buffer.from(process.argv[5] ?? "", "base64url").toString("utf8")) as { uri:string; guest:string };
    for (const binding of projectDependents(path,state)) await runLocked(binding.path,state,JSON.stringify(binding));
    await runLocked(path,state,JSON.stringify({release:expected}));
    return;
  }
  if (action === "retire-empty" && path) {
    try {
      if (!await retireEmptyGuestFolder(path, state)) throw new Error("Missing working folder head");
      process.stdout.write(JSON.stringify({ ok: true }) + "\n");
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, errno: (error as NodeJS.ErrnoException).code ?? "EIO" }) + "\n");
    }
    return;
  }
  if (action === "turn-files" && path && /^[a-zA-Z0-9_-]{1,16000}$/.test(path)) {
    const { runGuestCheckpoint } = await import("./engine-turn-files.ts");
    const result = await runGuestCheckpoint(JSON.parse(Buffer.from(path, "base64url").toString("utf8")));
    process.stdout.write(JSON.stringify({ result: result ?? null }) + "\n");
    return;
  }
  if (action === "flush-all") {
    if (!existsSync(state)) return;
    let unsaved: unknown;
    for (const name of readdirSync(state)) {
      if (!/^[a-f0-9]{64}$/.test(name)) continue;
      const file = join(state, name, "grant.json");
      if (!existsSync(file)) continue;
      try {
        await flushRegistered(file, name, state);
      } catch (error) {
        process.stderr.write(`could not save the working folder registered at ${file}\n`);
        unsaved ??= error;
      }
    }
    if (unsaved) throw unsaved;
    return;
  }
  if (!["locked", "save-locked", "hydrate", "checkpoint"].includes(action) || !path)
    throw new Error("Unknown working folder operation");
  let input = "";
  for await (const bytes of process.stdin) {
    input += bytes.toString();
    if (input.length > 32768) throw new Error("Working folder capability is too large");
  }
  if (action === "locked" || action === "save-locked") await lockedWork(action, path, state, input, dataRoot);
  else await runLocked(path, state, input);
}

async function lockedSync(
  action: string,
  path: string,
  state: string,
  input: string,
  dataRoot: string,
  dir: string,
  holder: LockHolder,
  signal: AbortSignal,
): Promise<void> {
  const file = join(dir, "grant.json");
  if (!input && (!existsSync(file) || !lstatSync(path, { throwIfNoEntry: false }) && await retireEmptyGuestFolder(path, state, true))) return;
  const payload = input ? JSON.parse(input) : undefined;
  if (payload?.release) {
    await releaseGuestProject(path, state, payload.release.uri, payload.release.guest, undefined, dataRoot);
    process.stdout.write(JSON.stringify({released:true})+"\n");
    return;
  }
  const binding: EngineWorkFolder = input
    ? {
        path,
        grant: payload.grant ?? payload,
        ...(payload.aliases !== undefined ? { aliases: payload.aliases } : {}),
        ...(payload.linkProjects !== undefined ? { linkProjects: payload.linkProjects } : {}),
      }
    : JSON.parse(readFileSync(file, "utf8"));
  let last = 0;
  let lastTouch = Date.now();
  const result = await syncFolder(binding, state, signal, () => {
    if (signal.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Working folder synchronization was cancelled");
    }
    const now = Date.now();
    if (now - last > 1000) {
      process.stderr.write("folder-progress\n");
      last = now;
    }
    if (now - lastTouch >= HOLDER_TOUCH_INTERVAL_MS) {
      touchHolder(dir, holder, now);
      lastTouch = now;
    }
  }, dataRoot, action === "save-locked" ? "save" : "checkout");
  process.stdout.write(JSON.stringify(result) + "\n");
}

if (import.meta.main)
  void main().catch((e: Error) => {
    console.error(e.message);
    process.exitCode = e instanceof FolderGone ? FOLDER_GONE_EXIT : 1;
  });
