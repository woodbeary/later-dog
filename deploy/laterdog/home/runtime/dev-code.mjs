import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { access, chmod, cp, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

export const DEV_CODE_POLL_MS = 3_000;
export const DEV_CODE_HAND_OVER_MS = 5 * 60_000;
export const HANDS_OVER = "hand-over";
export const DEV_CODE_DRAIN_LEASE_MS = 15_000;
export const SWITCH_DRAIN_FILE = "/run/laterdog-switch-drain.json";
export const DEV_CODE_LAUNCHER = "cloud-home-start.js";
export const HOME_ACTIVITY_PATH = "/api/cloud/activity";
const HOME_ACTIVITY_TIMEOUT_MS = 5_000;
const run = promisify(execFile);

export async function unpackDevCode({ hash, bytes, base, root }) {
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== hash) throw new Error(`the pushed server code does not match its hash (${actual.slice(0, 12)} is not ${hash.slice(0, 12)})`);
  const dir = join(root, hash.slice(0, 16));
  const launcher = join(dir, DEV_CODE_LAUNCHER);
  if (await access(launcher).then(() => true, () => false)) return launcher;
  const staging = `${dir}.unpacking`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(root, { recursive: true, mode: 0o755 });
  await cp(base, staging, { recursive: true, preserveTimestamps: true });
  const archive = join(root, `${hash}.tgz`);
  await writeFile(archive, bytes);
  try {
    await run("tar", ["--no-same-owner", "--no-same-permissions", "-xzf", archive, "-C", staging]);
    await run("chmod", ["-R", "go-w", staging]);
  } finally {
    await rm(archive, { force: true });
  }
  await access(join(staging, DEV_CODE_LAUNCHER));
  await rm(dir, { recursive: true, force: true });
  await cp(staging, dir, { recursive: true, preserveTimestamps: true });
  await rm(staging, { recursive: true, force: true });
  return launcher;
}

