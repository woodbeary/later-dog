import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, rmSync, watch, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { create as createTar, list as listTar } from "tar";
import { DEV_CODE_HAND_OVER_MS, DEV_CODE_LAUNCHER } from "../deploy/laterdog/home/runtime/dev-code.mjs";
import { RELEASE_FILE } from "../server/laterdog/home-runtime-build.ts";
import { ABSENT, pointerStore } from "./home-pointer.mjs";
import { inWindow, WINDOW_PAGE } from "./release-window.mjs";
import { withRemoteBucket } from "./remote-bucket.mjs";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
export const DEV_BUCKET = "laterdog-homes-test";
export const HOME_BUCKET = "laterdog-homes";
export const POINTER_KEY = "dev-code/current.json";
const SESSION_DIR = process.env.LATERDOG_TEST_HOME_DIR ?? join(homedir(), ".laterdog-test-home");
const WATCHED = ["server", "shared"];
const SETTLE_MS = 800;
export const HOME_SETTLE_MS = 120_000;
export const READY_AFTER_DRAIN_MS = 90_000;
export const OLDER_IMAGE_WAIT_MS = 300_000;
export const READY_TIMEOUT_MS = DEV_CODE_HAND_OVER_MS + READY_AFTER_DRAIN_MS + OLDER_IMAGE_WAIT_MS;

export function bundleKey(hash) {
  return `dev-code/${hash}.tgz`;
}

export function pointerFor(hash, label, at = new Date(), commit) {
  return commit ? { hash, label, at: at.toISOString(), commit } : { hash, label, at: at.toISOString() };
}

export function pointerCommit(pointer) {
  if (!pointer) return null;
  if (typeof pointer.commit === "string" && /^[0-9a-f]{7,40}$/.test(pointer.commit)) return pointer.commit;
  return /(?:^|[^0-9a-f])([0-9a-f]{7,40})(?![0-9a-f])/.exec(String(pointer.label ?? ""))?.[1] ?? null;
}

export async function holdsLiveCode(pointer, contains) {
  if (!pointer) return { ok: true };
  const commit = pointerCommit(pointer);
  const named = pointer.label ? `${pointer.label} (${String(pointer.hash).slice(0, 12)})` : String(pointer.hash).slice(0, 12);
  if (!commit) return { ok: false, why: `the home runs pushed code ${named} that does not say which commit it was built from` };
  if (await contains(commit)) return { ok: true };
  return { ok: false, why: `the home runs ${named}, built from ${commit.slice(0, 12)}, which this checkout does not contain` };
}

export function bucketFor(url) {
  return new URL(url).hostname.endsWith("-hometest.later.dog") ? DEV_BUCKET : HOME_BUCKET;
}

export function watchedChange(file) {
  return Boolean(file) && /\.(?:ts|mjs|json|ya?ml)$/.test(file) && !file.endsWith(".test.ts") && !file.includes("node_modules");
}

function say(line) {
  process.stdout.write(`dev home: ${line}\n`);
}

export function readSessionFile(file) {
  const saved = JSON.parse(readFileSync(file, "utf8"));
  if (typeof saved?.url !== "string" || typeof saved?.token !== "string") throw new Error(`${file} is not a later.dog home session`);
  return { url: saved.url.replace(/\/+$/, ""), token: saved.token };
}

async function headCommit() {
  const { stdout } = await run("git", ["rev-parse", "HEAD"], { cwd: root });
  return stdout.trim();
}

async function checkoutContains(commit) {
  try {
    await run("git", ["merge-base", "--is-ancestor", commit, "HEAD"], { cwd: root });
    return true;
  } catch {
    return false;
  }
}

export async function runsThisCode(pointer, { changedSince, edited }) {
  const commit = pointerCommit(pointer);
  if (!commit || String(pointer.label ?? "").endsWith("+local")) return false;
  return !(await edited()) && !(await changedSince(commit));
}

async function watchedEdited() {
  const { stdout } = await run("git", ["status", "--porcelain", "--", ...WATCHED], { cwd: root });
  return stdout.trim() !== "";
}

async function watchedChangedSince(commit) {
  try {
    await run("git", ["diff", "--quiet", commit, "HEAD", "--", ...WATCHED], { cwd: root });
    return false;
  } catch {
    return true;
  }
}

async function label() {
  const { stdout } = await run("git", ["rev-parse", "--short", "HEAD"], { cwd: root });
  const { stdout: dirty } = await run("git", ["status", "--porcelain", "--", ...WATCHED], { cwd: root });
  return `${stdout.trim()}${dirty.trim() ? "+local" : ""}`;
}

function session(account) {
  try {
    return JSON.parse(readFileSync(join(SESSION_DIR, `${account}.session.json`), "utf8"));
  } catch {
    return null;
  }
}

