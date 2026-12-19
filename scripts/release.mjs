import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DEV_CODE_HAND_OVER_MS, HANDS_OVER, switchRule } from "../deploy/laterdog/home/runtime/dev-code.mjs";
import { MY_HOME_SESSION } from "./dev-connect.mjs";
import { bucketFor, HOME_BUCKET, holdsLiveCode, packServer, POINTER_KEY, READY_TIMEOUT_MS, readSessionFile, uploadBundle } from "./dev-home.mjs";
import { describePointer, pointerStore } from "./home-pointer.mjs";
import { withRemoteBucket } from "./remote-bucket.mjs";
import { rollbackPlan, runningCode } from "./release-rules.mjs";
import { windowBuild } from "./release-window.mjs";

export { rollbackPlan, runningCode };
import { wrapperFrom } from "./merge-gate.mjs";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
export const BUILD_DIR_ENV = "LATERDOG_BUILD_DIR";
export const DEFAULT_BUILD_DIR = "/Volumes/T7 Shield W/Jacob/claude-laterdog";
export const QUIET_WAIT_MS = 3 * 60 * 60_000;
export const HEALTH_EVERY_MS = 5_000;
export const CHECKS_SINCE = "10m";
const TEST_HOME_DIR = process.env.LATERDOG_TEST_HOME_DIR ?? join(homedir(), ".laterdog-test-home");
const COMMANDS = new Set(["now", "when-quiet", "status", "rollback"]);

export const USAGE = `usage: pnpm release <now|when-quiet|status|rollback> [options]

  now          build origin/main in a clean checkout and switch the home as soon as no dog is working, never cutting work already running
  when-quiet   the same, switching only once its person has been away a while and no dog is working
  status       which release the pointer names and which one the home runs
  rollback     put back the release the current one replaced

  --commit <ref>     the commit to release (default origin/main; a person's home takes only commits on it)
  --session <file>   the home (default ${MY_HOME_SESSION})
  --home test-<name> a test home signed in under LATERDOG_TEST_HOME_DIR
  --state <id>       a test home's 64-hex state id: its release goes on its own pointer
  --wait <minutes>   how long to wait for the switch
  --over-local       release over code saved from a checkout with edits in no commit
  --hand-over        with now or rollback: switch once running turns finish, at most ${DEV_CODE_HAND_OVER_MS / 60_000} min, then hand the rest over to start again (a fix that cannot wait)`;

export function releaseId(commit) {
  return `rel-${commit.slice(0, 12)}`;
}

export function releaseLabel(commit, subject, onMain) {
  return `${onMain ? "main " : ""}${commit.slice(0, 9)} ${subject}`.trim().slice(0, 120);
}

export function releasePointer({ hash, commit, label, when, at = new Date() }) {
  return { hash, label, at: at.toISOString(), commit, id: releaseId(commit), ...(switchRule(when) ? { when } : {}) };
}

export function pointerKeyFor(url, state) {
  if (bucketFor(url) === HOME_BUCKET) return POINTER_KEY;
  if (!/^[0-9a-f]{64}$/.test(state ?? "")) throw new Error("a test home takes a release on its own pointer, so other test homes keep theirs: pass --state <its 64-hex state id> (docs/laterdog/releases.md)");
  return `dev-code/test/${state}/current.json`;
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!COMMANDS.has(command)) return `${command ? `${command} is not a release command` : "name a release command"}\n\n${USAGE}`;
  const options = { command, commit: null, session: null, home: null, state: null, waitMs: null, overLocal: false, handOver: false };
  while (rest.length) {
    const flag = rest.shift();
    if (flag === "--over-local") { options.overLocal = true; continue; }
    if (flag === "--hand-over") { options.handOver = true; continue; }
    const value = rest.shift();
    if (value === undefined || value.startsWith("--")) return `${flag} needs a value`;
    if (flag === "--commit") options.commit = value;
    else if (flag === "--session") options.session = value;
    else if (flag === "--home" && /^test-[a-z0-9-]+$/.test(value)) options.home = value;
    else if (flag === "--state") options.state = value;
    else if (flag === "--wait" && /^\d+$/.test(value)) options.waitMs = Number(value) * 60_000;
    else return `${flag} ${value} is not an option\n\n${USAGE}`;
  }
  if (options.home && options.session) return "choose --home or --session, not both";
  if (options.handOver && command !== "now" && command !== "rollback") return `--hand-over goes with now or rollback, not ${command}`;
  return options;
}

export function targetFrom({ session, home, state }) {
  const file = home ? join(TEST_HOME_DIR, `${home}.session.json`) : session ?? MY_HOME_SESSION;
  const saved = readSessionFile(file);
  return { file, home: saved, bucket: bucketFor(saved.url), key: pointerKeyFor(saved.url, state), name: home ?? new URL(saved.url).hostname.split(".")[0] };
}