export async function holdNewTurns(path, until) {
  const staging = `${path}.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    const handle = await open(staging, "wx", 0o644);
    try { await handle.writeFile(`${JSON.stringify({ until })}\n`); } finally { await handle.close(); }
    await chmod(staging, 0o644);
    await rename(staging, path);
  } catch (error) {
    await rm(staging, { force: true }).catch(() => {});
    throw error;
  }
}

export function letNewTurnsStart(path) {
  rmSync(path, { force: true });
}

export async function homeActivity({ secret, port, timeoutMs = HOME_ACTIVITY_TIMEOUT_MS }) {
  if (!secret) return { idle: true, away: true };
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(24).toString("base64url");
  const signature = createHmac("sha256", secret).update(`v1\n${timestamp}\n${nonce}\nGET\n${HOME_ACTIVITY_PATH}`).digest("base64url");
  const response = await fetch(`http://127.0.0.1:${port}${HOME_ACTIVITY_PATH}`, {
    headers: { "x-laterdog-cloud-timestamp": timestamp, "x-laterdog-cloud-nonce": nonce, "x-laterdog-cloud-signature": `v1=${signature}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status === 404) return { idle: true, away: false };
  if (!response.ok) return { idle: false, away: false };
  const activity = await response.json().catch(() => null);
  return { idle: (activity?.restartCuts ?? activity?.busy) === false, away: activity?.present === false };
}

export function switchRule(when) {
  return when === "away" || when === HANDS_OVER ? when : null;
}

export function switchesNow(when, { quiet, away }) {
  if (when === "away") return quiet && away;
  return quiet || when === HANDS_OVER;
}

export function devCodeWatcher({ store, base, root, log, onCode, refuse = () => false, activity = async () => ({ idle: true, away: true }), drain = async () => {}, undrain = async () => {}, now = Date.now, intervalMs = DEV_CODE_POLL_MS, handOverMs = DEV_CODE_HAND_OVER_MS, leaseMs = DEV_CODE_DRAIN_LEASE_MS, unpack = unpackDevCode }) {
  let offered = null;
  let refused = null;
  let busy = false;
  let ticking = false;
  let waiting = null;
  let timer = null;
  const short = (hash) => hash.slice(0, 12);
  const check = async () => {
    if (busy) return null;
    busy = true;
    try {
      const pointer = await store.devCode();
      if (!pointer || pointer.hash === offered) return { cancel: true };
      if (pointer.hash === waiting?.code.hash) {
        const rule = switchRule(pointer.when);
        return rule === (waiting.code.when ?? null) ? null : { rule };
      }
      if (refuse(pointer.hash)) {
        if (refused !== pointer.hash) log(`pushed server code ${short(pointer.hash)} stopped before it first answered here, so it is not started again; push a fixed bundle`);
        refused = pointer.hash;
        return { cancel: true };
      }
      const launcher = await unpack({ hash: pointer.hash, bytes: await store.devBundle(pointer.hash), base, root });
      return { launcher, hash: pointer.hash, label: pointer.label, ...(switchRule(pointer.when) ? { when: pointer.when } : {}) };
    } catch (error) {
      log(`pushed server code: ${error.message}`);
      return null;
    } finally {
      busy = false;
    }
  };
  const stopWaiting = async (why) => {
    if (!waiting) return;
    if (waiting.draining) await Promise.resolve().then(undrain).catch(() => {});
    log(`pushed server code ${short(waiting.code.hash)} ${why}`);
    waiting = null;
  };
  const tick = async () => {
    if (ticking) return false;
    ticking = true;
    try {
      const next = await check();
      if (next?.cancel) {
        await stopWaiting("is no longer the pushed code, so nothing switches and held turns start");
        return false;
      }
      if (next && "rule" in next) {
        const { when: _was, ...code } = waiting.code;
        waiting = { ...waiting, code: next.rule ? { ...code, when: next.rule } : code, since: now(), told: false };
      } else if (next) {
        if (waiting) log(`pushed server code ${short(next.hash)} replaces ${short(waiting.code.hash)}, which had not switched yet`);
        const handOverClock = waiting && waiting.code.when === HANDS_OVER && next.when === HANDS_OVER;
        waiting = { code: next, since: handOverClock ? waiting.since : now(), draining: waiting?.draining ?? false, told: false };
      }
      if (!waiting) return false;
      const { idle: quiet, away } = await activity().catch(() => ({ idle: false, away: false }));
      if (!switchesNow(waiting.code.when, { quiet, away })) {
        const wasDraining = waiting.draining;
        if (wasDraining) await Promise.resolve().then(undrain).catch(() => {});
        if (!waiting.told) log(`pushed server code ${short(waiting.code.hash)} ${waiting.code.when === "away" ? "waits until its person has been away a while and no dog is working" : "waits until no dog is working and never cuts work already running"}${wasDraining ? ", so held turns start" : ""}`);
        waiting = { ...waiting, draining: false, told: true };
        return false;
      }
      if (!quiet && now() - waiting.since < handOverMs) {
        await Promise.resolve().then(() => drain(leaseMs)).catch((error) => log(`pushed server code: could not ask the server to hold new turns: ${error.message}`));
        if (!waiting.draining) log(`pushed server code ${short(waiting.code.hash)} waits for the turns already running to finish; new turns wait for the new server`);
        waiting.draining = true;
        return false;
      }
      if (!quiet) log(`pushed server code ${short(waiting.code.hash)}: turns still running after ${Math.round(handOverMs / 60_000)} min are handed over, and the new server picks them up again`);
      const ready = waiting.code;
      const wasDraining = waiting.draining;
      waiting = null;
      offered = ready.hash;
      const switched = await onCode(ready);
      if (switched === false && wasDraining) await Promise.resolve().then(undrain).catch(() => {});
      return switched !== false;
    } finally {
      ticking = false;
    }
  };
  return {
    async first() {
      const found = await check();
      if (!found?.launcher) return null;
      offered = found.hash;
      return found;
    },
    tick,
    running(hash) {
      offered = hash;
    },
    waiting: () => waiting ? { hash: waiting.code.hash, since: waiting.since, draining: waiting.draining, ...(waiting.code.when ? { when: waiting.code.when } : {}) } : null,
    start() {
      timer = setInterval(() => {
        tick().catch((error) => log(`pushed server code: ${error.message}`));
      }, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
    },
  };
}
