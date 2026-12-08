import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, watch, writeFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DEV_CODE_HAND_OVER_MS } from "../deploy/laterdog/home/runtime/dev-code.mjs";
import { startedDirectly } from "../server/started-directly.ts";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const homeWorker = join(root, "deploy", "laterdog", "home");
export const DEV_BUCKET = "laterdog-homes-test";
export const HOME_BUCKET = "laterdog-homes";
export const POINTER_KEY = "dev-code/current.json";
const SESSION_DIR = process.env.LATERDOG_TEST_HOME_DIR ?? join(homedir(), ".laterdog-test-home");
const WATCHED = ["server", "shared"];
const SETTLE_MS = 800;
export const HOME_SETTLE_MS = 120_000;
export const READY_AFTER_DRAIN_MS = 90_000;
export const READY_TIMEOUT_MS = DEV_CODE_HAND_OVER_MS + READY_AFTER_DRAIN_MS;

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

function readSessionFile(file) {
  const saved = JSON.parse(readFileSync(file, "utf8"));
  if (typeof saved?.url !== "string" || typeof saved?.token !== "string") throw new Error(`${file} is not a later.dog home session`);
  return { url: saved.url.replace(/\/+$/, ""), token: saved.token };
}

async function wrangler(args) {
  await run(process.execPath, [join(homeWorker, "node_modules", "wrangler", "bin", "wrangler.js"), ...args], { cwd: homeWorker, maxBuffer: 16 * 1024 * 1024 });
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

async function livePointer(bucket) {
  try {
    const { stdout } = await run(process.execPath, [join(homeWorker, "node_modules", "wrangler", "bin", "wrangler.js"), "r2", "object", "get", `${bucket}/${POINTER_KEY}`, "--pipe", "--remote"], { cwd: homeWorker, maxBuffer: 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (error) {
    if (/not found|does not exist|NoSuchKey|404/i.test(`${error.stderr ?? ""} ${error.message}`)) return null;
    throw new Error(`could not read which code the home runs: ${error.message}`);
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

export async function publish({ account, note, sessionFile } = {}) {
  const started = Date.now();
  const home = sessionFile ? readSessionFile(sessionFile) : account ? session(account) : null;
  const bucket = sessionFile ? bucketFor(home.url) : DEV_BUCKET;
  if (bucket === HOME_BUCKET) {
    const live = await holdsLiveCode(await livePointer(bucket), checkoutContains);
    if (!live.ok) throw new Error(`not pushed: ${live.why}; merge that code in first so the home does not lose it`);
  }
  await run(process.execPath, [join(root, "scripts", "bundle-server.mjs")], { cwd: root, maxBuffer: 16 * 1024 * 1024 });
  const archive = join(await mkdtemp(join(tmpdir(), "laterdog-dev-code-")), "server.tgz");
  await run("tar", ["-czf", archive, "-C", join(root, "dist-server"), "."]);
  const bytes = await readFile(archive);
  const hash = createHash("sha256").update(bytes).digest("hex");
  await wrangler(["r2", "object", "put", `${bucket}/${bundleKey(hash)}`, "--file", archive, "--remote"]);
  const pointerFile = join(tmpdir(), `laterdog-dev-pointer-${hash.slice(0, 12)}.json`);
  const name = note ?? (await label());
  writeFileSync(pointerFile, JSON.stringify(pointerFor(hash, name, new Date(), await headCommit())));
  const before = home ? await serverPid(home) : null;
  await wrangler(["r2", "object", "put", `${bucket}/${POINTER_KEY}`, "--file", pointerFile, "--content-type", "application/json", "--remote"]);
  const published = Date.now();
  say(`pushed ${hash.slice(0, 12)} (${name}, ${Math.round(bytes.length / 1024)} KB) in ${Math.round((published - started) / 1000)} s`);
  return { hash, home, before, published, who: account ?? (home ? new URL(home.url).hostname : null) };
}

export async function confirmSwitch({ hash, home, before, published, who }, { signal, read = () => serverPid(home), log = say, ...timing } = {}) {
  if (!home) return { hash };
  if (before === null) {
    log(`${who} did not answer before the push, so a switch cannot be confirmed; the home picks the code up once the turns already running finish or after ${DEV_CODE_HAND_OVER_MS / 60_000} min`);
    return { hash };
  }
  const pid = await waitForNewServer({ read, before, since: published, signal, ...timing });
  const seconds = Math.round(((timing.now ?? Date.now)() - published) / 1000);
  log(pid === null
    ? `${who} switch not confirmed ${seconds} s after the push; it switches once the turns already running finish or after ${DEV_CODE_HAND_OVER_MS / 60_000} min`
    : `${who} server pid changed to ${pid} ${seconds} s after the push; that this exact code (${hash.slice(0, 12)}) is the one running needs separate qualification`);
  return pid === null ? { hash } : { hash, pid };
}

export async function push(options = {}) {
  return confirmSwitch(await publish(options), { signal: options.signal });
}

export async function off({ sessionFile } = {}) {
  const bucket = sessionFile ? bucketFor(readSessionFile(sessionFile).url) : DEV_BUCKET;
  await wrangler(["r2", "object", "delete", `${bucket}/${POINTER_KEY}`, "--remote"]);
  say(`${bucket === DEV_BUCKET ? "test homes stop" : "the home stops"} picking up pushed code; one already running it keeps it until it restarts`);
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
    const published = await publish({ account, sessionFile });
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
    ? `watching ${WATCHED.join(", ")}; saves go to ${new URL(readSessionFile(sessionFile).url).hostname} once they have settled for ${Math.round(settleMs / 1000)} s and only while this checkout holds the code the home runs; the home switches once the turns already running finish, holding new ones, or hands them over after ${DEV_CODE_HAND_OVER_MS / 60_000} min`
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

if (startedDirectly(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`dev home: ${error.message}\n`);
    process.exitCode = 1;
  });
}