async function readHealth(home) {
  try {
    const response = await fetch(`${home.url}/api/health`, { headers: { authorization: `Bearer ${home.token}` }, signal: AbortSignal.timeout(10_000) });
    return response.ok ? runningCode(await response.json()) : null;
  } catch {
    return null;
  }
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function awaitSwitch({ read, before, hash, since, limitMs, now = Date.now, wait = pause, everyMs = HEALTH_EVERY_MS }) {
  const prefix = hash.slice(0, 16);
  let last = null;
  while (now() - since < limitMs) {
    const seen = await read();
    if (seen) last = seen;
    if (seen?.bundlePrefix === prefix) return { outcome: "running", seen };
    if (seen?.pid != null && before?.pid != null && seen.pid !== before.pid) return { outcome: "fell-back", seen };
    await wait(everyMs);
  }
  return { outcome: "not-yet", seen: last };
}

export function runsLine(seen) {
  if (!seen) return "did not answer its health check";
  const code = seen.bundlePrefix ? `bundle ${seen.bundlePrefix}` : "its image's own server";
  const release = seen.release ? `, ${seen.release.id ?? "no release id"} (${seen.release.label}, ${seen.release.commit.slice(0, 12)})` : seen.bundlePrefix ? ", a bundle that does not name its release" : "";
  const window = seen.window === "release" ? ", its window from that bundle" : seen.window === "image" ? ", its window from its image" : "";
  return `runs ${code}${release}${window}, server pid ${seen.pid ?? "unknown"}`;
}

export function statusLines({ name, pointer, seen }) {
  const lines = [
    `pointer: ${describePointer(pointer)}${pointer?.commit ? `, commit ${pointer.commit}` : ""}${pointer?.at ? `, written ${pointer.at}` : ""}`,
    `  replaced: ${pointer && "replaces" in pointer ? describePointer(pointer.replaces) : "not recorded"}`,
    `${name} ${runsLine(seen)}`,
  ];
  if (!pointer || !seen) return lines;
  const taken = seen.bundlePrefix === pointer.hash.slice(0, 16);
  lines.push(taken ? `${name} runs what the pointer names` : `${name} has not taken ${describePointer(pointer)} yet; it ${switchesWhen(pointer)}`);
  return lines;
}


export function switchesWhen(pointer) {
  if (pointer.when === "away") return "switches once its person has been away a while and no dog is working";
  if (pointer.when === HANDS_OVER) return `switches once the turns already running finish, at most ${minutes(DEV_CODE_HAND_OVER_MS)}, then hands the rest over to start again`;
  return "switches as soon as no dog is working, never cutting work already running";
}

export function checksOutcome({ code, stdout, stderr }) {
  if (code === 0) return { ok: true, text: stdout.trim() };
  if (/there is no checks to read/.test(stderr)) return { ok: null, text: "checks not available: this checkout's pnpm diagnostics has no checks view" };
  return { ok: false, text: `${stdout}${stderr}`.trim() };
}

function runChecks(sessionFile) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(root, "scripts", "home-diagnostics.mjs"), "checks", "--since", CHECKS_SINCE, "--session", sessionFile], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => resolve(checksOutcome({ code: 1, stdout, stderr: error.message })));
    child.once("close", (code) => resolve(checksOutcome({ code: code ?? 1, stdout, stderr })));
  });
}

async function git(args, cwd = root) {
  return (await exec("git", args, { cwd, maxBuffer: 64 << 20 })).stdout.trim();
}

async function isAncestor(older, newer) {
  try {
    await exec("git", ["merge-base", "--is-ancestor", older, newer], { cwd: root });
    return true;
  } catch {
    return false;
  }
}

export async function wrapped(command, cwd, env = {}) {
  const [file, ...args] = [...wrapperFrom(process.env.LATERDOG_GATE_WRAP), ...command];
  await exec(file, args, { cwd, maxBuffer: 64 << 20, env: { ...process.env, ...env } });
}

export async function preparePackages(dir, rev, { log }) {
  const sameLock = (await git(["rev-parse", `${rev}:pnpm-lock.yaml`])) === (await git(["hash-object", "pnpm-lock.yaml"]));
  if (sameLock && existsSync(join(root, "node_modules"))) {
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
    return;
  }
  log(`installing the packages of ${rev.slice(0, 12)}, whose lockfile differs from this checkout's`);
  await wrapped(["pnpm", "install", "--frozen-lockfile", "--prefer-offline", "--ignore-scripts"], dir);
}