async function serverPid(home) {
  try {
    const response = await fetch(`${home.url}/api/health`, { headers: { authorization: `Bearer ${home.token}` }, signal: AbortSignal.timeout(5_000) });
    if (!response.ok) return null;
    const body = await response.json();
    return typeof body?.pid === "number" ? body.pid : null;
  } catch {
    return null;
  }
}

const pause = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new Error("stopped before the home switched"));
  const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); reject(new Error("stopped before the home switched")); };
  signal?.addEventListener("abort", onAbort, { once: true });
});

export async function waitForNewServer({ read, before, since, timeoutMs = READY_TIMEOUT_MS, now = Date.now, wait = pause, signal, everyMs = 1_000 }) {
  if (before === null || before === undefined) return null;
  while (now() - since < timeoutMs) {
    if (signal?.aborted) throw new Error("stopped before the home switched");
    const pid = await read();
    if (signal?.aborted) throw new Error("stopped before the home switched");
    if (pid !== null && pid !== before) return pid;
    await wait(everyMs, signal);
  }
  return null;
}

export async function packServer(root, release, { window = false } = {}) {
  const releaseFile = join(root, "dist-server", RELEASE_FILE);
  if (release) writeFileSync(releaseFile, JSON.stringify(release));
  else rmSync(releaseFile, { force: true });
  const folder = await mkdtemp(join(tmpdir(), "laterdog-dev-code-"));
  try {
    const archive = join(folder, "server.tgz");
    await createTar({ gzip: true, file: archive, cwd: join(root, "dist-server"), portable: true, filter: (path) => !basename(path).startsWith("._") && (window || !inWindow(path)), onWriteEntry: (entry) => { entry.stat.mode = shippedMode(entry.stat.mode, entry.type === "Directory", entry.type === "File" && startsWithShebang(entry.absolute)); } }, ["."]);
    const problems = await archiveProblems(archive, window ? [...SERVER_ENTRIES, WINDOW_PAGE] : SERVER_ENTRIES);
    if (problems.length > 0) throw new Error(`the server bundle would not start on a home: ${problems.join("; ")}`);
    const bytes = await readFile(archive);
    return { bytes, hash: createHash("sha256").update(bytes).digest("hex") };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

export const SERVER_ENTRIES = [DEV_CODE_LAUNCHER, "index.js"];

export function shippedMode(mode, directory, shebang = false) {
  return (mode & ~0o7777) | (directory || shebang ? 0o755 : 0o644);
}

export function startsWithShebang(path) {
  const head = Buffer.alloc(2);
  const handle = openSync(path, "r");
  try {
    return readSync(handle, head, 0, 2, 0) === 2 && head.toString("latin1") === "#!";
  } finally {
    closeSync(handle);
  }
}

export async function archiveProblems(archive, entries = SERVER_ENTRIES) {
  const problems = [];
  const names = new Set();
  await listTar({ file: archive, onReadEntry: (entry) => {
    const name = entry.path.replace(/^\.\//, "").replace(/\/$/, "") || ".";
    names.add(name);
    const needed = entry.type === "Directory" ? 0o005 : 0o004;
    if ((entry.mode & needed) !== needed) problems.push(`${name} has mode ${entry.mode.toString(8)}, which the home's server user cannot ${entry.type === "Directory" ? "enter" : "read"}`);
    if (entry.mode & 0o022) problems.push(`${name} has mode ${entry.mode.toString(8)}, which others than root can change`);
  } });
  for (const entry of entries) if (!names.has(entry)) problems.push(`${entry} is missing`);
  return problems;
}

export async function uploadBundle(bucket, { bytes, hash }) {
  if (!await bucket.head(bundleKey(hash))) await bucket.put(bundleKey(hash), bytes, { onlyIf: ABSENT, sha256: hash });
  const kept = await bucket.head(bundleKey(hash));
  if (!kept || kept.size !== bytes.length) throw new Error(`the bundle ${hash.slice(0, 12)} did not arrive whole`);
}

export async function publish({ account, note, sessionFile, onlyNewCode = false } = {}) {
  const started = Date.now();
  const home = sessionFile ? readSessionFile(sessionFile) : account ? session(account) : null;
  const bucketName = sessionFile ? bucketFor(home.url) : DEV_BUCKET;
  return withRemoteBucket(bucketName, async (bucket) => {
    const pointers = pointerStore(bucket, POINTER_KEY);
    const seen = await pointers.read();
    if (bucketName === HOME_BUCKET) {
      const live = await holdsLiveCode(seen.pointer, checkoutContains);
      if (!live.ok) throw new Error(`not pushed: ${live.why}; merge that code in first so the home does not lose it`);
    }
    if (onlyNewCode && await runsThisCode(seen.pointer, { changedSince: watchedChangedSince, edited: watchedEdited })) {
      say(`not pushed: the home already runs ${WATCHED.join(" and ")} as this checkout has them (${pointerCommit(seen.pointer).slice(0, 12)})`);
      return null;
    }
    await run(process.execPath, [join(root, "scripts", "bundle-server.mjs")], { cwd: root, maxBuffer: 16 * 1024 * 1024 });
    const name = note ?? (await label());
    const commit = await headCommit();
    const packed = await packServer(root, { label: name, commit });
    await uploadBundle(bucket, packed);
    const before = home ? await serverPid(home) : null;
    await pointers.write(pointerFor(packed.hash, name, new Date(), commit), seen);
    const published = Date.now();
    say(`pushed ${packed.hash.slice(0, 12)} (${name}, ${Math.round(packed.bytes.length / 1024)} KB) in ${Math.round((published - started) / 1000)} s`);
    return { hash: packed.hash, home, before, published, who: account ?? (home ? new URL(home.url).hostname : null) };
  });
}

export async function confirmSwitch({ hash, home, before, published, who }, { signal, read = () => serverPid(home), log = say, ...timing } = {}) {
  if (!home) return { hash };
  if (before === null) {
    log(`${who} did not answer before the push, so a switch cannot be confirmed; the home switches to it as soon as no dog is working`);
    return { hash };
  }
  const pid = await waitForNewServer({ read, before, since: published, signal, ...timing });
  const seconds = Math.round(((timing.now ?? Date.now)() - published) / 1000);
  log(pid === null
    ? `${who} switch not confirmed ${seconds} s after the push; it switches as soon as no dog is working`
    : `${who} server pid changed to ${pid} ${seconds} s after the push; that this exact code (${hash.slice(0, 12)}) is the one running needs separate qualification`);
  return pid === null ? { hash } : { hash, pid };
}

export async function push(options = {}) {
  return confirmSwitch(await publish(options), { signal: options.signal });
}

export async function off({ sessionFile } = {}) {
  const bucketName = sessionFile ? bucketFor(readSessionFile(sessionFile).url) : DEV_BUCKET;
  await withRemoteBucket(bucketName, async (bucket) => {
    const pointers = pointerStore(bucket, POINTER_KEY);
    await pointers.remove(await pointers.read());
  });
  say(`${bucketName === DEV_BUCKET ? "test homes stop" : "the home stops"} picking up pushed code; one already running it keeps it until it restarts`);
}

export function pushOnSave(pushNow, { settleMs = SETTLE_MS, log = say } = {}) {
  let timer = null;
  let running = null;
  let again = false;
  const run = () => {
    if (running) { again = true; return; }
    running = Promise.resolve().then(pushNow).catch((error) => log(`push failed: ${error.message}`)).finally(() => {
      running = null;
      if (again) { again = false; run(); }
    });
  };
  return () => {
    clearTimeout(timer);
    timer = setTimeout(run, settleMs);
  };
}

function watchAndPush({ account, sessionFile }) {
  let confirming = null;
  const settleMs = sessionFile && bucketFor(readSessionFile(sessionFile).url) === HOME_BUCKET ? HOME_SETTLE_MS : SETTLE_MS;
  const schedule = pushOnSave(async () => {
    const published = await publish({ account, sessionFile, onlyNewCode: true });
    if (!published) return;
    confirming?.abort();
    const mine = new AbortController();
    confirming = mine;
    confirmSwitch(published, { signal: mine.signal }).catch((error) => {
      if (!mine.signal.aborted) say(`switch check failed: ${error.message}`);
    });
  }, { settleMs });
  for (const dir of WATCHED) {
    watch(join(root, dir), { recursive: true }, (_event, file) => {
      if (watchedChange(file)) schedule();
    });
  }
  say(sessionFile
    ? `watching ${WATCHED.join(", ")}; saves go to ${new URL(readSessionFile(sessionFile).url).hostname} once they have settled for ${Math.round(settleMs / 1000)} s and only while this checkout holds the code the home runs and changes it; the home switches as soon as no dog is working, never cutting work already running`
    : `watching ${WATCHED.join(", ")}; every save is pushed to the test homes${account ? ` and checked on ${account}` : ""}`);
  if (!sessionFile) schedule();
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const accountAt = rest.indexOf("--account");
  const account = accountAt === -1 ? process.env.LATERDOG_DEV_ACCOUNT : rest[accountAt + 1];
  const sessionAt = rest.indexOf("--session");
  const sessionFile = sessionAt === -1 ? undefined : rest[sessionAt + 1];
  if (command === "push") return push({ account, sessionFile });
  if (command === "watch") return watchAndPush({ account, sessionFile });
  if (command === "off") return off({ sessionFile });
  process.stderr.write("usage: pnpm dev:home <push|watch|off> [--account test-<name> | --session <home session file>]\n");
  process.exitCode = 2;
}

if (import.meta.main) {
  main().catch((error) => {
    process.stderr.write(`dev home: ${error.message}\n`);
    process.exitCode = 1;
  });
}

