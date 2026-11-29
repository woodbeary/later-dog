import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { addressed } from "./restore-engine.mjs";
import { MEMORY_MARGIN_BYTES, SAVE_PARALLEL, copiedSomewhere, copyPlaces, diskFree, failureReason, finishSnapshot, memoryAvailable, usableFolder } from "./sync.mjs";

export const SAVE_ENGINE = "/app/cloud/bin/laterdog-save";
export const REASON_HEADER = "laterdog-reason";

export const SAVE_ENGINE_SWITCH = "save-engine";

export class SaveEngineFailed extends Error {}

export function chosenSaveEngine(folder, { engine = SAVE_ENGINE, exists = existsSync, read = readFileSync } = {}) {
  let chosen = "";
  try {
    chosen = read(join(folder, SAVE_ENGINE_SWITCH), "utf8").trim();
  } catch {}
  return chosen !== "node" && exists(engine) ? engine : "node";
}

async function servedPieces(store) {
  const server = createServer(async (request, response) => {
    const hash = request.url.slice(1);
    try {
      if (request.method === "HEAD") {
        response.writeHead((await store.has(hash)) ? 200 : 404);
        response.end();
        return;
      }
      const parts = [];
      for await (const part of request) parts.push(part);
      await store.put(hash, Buffer.concat(parts));
      response.writeHead(201);
      response.end();
    } catch (error) {
      response.writeHead(503, { [REASON_HEADER]: failureReason(error) });
      response.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return { pieces: { url: `http://127.0.0.1:${server.address().port}/` }, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

async function prepared(previousFile, previous, requestFile, request) {
  try {
    if (previousFile) await writeFile(previousFile, JSON.stringify(previous), { mode: 0o600 });
    await writeFile(requestFile, JSON.stringify(request), { mode: 0o600 });
  } catch (error) {
    throw new SaveEngineFailed(`the save engine has no room to start: ${failureReason(error)}`);
  }
}

async function engineEnvironment(pieces) {
  const { url, host } = await addressed(pieces.url);
  const environment = { PATH: process.env.PATH ?? "/usr/bin:/bin", LATERDOG_SAVE_PIECES: url };
  if (host) environment.LATERDOG_SAVE_HOST = host;
  if (pieces.token) environment.LATERDOG_SAVE_TOKEN = pieces.token;
  return environment;
}

export async function engineSnapshot(root, store, previous, { engine = SAVE_ENGINE, scratch, memoryScratch, now = Date.now, clock = () => performance.now(), app, budgetMs = Infinity, freeBytes = diskFree, availableMemory = memoryAvailable, memoryMarginBytes = MEMORY_MARGIN_BYTES, onCopy, resumeAfter, parallel = SAVE_PARALLEL, exclude, exactScope, carry, work = tmpdir(), onEngine } = {}) {
  if (exclude && !Array.isArray(exclude.paths)) throw new SaveEngineFailed("the save engine needs mounted folders named by folderExclusions");
  if (exactScope && (!exactScope.visible || typeof exactScope.visible !== "object")) throw new SaveEngineFailed("the save engine needs a working folder scope made by legacyWorkFolderScope");
  const deadline = now() + budgetMs;
  if (scratch) await mkdir(scratch, { recursive: true, mode: 0o700 });
  if (scratch) await usableFolder(scratch);
  const placesFor = copyPlaces({ scratch, memoryScratch, freeBytes, availableMemory, memoryMarginBytes });
  const copies = [];
  let heldOnDiskBytes = 0;
  let heldInMemoryBytes = 0;
  const folder = await mkdtemp(join(work, "laterdog-save-")).catch((error) => { throw new SaveEngineFailed(`the save engine has no room to start: ${failureReason(error)}`); });
  const served = store.pieces ? null : await servedPieces(store);
  try {
    const previousFile = previous ? join(folder, "previous.json") : null;
    const output = join(folder, "entries.json");
    const requestFile = join(folder, "request.json");
    await prepared(previousFile, previous, requestFile, {
      root,
      output,
      previous: previousFile,
      exclude: exclude?.paths ?? null,
      scope: exactScope?.visible ?? null,
      deadline: Number.isFinite(deadline) ? deadline : null,
      clock: now === Date.now ? "own" : "ask",
      parallel,
      resumeAfter: resumeAfter ?? null,
      databases: Boolean(scratch),
    });
    const environment = await engineEnvironment(store.pieces ?? served.pieces);
    let finished = null;
    let failure = null;
    let replies = Promise.resolve();
    const copying = new Map();
    const exited = await new Promise((resolve) => {
      const child = spawn(engine, [requestFile], { stdio: ["pipe", "pipe", "inherit"], env: environment });
      onEngine?.(child);
      child.stdin.on("error", () => {});
      child.once("error", (error) => { failure = { error: error.message }; resolve(null); });
      child.once("exit", (code, signal) => resolve({ code, signal }));
      const answer = (message) => { if (child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`); };
      const copy = async ({ copy: id, path, size }) => {
        const file = join(root, path);
        try {
          const places = await placesFor(file, { size });
          if (places.length === 0) return answer({ copied: id, reason: "no room for a copy" });
          const copyStarted = clock();
          const copied = await copiedSomewhere(file, places, onCopy, path);
          if (!copied) return answer({ copied: id, reason: "no room for a copy" });
          const bytes = (await stat(copied.copy)).size;
          if (copied.place === "disk") heldOnDiskBytes = Math.max(heldOnDiskBytes, bytes);
          else heldInMemoryBytes = Math.max(heldInMemoryBytes, bytes);
          copying.set(id, { copy: copied.copy, timing: { path, place: copied.place, bytes, copyMs: Math.round(clock() - copyStarted) }, hashStarted: clock() });
          answer({ copied: id, file: copied.copy });
        } catch (error) {
          answer(error?.code === "ENOENT" ? { copied: id } : { copied: id, reason: failureReason(error) });
        }
      };
      const hashed = async ({ hashed: id, ok }) => {
        const held = copying.get(id);
        copying.delete(id);
        if (!held) return;
        if (ok) copies.push({ ...held.timing, hashMs: Math.round(clock() - held.hashStarted) });
        await rm(held.copy, { force: true }).catch(() => {});
      };
      createInterface({ input: child.stdout }).on("line", (line) => {
        let event;
        try { event = JSON.parse(line); } catch { return; }
        if (event.clock) answer({ now: now() });
        else if (event.copy !== undefined) replies = replies.then(() => copy(event));
        else if (event.hashed !== undefined) replies = replies.then(() => hashed(event));
        else if (typeof event.error === "string") failure = event;
        else if (event.finished) finished = event;
      });
    });
    await replies;
    for (const held of copying.values()) await rm(held.copy, { force: true }).catch(() => {});
    if (!finished) {
      if (failure?.refused) throw new Error(failure.error);
      throw new SaveEngineFailed(`the save engine stopped: ${failure?.error ?? `exit code ${exited?.code ?? "none"}, signal ${exited?.signal ?? "none"}`}`);
    }
    const entries = JSON.parse(await readFile(output, "utf8"));
    return {
      ...(await finishSnapshot(store, previous, { entries, uploaded: finished.uploaded, unsaved: finished.unsaved, unsavedReason: finished.unsavedReason ?? undefined, deferred: finished.deferred, lastStarted: finished.lastStarted ?? undefined, copies, heldOnDiskBytes, heldInMemoryBytes, carry, app, now })),
      engine: { name: "rust", peakMemoryBytes: finished.peakMemoryBytes, cpuMs: finished.cpuMs },
    };
  } finally {
    await served?.close();
    await rm(folder, { recursive: true, force: true });
  }
}