export async function buildAt(commit, release, { log }) {
  const base = join(process.env[BUILD_DIR_ENV] ?? DEFAULT_BUILD_DIR, "release-builds");
  const dir = join(base, `${releaseId(commit)}-${randomBytes(3).toString("hex")}`);
  mkdirSync(base, { recursive: true });
  await git(["worktree", "add", "--detach", dir, commit]);
  try {
    await preparePackages(dir, commit, { log });
    await wrapped([process.execPath, join(dir, "scripts", "bundle-server.mjs")], dir);
    await wrapped(windowBuild(dir), dir);
    return await packServer(dir, release, { window: true });
  } finally {
    await git(["worktree", "remove", "--force", dir]).catch((error) => log(`could not remove ${dir}: ${error.message}`));
  }
}

export function openPointer(target) {
  return (use) => withRemoteBucket(target.bucket, (bucket) => use(pointerStore(bucket, target.key), bucket));
}

export function isRepeat(pointer, commit) {
  return pointer?.id === releaseId(commit);
}

export function sameRule(pointer, when) {
  return switchRule(pointer?.when) === switchRule(when);
}

export function withRule(pointer, when) {
  const { when: _was, ...rest } = pointer;
  return switchRule(when) ? { ...rest, when } : rest;
}

export async function switchPointer({ open, read, next, seen, upload = async () => {}, limitMs, name, log, ...timing }) {
  const before = await read();
  const ruleOnly = Boolean(seen.pointer) && seen.pointer.hash === next.hash;
  const written = await open(async (pointers, bucket) => {
    await upload(bucket);
    return pointers.write(next, seen, ruleOnly ? { replaces: seen.pointer.replaces } : undefined);
  });
  const since = (timing.now ?? Date.now)();
  log(ruleOnly
    ? `${name} keeps ${describePointer(next)} and now ${switchesWhen(next)}`
    : `${name} takes ${describePointer(next)}: it ${switchesWhen(next)}; it replaces ${describePointer(seen.pointer)}`);
  const outcome = await awaitSwitch({ read, before, hash: next.hash, since, limitMs, ...timing });
  if (outcome.outcome === "running") {
    log(`${name} ${runsLine(outcome.seen)}, ${Math.round(((timing.now ?? Date.now)() - since) / 1000)} s after the switch was written`);
    return { switched: true, seen: outcome.seen };
  }
  if (outcome.outcome === "not-yet" && next.when !== HANDS_OVER) {
    log(`${name} has not taken ${describePointer(next)} after ${minutes(limitMs)}; it ${switchesWhen(next)}, and pnpm release status shows when it runs`);
    return { switched: false, seen: outcome.seen };
  }
  await open((pointers) => seen.pointer ? pointers.write(seen.pointer, written, { replaces: seen.pointer.replaces }) : pointers.remove(written));
  throw new Error(outcome.outcome === "fell-back"
    ? `${name} started ${describePointer(next)} and went back to the code it ran before (server pid ${before.pid} became ${outcome.seen.pid}; it ${runsLine(outcome.seen)}); the pointer is back on ${describePointer(seen.pointer)}`
    : `${name} did not run ${describePointer(next)} within ${minutes(limitMs)} (it ${runsLine(outcome.seen)}); the pointer is back on ${describePointer(seen.pointer)}`);
}

function minutes(ms) {
  return `${Math.round(ms / 60_000)} min`;
}

