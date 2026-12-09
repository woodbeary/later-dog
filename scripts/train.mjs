import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { RESULTS_FILE } from "./remote-gate.mjs";
import { BUILD_DIR_ENV, DEFAULT_BUILD_DIR, preparePackages, wrapped } from "./release.mjs";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
export const FOLLOWERS = ["dev", "staging"];
export const KEPT_BRANCHES = new Set(["main", ...FOLLOWERS]);
export const MERGED_WAIT_MS = 120_000;
export const SERVER_TYPECHECK_HEAP = "--max-old-space-size=4096";

export const USAGE = `usage: pnpm train <pull request numbers> [--trailer "Token: value"]...

Builds the pull requests' heads on top of origin/main in a worktree under ${BUILD_DIR_ENV} (default ${DEFAULT_BUILD_DIR}),
typechecks it, runs pnpm gate --remote on it, and lands it on main, then dev and staging, only on a PASS for that exact head
with origin/main unmoved.

--trailer "Token: value"  adds a git trailer, such as who ran the train, to every merge commit the train makes; repeatable.`;

const TRAILER_LINE = /^[A-Za-z0-9-]+: *[^\s][^\r\n]*$/;

export function parseArgs(argv) {
  const numbers = [];
  const trailers = [];
  for (let at = 0; at < argv.length; at += 1) {
    if (argv[at] !== "--trailer") {
      numbers.push(argv[at]);
      continue;
    }
    const line = argv[at + 1];
    if (line === undefined) return `--trailer needs a line\n\n${USAGE}`;
    if (!TRAILER_LINE.test(line)) return `not a git trailer: ${JSON.stringify(line)} (want one line "Token: value", the token letters, digits and hyphens)\n\n${USAGE}`;
    trailers.push(line);
    at += 1;
  }
  const prs = numbers.map((value) => (/^#?\d+$/.test(value) ? Number(value.replace("#", "")) : NaN));
  if (!prs.length || prs.some((pr) => !Number.isInteger(pr))) return USAGE;
  return { prs: [...new Set(prs)], trailers };
}

export function withTrailers(message, trailers = []) {
  return trailers.length ? `${message}\n\n${trailers.join("\n")}` : message;
}

export function trainBranch(prs, at = new Date()) {
  const stamp = at.toISOString().replace(/[-:]/g, "").slice(0, 13).replace("T", "-");
  return `claude/train-${stamp}-${prs.join("-")}`;
}

export function judgeGate(results, { head, main }) {
  const why = [];
  if (results?.label !== "PASS") why.push(`the gate says ${results?.label ?? "nothing"}, not PASS${results?.label === "PASS WITH GAPS" ? " (a gap qualifies only with a second run that covers it)" : results?.label === "PARTIAL" ? " (a partial run never qualifies)" : ""}`);
  if (results?.branchHead !== head) why.push(`the gate ran ${results?.branchHead ?? "no head"}, not the train's head ${head}`);
  if (results?.main !== main) why.push(`the gate ran with main at ${results?.main ?? "unknown"}, but origin/main is now ${main}`);
  return why.length ? { ok: false, why } : { ok: true };
}

export function mergeMessage(prs, results, trailers = []) {
  return withTrailers(`Merge ${prs.map((pr) => `#${pr}`).join(", ")} (remote full gate ${results.run} on ${results.branchHead.slice(0, 9)} with main: VERDICT PASS)`, trailers);
}

export function gitIn(cwd) {
  return async (...args) => (await exec("git", args, { cwd, maxBuffer: 64 << 20 })).stdout.trim();
}

async function succeeds(git, ...args) {
  try {
    await git(...args);
    return true;
  } catch {
    return false;
  }
}

export async function land({ git, head, main, message, log }) {
  if (!await succeeds(git, "merge-base", "--is-ancestor", main, head)) throw new Error(`not merged: the train's head ${head} does not hold origin/main ${main}`);
  const tree = await git("rev-parse", `${head}^{tree}`);
  const merge = await git("-c", "user.name=later.dog train", "-c", "user.email=train@later.dog", "commit-tree", tree, "-p", main, "-p", head, "-m", message);
  await git("push", "--no-verify", "origin", `${merge}:refs/heads/main`);
  log(`main is ${merge}`);
  const moved = [];
  for (const branch of FOLLOWERS) {
    const tip = (await git("ls-remote", "origin", `refs/heads/${branch}`)).split(/\s+/)[0];
    if (!tip) {
      log(`${branch} does not exist on origin; not made`);
      continue;
    }
    await git("fetch", "--quiet", "origin", branch);
    if (!await succeeds(git, "merge-base", "--is-ancestor", tip, merge)) {
      log(`${branch} has commits main does not; it stays at ${tip}`);
      continue;
    }
    await git("push", "--no-verify", "origin", `${merge}:refs/heads/${branch}`);
    moved.push(branch);
  }
  if (moved.length) log(`${moved.join(" and ")} fast-forwarded to main`);
  return { merge, moved };
}

async function gh(...args) {
  return JSON.parse((await exec("gh", args, { cwd: root, maxBuffer: 16 << 20 })).stdout);
}

async function pullRequest(git, number) {
  const pr = await gh("pr", "view", String(number), "--json", "number,title,state,baseRefName,headRefName,headRefOid,isCrossRepository");
  if (pr.state !== "OPEN") throw new Error(`#${number} is ${pr.state.toLowerCase()}, not open`);
  if (pr.baseRefName !== "main") throw new Error(`#${number} is for ${pr.baseRefName}, not main`);
  await git("fetch", "--quiet", "origin", `pull/${number}/head`);
  const fetched = await git("rev-parse", "FETCH_HEAD");
  if (fetched !== pr.headRefOid) throw new Error(`#${number}'s head moved while the train was built (${fetched} is not ${pr.headRefOid})`);
  return pr;
}

function gate(cwd, branch, logs) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(cwd, "scripts", "merge-gate.mjs"), "--remote", branch], { cwd, stdio: "inherit", env: { ...process.env, LATERDOG_GATE_LOGS: logs } });
    child.once("error", () => resolve(127));
    child.once("close", (code) => resolve(code ?? 1));
  });
}