export async function release({ when, commitRef, target, waitMs, overLocal, log }) {
  await git(["fetch", "--quiet", "origin", "main"]);
  const commit = await git(["rev-parse", "--verify", `${commitRef ?? "origin/main"}^{commit}`]);
  const onMain = await isAncestor(commit, "origin/main");
  if (target.bucket === HOME_BUCKET && !onMain) throw new Error(`${commit.slice(0, 12)} is not on origin/main; a person's home takes only code that is on main`);
  const id = releaseId(commit);
  const open = openPointer(target);
  const read = () => readHealth(target.home);
  const seen = await open((pointers) => pointers.read());
  if (isRepeat(seen.pointer, commit)) {
    const health = await read();
    if (sameRule(seen.pointer, when) || health?.bundlePrefix === seen.pointer.hash.slice(0, 16)) {
      log(`${id} is already the release ${target.name} takes; nothing changed`);
      for (const line of statusLines({ name: target.name, pointer: seen.pointer, seen: health })) log(line);
      return { changed: false };
    }
    const result = await switchPointer({ open, read, next: withRule(seen.pointer, when), seen, limitMs: waitMs ?? (when === "away" ? QUIET_WAIT_MS : READY_TIMEOUT_MS), name: target.name, log });
    return { changed: true, switched: result.switched, id };
  }
  if (target.bucket === HOME_BUCKET) {
    const live = await holdsLiveCode(seen.pointer, (older) => isAncestor(older, commit));
    if (!live.ok) throw new Error(`not released: ${live.why.replace("this checkout does not contain", `${id} does not contain`)}; merge that code into main first`);
    if (String(seen.pointer?.label ?? "").endsWith("+local") && !overLocal) throw new Error(`not released: ${target.name} runs ${describePointer(seen.pointer)}, saved from a checkout with edits in no commit; release over it with --over-local`);
  }
  const subject = await git(["log", "-1", "--format=%s", commit]);
  const label = releaseLabel(commit, subject, onMain);
  log(`building ${id} from a clean checkout of ${commit}`);
  const packed = await buildAt(commit, { id, label, commit }, { log });
  log(`bundle ${packed.hash.slice(0, 16)}, ${Math.round(packed.bytes.length / 1024)} KB`);
  const next = releasePointer({ hash: packed.hash, commit, label, when });
  const result = await switchPointer({ open, read, next, seen, upload: (bucket) => uploadBundle(bucket, packed), limitMs: waitMs ?? (when === "away" ? QUIET_WAIT_MS : READY_TIMEOUT_MS), name: target.name, log });
  if (!result.switched) return { changed: true, switched: false, id };
  const checks = await runChecks(target.file);
  log(checks.ok === null ? checks.text : `health checks of the last ${CHECKS_SINCE}:\n${checks.text}`);
  if (checks.ok === false) throw new Error(`${id} runs, but its health checks failed; to take it back: pnpm release rollback`);
  log("to take it back: pnpm release rollback");
  return { changed: true, switched: true, id };
}

export async function rollbackPointer({ open, read, name, personal, limitMs, handOver = false, log, ...timing }) {
  const before = await read();
  const { seen, restored } = await open(async (pointers) => {
    const seen = await pointers.read();
    const plan = rollbackPlan(seen.pointer);
    if (plan.remove) {
      await pointers.remove(seen);
      return { seen, restored: null };
    }
    const kept = (await pointers.kept(plan.restore)) ?? plan.restore;
    const restored = handOver ? { ...kept, when: HANDS_OVER } : kept;
    await pointers.write(restored, seen, { replaces: restored.replaces });
    return { seen, restored };
  });
  if (!restored) {
    log(`removed the pointer to ${describePointer(seen.pointer)}; ${personal ? `${name} keeps what it runs until it restarts, then runs its image's server` : `${name} goes back to the code every test home shares`}`);
    return { restored: null };
  }
  log(`${name} goes back to ${describePointer(restored)} from ${describePointer(seen.pointer)}: it ${switchesWhen(restored)}`);
  const outcome = await awaitSwitch({ read, before, hash: restored.hash, since: (timing.now ?? Date.now)(), limitMs, ...timing });
  if (outcome.outcome !== "running" && (handOver || outcome.outcome === "fell-back")) throw new Error(`${name} ${runsLine(outcome.seen)} and has not gone back to ${describePointer(restored)}; pnpm release status shows when it does`);
  if (outcome.outcome !== "running") {
    log(`${name} ${runsLine(outcome.seen)} and has not gone back to ${describePointer(restored)} after ${minutes(limitMs)}; it ${switchesWhen(restored)}, and pnpm release status shows when it does`);
    return { restored, switched: false };
  }
  log(`${name} ${runsLine(outcome.seen)}`);
  return { restored, switched: true };
}

export async function status({ target, log }) {
  const seen = await openPointer(target)((pointers) => pointers.read());
  for (const line of statusLines({ name: target.name, pointer: seen.pointer, seen: await readHealth(target.home) })) log(line);
  if (!seen.pointer && target.key !== POINTER_KEY) log(`${target.name} has no pointer of its own, so it takes the code every test home shares`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (typeof options === "string") {
    process.stderr.write(`${options}\n`);
    process.exitCode = 2;
    return;
  }
  const target = targetFrom(options);
  const log = (line) => process.stdout.write(`release: ${line}\n`);
  if (options.command === "status") return status({ target, log });
  if (options.command === "rollback") return rollbackPointer({ open: openPointer(target), read: () => readHealth(target.home), name: target.name, personal: target.bucket === HOME_BUCKET, limitMs: options.waitMs ?? READY_TIMEOUT_MS, handOver: options.handOver, log });
  return release({ when: options.command === "when-quiet" ? "away" : options.handOver ? HANDS_OVER : "now", commitRef: options.commit, target, waitMs: options.waitMs, overLocal: options.overLocal, log });
}

if (import.meta.main) {
  main().catch((error) => {
    process.stderr.write(`release: ${error.message}\n`);
    process.exitCode = 1;
  });
}