async function mergedOnGitHub(number, { now = Date.now, wait = (ms) => new Promise((done) => setTimeout(done, ms)) } = {}) {
  const until = now() + MERGED_WAIT_MS;
  while (now() < until) {
    if ((await gh("pr", "view", String(number), "--json", "state")).state === "MERGED") return true;
    await wait(5_000);
  }
  return false;
}

export async function train({ prs, trailers = [], log }) {
  const git = gitIn(root);
  await git("fetch", "--quiet", "origin", "main");
  const main = await git("rev-parse", "origin/main");
  const pulls = [];
  for (const number of prs) pulls.push(await pullRequest(git, number));
  const branch = trainBranch(prs);
  const base = join(process.env[BUILD_DIR_ENV] ?? DEFAULT_BUILD_DIR, "trains");
  const dir = join(base, branch.replace(/\//g, "-"));
  const logs = `${dir}.gate`;
  mkdirSync(base, { recursive: true });
  await git("worktree", "add", "-b", branch, dir, main);
  const inTrain = gitIn(dir);
  try {
    for (const pr of pulls) {
      try {
        await inTrain("-c", "user.name=later.dog train", "-c", "user.email=train@later.dog", "merge", "--no-ff", "--no-edit", "-m", withTrailers(`Merge #${pr.number} ${pr.title}`, trailers), pr.headRefOid);
      } catch {
        await inTrain("merge", "--abort").catch(() => {});
        throw new Error(`not merged: #${pr.number} (${pr.headRefName}) conflicts with main or with the pull requests before it`);
      }
      log(`#${pr.number} ${pr.headRefName} at ${pr.headRefOid.slice(0, 12)} is in the train`);
    }
    const head = await inTrain("rev-parse", "HEAD");
    log(`train ${branch} at ${head} on main ${main}; typechecking here first`);
    await preparePackages(dir, head, { log });
    await wrapped(["pnpm", "exec", "tsc", "-b"], dir);
    await wrapped(["pnpm", "exec", "tsc", "-p", "tsconfig.server.json", "--noEmit"], dir, { NODE_OPTIONS: SERVER_TYPECHECK_HEAP });
    await inTrain("push", "--no-verify", "-u", "origin", branch);
    log(`typechecks pass; running the remote gate, logs in ${logs}`);
    await gate(dir, branch, logs);
    const resultsFile = join(logs, RESULTS_FILE);
    if (!existsSync(resultsFile)) throw new Error(`not merged: the gate left no ${RESULTS_FILE} in ${logs}`);
    const results = JSON.parse(readFileSync(resultsFile, "utf8"));
    const now = (await git("ls-remote", "origin", "refs/heads/main")).split(/\s+/)[0];
    const judged = judgeGate(results, { head, main: now });
    if (!judged.ok) throw new Error(`not merged: ${judged.why.join("; ")}`);
    const { merge } = await land({ git: inTrain, head, main: now, message: mergeMessage(prs, results, trailers), log });
    for (const pr of pulls) {
      if (!await mergedOnGitHub(pr.number)) {
        log(`#${pr.number} does not show as merged yet; its branch ${pr.headRefName} stays`);
        continue;
      }
      if (pr.isCrossRepository || KEPT_BRANCHES.has(pr.headRefName)) continue;
      await git("push", "--no-verify", "origin", "--delete", pr.headRefName).then(() => log(`deleted ${pr.headRefName}`), (error) => log(`could not delete ${pr.headRefName}: ${error.message}`));
    }
    await git("push", "--no-verify", "origin", "--delete", branch).catch(() => {});
    log(`landed ${prs.map((pr) => `#${pr}`).join(", ")} as ${merge}; gate logs in ${logs}`);
    return { merge };
  } finally {
    await git("worktree", "remove", "--force", dir).catch((error) => log(`could not remove ${dir}: ${error.message}`));
    await git("branch", "-D", branch).catch(() => {});
  }
}

if (import.meta.main) {
  const options = parseArgs(process.argv.slice(2));
  if (typeof options === "string") {
    process.stderr.write(`${options}\n`);
    process.exitCode = 2;
  } else {
    train({ ...options, log: (line) => process.stdout.write(`train: ${line}\n`) }).catch((error) => {
      process.stderr.write(`train: ${error.message}\n`);
      process.exitCode = 1;
    });
  }
}
