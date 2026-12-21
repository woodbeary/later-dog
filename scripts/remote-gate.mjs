import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DETACHED_JOB_PROBE, detachedJobStart, detachedJobState, shellQuote } from "../deploy/laterdog/computers/src/detached-jobs.ts";
import { gitHub, gitHubToken, recordGate, repositoryFrom } from "./gate-status.mjs";
import { BASE, SHARDS, exitCode, formatVerdict, gateSteps, verdict } from "./merge-gate.mjs";

export const GATE_LINE = "gate";
export const SPARE_MACHINES = 4;
export const DEFAULT_MACHINES = SHARDS + SPARE_MACHINES;
export const UNEVEN_SUITE_PARTS = 1.35;
export const WEIGHTS_TOOL = "scripts/testing/update-shard-weights.mjs";
export const MACHINE_SIZE = "large";
export const MACHINE_SHAPE = { vcpu: 4, memoryGib: 12, diskGb: 20 };
export const PRICES = { vcpuSecond: 0.00002, memoryGibSecond: 0.0000025, diskGbSecond: 0.00000007 };
export const PUBLIC_REPOSITORY = "https://github.com/woodbeary/later-dog.git";
export const MERGE_IDENTITY = { name: "later.dog gate", email: "gate@later.dog" };
export const POLL_MS = 10_000;
export const BOOT_POLL_MS = 5_000;
export const QUEUE_POLL_MIN_MS = 10_000;
export const LEASE_RENEW_MS = 45_000;
export const PATIENCE_MS = 50_000;
export const TICKET_REQUEST_PATIENCE_MS = 5 * 60_000;
export const RETRY_STEP_MS = 5_000;
export const BOOT_TIMEOUT_MS = 10 * 60_000;
export const PART_TIMEOUT_MS = 3 * 60 * 60_000;
export const RESULTS_FILE = "results.json";
export const UNREAD_LIMIT = 20;
export const UI_TESTS_ON = "LATERDOG_UI_E2E";
export const TOOLCHAIN_PACKAGES = { rust: ["gcc", "libc6-dev"] };
export const MACHINE_PREP = [
  `sudo -n chown 0:0 / || exit 28`,
];
export const WITHOUT_PRIVILEGES = "setpriv --inh-caps=-all --ambient-caps=-all --bounding-set=-all --";

const ESTIMATED_SECONDS = { typecheck: 90, "evals types": 20, lint: 15, electron: 20, broker: 10, "broker types": 15, "packaged-server": 45, edge: 150, "edge types": 15, "edge native": 240, "control-plane": 90, "control-plane types": 15, computers: 150, "computers types": 15, "supervisor types": 30 };
const SUITE_SECONDS = Math.round(7200 / SHARDS);

export function estimatedSeconds(name) {
  return name.startsWith("suite ") ? SUITE_SECONDS : ESTIMATED_SECONDS[name] ?? 60;
}

export function machineUnits(steps) {
  const units = new Map();
  for (const [index, step] of steps.entries()) {
    const key = step.with && steps.some((other) => other.name === step.with) ? step.with : step.name;
    const unit = units.get(key) ?? { names: [], seconds: 0, index };
    unit.names.push(step.name);
    unit.seconds += estimatedSeconds(step.name);
    units.set(key, unit);
  }
  return [...units.values()];
}

export function planParts(steps, machines) {
  const units = machineUnits(steps);
  const count = Math.max(1, Math.min(machines, units.length));
  const parts = Array.from({ length: count }, () => ({ names: [], seconds: 0 }));
  const ordered = [...units].sort((a, b) => b.seconds - a.seconds || a.index - b.index);
  for (const unit of ordered) {
    const lightest = parts.reduce((best, part) => (part.seconds < best.seconds ? part : best), parts[0]);
    lightest.names.push(...unit.names);
    lightest.seconds += unit.seconds;
  }
  const order = new Map(steps.map((step, index) => [step.name, index]));
  return parts.filter((part) => part.names.length).map((part, index) => ({ part: index + 1, names: part.names.sort((a, b) => order.get(a) - order.get(b)), seconds: part.seconds }));
}

export function suiteSpread(plan) {
  const seconds = plan.filter((part) => part.names.length === 1 && part.names[0].startsWith("suite ") && Number.isFinite(part.seconds)).map((part) => part.seconds);
  if (seconds.length < 2) return null;
  const fastest = Math.min(...seconds);
  const slowest = Math.max(...seconds);
  return { fastest, slowest, uneven: slowest > fastest * UNEVEN_SUITE_PARTS };
}

export function suiteSpreadLines(plan, logs) {
  const spread = suiteSpread(plan);
  if (!spread) return [];
  const line = `suite parts took ${spread.fastest} to ${spread.slowest} s each on a machine of their own; the slowest sets the gate's time`;
  return spread.uneven ? [line, `the parts are uneven: record this run's test times with: node ${WEIGHTS_TOOL} --gate ${logs}`] : [line];
}

export function parseRemoteArgs(argv) {
  const options = { machines: DEFAULT_MACHINES, repository: PUBLIC_REPOSITORY };
  const rest = [...argv];
  const target = rest.shift();
  if (!target || target.startsWith("--")) return { error: "--remote needs a branch name or a commit, e.g. pnpm gate --remote claude/my-branch" };
  options.target = target;
  while (rest.length) {
    const flag = rest.shift();
    const value = rest.shift();
    if (flag === "--machines" && /^\d+$/.test(value ?? "") && Number(value) >= 1 && Number(value) <= 20) options.machines = Number(value);
    else if (flag === "--repository" && value) options.repository = value;
    else return { error: `unknown or incomplete option ${flag ?? ""}${value === undefined ? "" : ` ${value}`}; options are --machines <1-20> and --repository <https url>` };
  }
  return { options };
}

export function checkoutLines({ repository, head, main, mergedAt }) {
  const identity = [
    `GIT_AUTHOR_NAME=${shellQuote(MERGE_IDENTITY.name)}`, `GIT_AUTHOR_EMAIL=${shellQuote(MERGE_IDENTITY.email)}`, `GIT_AUTHOR_DATE=@${mergedAt}`,
    `GIT_COMMITTER_NAME=${shellQuote(MERGE_IDENTITY.name)}`, `GIT_COMMITTER_EMAIL=${shellQuote(MERGE_IDENTITY.email)}`, `GIT_COMMITTER_DATE=@${mergedAt}`,
  ].join(" ");
  return [
    `git clone --quiet --filter=blob:none --no-checkout ${shellQuote(repository)} repo && cd repo || exit 23`,
    `git -c advice.detachedHead=false checkout --quiet --detach ${head} || exit 24`,
    `git cat-file -e ${main}^{commit} || exit 25`,
    `if ! ${identity} git merge --quiet --no-edit -m ${shellQuote(`Merge ${BASE} ${main.slice(0, 9)} for the merge gate`)} ${main}; then say "merge conflict with ${BASE}:"; git diff --name-only --diff-filter=U; exit 26; fi`,
    `say "checked out ${head.slice(0, 9)} with ${BASE} ${main.slice(0, 9)} merged in as $(git rev-parse --short HEAD) in $(( $(date +%s) - started ))s"`,
  ];
}

export function partScript({ repository, head, main, mergedAt, names, run, part, noBrowser, unavailable }) {
  const steps = gateSteps().filter((step) => names.includes(step.name));
  const toolchains = [...new Set(steps.flatMap((step) => step.toolchains ?? []))].sort();
  const packages = [...new Set(toolchains.flatMap((name) => TOOLCHAIN_PACKAGES[name] ?? []))];
  const tools = [
    ...(packages.length ? [`sudo -n apt-get update -qq > ../logs/00-packages.log 2>&1 && sudo -n apt-get install -y -qq --no-install-recommends ${packages.join(" ")} >> ../logs/00-packages.log 2>&1 || { tail -20 ../logs/00-packages.log; exit 27; }`] : []),
    ...(toolchains.length ? [`node scripts/native-toolchains.mjs install ${toolchains.join(" ")} > ../logs/00-toolchains.log 2>&1 || { tail -20 ../logs/00-toolchains.log; exit 29; }`, `say "$(grep -E '^(rust|go) .*installed' ../logs/00-toolchains.log | tr '\\n' ';')"`] : []),
  ];
  const installs = [...new Set(steps.filter((step) => step.install).map((step) => `(cd ${shellQuote(step.cwd)} && ${step.install}) >> ../logs/00-install-more.log 2>&1 || { tail -20 ../logs/00-install-more.log; exit 22; }`))];
  const env = [
    `LATERDOG_GATE_LOGS="$PWD/../logs"`,
    `NODE_COMPILE_CACHE="$work/compile-cache"`,
    ...(noBrowser ? ["LATERDOG_GATE_NO_BROWSER=1"] : [`${UI_TESTS_ON}=1`]),
    ...(unavailable.length ? [`LATERDOG_GATE_UNAVAILABLE=${shellQuote(unavailable.join(","))}`] : []),
  ];
  return [
    `set -u`,
    `export PATH="$HOME/.local/bin:$PATH" CI=1`,
    `say() { echo "[remote] $*"; }`,
    `work="$HOME/gate/${run}-${part}" && rm -rf "$work" && mkdir -p "$work/logs" && cd "$work" || exit 20`,
    `started=$(date +%s)`,
    `command -v pnpm > /dev/null || npm install -g --prefix "$HOME/.local" pnpm@10 > /dev/null 2>&1 || exit 21`,
    ...MACHINE_PREP,
    ...checkoutLines({ repository, head, main, mergedAt }),
    `pnpm install --frozen-lockfile > ../logs/00-install.log 2>&1 || { tail -20 ../logs/00-install.log; exit 22; }`,
    ...tools,
    ...installs,
    `say "installed in $(( $(date +%s) - started ))s"`,
    `${WITHOUT_PRIVILEGES} env ${env.join(" ")} node scripts/merge-gate.mjs --only ${shellQuote(names.join(","))}`,
    `code=$?`,
    `cat /sys/fs/cgroup/cpu.stat 2>/dev/null | sed -n 's/^usage_usec /[remote] cpu_usec /p'`,
    `say "part finished in $(( $(date +%s) - started ))s"`,
    `exit $code`,
  ].join("\n");
}

const BASE_STEP = `${BASE} merged`;

export function combineResults(parts, steps = gateSteps()) {
  const bases = parts.map((part) => ({ part: part.part, result: part.results?.find((result) => result.name === BASE_STEP), commits: part.commits, problem: part.problem }));
  const heads = new Set(bases.map((base) => base.commits?.head).filter(Boolean));
  const mains = new Set(bases.map((base) => base.commits?.base).filter(Boolean));
  const baseProblems = [
    ...bases.filter((base) => !base.result).map((base) => `part ${base.part} has no ${BASE} check${base.problem ? ` (${base.problem})` : ""}`),
    ...bases.filter((base) => base.result?.failed).map((base) => `part ${base.part}: ${base.result.note}`),
    ...(heads.size > 1 ? [`the parts tested different commits: ${[...heads].join(", ")}`] : []),
    ...(mains.size > 1 ? [`the parts merged different ${BASE} commits: ${[...mains].join(", ")}`] : []),
  ];
  const note = baseProblems.length ? baseProblems.join("; ") : bases[0]?.result?.note ?? "";
  const base = { name: BASE_STEP, kind: "base", code: baseProblems.length ? 1 : 0, failed: baseProblems.length > 0, failing: baseProblems.length ? [BASE_STEP] : [], skippedNoBrowser: [], note };
  const byName = new Map();
  for (const part of parts) for (const result of part.results ?? []) if (result.kind !== "base") byName.set(result.name, { ...result, part: part.part });
  const results = [base];
  for (const step of steps) {
    const found = byName.get(step.name);
    if (found) results.push(found);
    else {
      const owner = parts.find((part) => part.names.includes(step.name));
      const why = owner?.problem ?? (owner ? `part ${owner.part} returned no result for it` : "no part ran it");
      results.push({ name: step.name, kind: step.kind, code: null, failed: true, failing: [`${step.name} (${why})`], skippedNoBrowser: [], note: why });
    }
  }
  const commits = { head: [...heads][0] ?? "unknown", base: [...mains][0] ?? "unknown", offline: false };
  return { results, commits };
}

export function machineCost({ seconds, cpuSeconds }) {
  const usd = cpuSeconds * PRICES.vcpuSecond + seconds * (MACHINE_SHAPE.memoryGib * PRICES.memoryGibSecond + MACHINE_SHAPE.diskGb * PRICES.diskGbSecond);
  return Math.round(usd * 1000) / 1000;
}

export function apiFrom(home = homedir(), env = process.env) {
  const keyFile = env.LATERDOG_COMPUTERS_KEY_FILE || join(home, ".laterdog", "computers-key");
  const configFile = join(home, ".laterdog", "computers.json");
  if (!existsSync(keyFile)) return { error: `no computers key at ${keyFile}` };
  const base = env.LATERDOG_COMPUTERS_API || (existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")).api : undefined) || "https://cloud.later.dog/v1";
  return { base: base.replace(/\/+$/, ""), key: readFileSync(keyFile, "utf8").trim() };
}

export function retryAfterMs(header, attempt) {
  const seconds = Number(header);
  if (header !== null && header !== undefined && header !== "" && Number.isFinite(seconds) && seconds >= 0) return Math.max(1_000, seconds * 1000);
  return RETRY_STEP_MS * attempt;
}

export function client(api, fetcher = fetch, { sleep = pause, now = Date.now, onWait = () => {} } = {}) {
  return async function call(method, path, { body, wait = 60_000, raw = false, patient = false, patience = PATIENCE_MS, waiting = onWait } = {}) {
    const headers = { authorization: `Bearer ${api.key}`, "laterdog-line": GATE_LINE };
    if (body !== undefined) headers["content-type"] = "application/json";
    const until = now() + patience;
    const holdOn = async (attempt, delay, why) => {
      const wait = Math.min(delay, Math.max(0, until - now()));
      waiting(`${why}, asking again in ${Math.round(wait / 1000)} s`);
      await sleep(wait);
    };
    for (let attempt = 1; ; attempt++) {
      let response;
      try {
        response = await fetcher(`${api.base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(wait) });
      } catch (error) {
        if (patient ? now() >= until : attempt >= 4) throw error;
        await holdOn(attempt, patient ? RETRY_STEP_MS * attempt : 2000 * attempt, `the computers service did not answer (${error.message})`);
        continue;
      }
      const busy = response.status === 429;
      const broken = response.status >= 500;
      if ((busy || (broken && patient)) && now() < until) {
        await response.body?.cancel();
        await holdOn(attempt, retryAfterMs(response.headers.get("retry-after"), attempt), busy ? "the task line is busy" : `the computers service answered ${response.status}`);
        continue;
      }
      if (raw) return { status: response.status, value: response.ok ? Buffer.from(await response.arrayBuffer()) : null };
      const text = await response.text();
      let value = null;
      try { value = text ? JSON.parse(text) : null; } catch { value = { raw: text }; }
      if (broken && !patient && attempt < 4) {
        await holdOn(attempt, 2000 * attempt, `the computers service answered ${response.status}`);
        continue;
      }
      return { status: response.status, value };
    }
  };
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

function git(...args) {
  const out = spawnSync("git", args, { encoding: "utf8" });
  return { code: out.status ?? 1, text: (out.stdout ?? "").trim(), error: (out.stderr ?? "").trim() };
}

export function resolveCommit(repository, target) {
  if (/^[0-9a-f]{40}$/.test(target)) return { sha: target };
  const ref = target.startsWith("refs/") ? target : `refs/heads/${target}`;
  const listed = git("ls-remote", repository, ref);
  if (listed.code !== 0) return { error: `could not read ${ref} from ${repository}: ${listed.error.split("\n")[0]}` };
  const sha = listed.text.split(/\s+/)[0];
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) return { error: `${repository} has no ${ref}; push the branch first` };
  return { sha };
}

export function statusWriter(repositoryUrl, { env = process.env, token = gitHubToken(env), fetcher = fetch } = {}) {
  const repository = repositoryFrom(repositoryUrl);
  return repository && token ? gitHub({ token, repository, fetcher }) : null;
}

export async function runRemote(argv, { log = console.log, now = Date.now } = {}) {
  const parsed = parseRemoteArgs(argv);
  if (parsed.error) return { code: 2, message: `merge gate: ${parsed.error}` };
  const { options } = parsed;
  const api = apiFrom();
  if (api.error) return { code: 2, message: `merge gate: ${api.error}` };
  const head = resolveCommit(options.repository, options.target);
  if (head.error) return { code: 2, message: `merge gate: ${head.error}` };
  const main = resolveCommit(options.repository, "main");
  if (main.error) return { code: 2, message: `merge gate: ${main.error}` };
  const run = randomBytes(4).toString("hex");
  const started = now();
  const logs = resolve(process.env.LATERDOG_GATE_LOGS || join(tmpdir(), `laterdog-gate-remote-${run}`));
  mkdirSync(logs, { recursive: true });
  const transcript = createWriteStream(join(logs, "gate.log"));
  const say = (line) => {
    log(line);
    transcript.write(`${line}\n`);
  };
  const call = client(api, fetch, { onWait: say });
  const noBrowser = process.env.LATERDOG_GATE_NO_BROWSER === "1";
  const unavailable = (process.env.LATERDOG_GATE_UNAVAILABLE ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  const plan = planParts(gateSteps(), options.machines);
  const mergedAt = Math.floor(started / 1000);
  say(`merge gate, remote run ${run}: ${options.target} at ${head.sha.slice(0, 9)} with ${BASE} ${main.sha.slice(0, 9)} merged in, on ${plan.length} ${MACHINE_SHAPE.vcpu}-processor ${MACHINE_SHAPE.memoryGib} GB machines; logs in ${logs}`);
  for (const part of plan) say(`part ${part.part}: ${part.names.join(", ")}`);
  const parts = plan.map((part) => ({ ...part, run, thread: `gate:${run}:${part.part}`, job: randomBytes(4).toString("hex"), offset: 0, buffer: "", done: false }));
  let stopping = false;
  const release = () => Promise.all(parts.map((part) => releasePart(part, call)));
  const interrupt = () => {
    if (stopping) return;
    stopping = true;
    say("stopping: releasing the machines");
    release().finally(() => process.exit(130));
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    await Promise.all(parts.map(async (part) => {
      await drivePart(part, { call, say, script: partScript({ repository: options.repository, head: head.sha, main: main.sha, mergedAt, names: part.names, run, part: part.part, noBrowser, unavailable }), logs, now });
      await releasePart(part, call);
    }));
  } finally {
    await release();
  }
  const { results, commits } = combineResults(parts);
  const machineSeconds = parts.reduce((sum, part) => sum + (part.seconds ?? 0), 0);
  const cost = parts.reduce((sum, part) => sum + machineCost({ seconds: part.seconds ?? 0, cpuSeconds: part.cpuSeconds ?? 0 }), 0);
  const optionsForVerdict = { noBrowser, partial: false, offline: false, unavailable, commits };
  const report = formatVerdict(results, optionsForVerdict);
  const label = verdict(results, optionsForVerdict).label;
  const saved = { run, target: options.target, branchHead: head.sha, main: main.sha, commits, plan: parts.map(({ part, names, machineId, seconds, cpuSeconds, problem }) => ({ part, names, machine: machineId, seconds, cpuSeconds, problem })), results, label, cost };
  writeFileSync(join(logs, RESULTS_FILE), `${JSON.stringify(saved, null, 2)}\n`);
  writeFileSync(join(logs, "verdict.txt"), `${report}\n`);
  say(`\nremote: ${parts.length} machines, ${Math.round(machineSeconds / 60)} machine-minutes, about $${cost.toFixed(2)} (${(machineSeconds / 3600).toFixed(2)} h at ${MACHINE_SHAPE.vcpu} vCPU / ${MACHINE_SHAPE.memoryGib} GiB, CPU billed as used)`);
  for (const line of suiteSpreadLines(parts, logs)) say(line);
  say(report);
  await recordGate(saved, { repository: options.repository, github: statusWriter(options.repository), say });
  say(`whole gate ${Math.round((now() - started) / 60_000)} min; logs in ${logs}`);
  await new Promise((done) => transcript.end(done));
  return { code: exitCode(label), label };
}

export async function releasePart(part, call) {
  const ticket = part.ticket;
  const machine = part.machine;
  part.ticket = undefined;
  part.machine = undefined;
  if (ticket) await call("DELETE", `/task-line/tickets/${ticket}`).catch(() => undefined);
  if (machine) await call("POST", `/computers/${machine}/sleep`, { wait: 120_000 }).catch(() => undefined);
}

export async function waitForTicket(part, { call, say, now = Date.now, sleep = pause }) {
  const tag = `[part ${part.part}]`;
  const waiting = (line) => say(`${tag} ${line}`);
  const taken = await call("POST", "/task-line/tickets", { body: { key: part.thread, thread: part.thread, size: MACHINE_SIZE, class: "task" }, patient: true, patience: TICKET_REQUEST_PATIENCE_MS, waiting });
  if (taken.status >= 300 || !taken.value?.ticket) return { problem: `could not get a machine: ${taken.value?.error?.message ?? `HTTP ${taken.status}`}` };
  let ticket = taken.value.ticket;
  part.ticket = ticket.id;
  while (ticket.state === "queued") {
    say(`${tag} waiting for a machine, place ${ticket.place}`);
    const askedAt = now();
    const polled = await call("GET", `/task-line/tickets/${ticket.id}?wait=20`, { patient: true, waiting });
    if (!polled.value?.ticket) return { problem: `its ticket was lost: HTTP ${polled.status}` };
    ticket = polled.value.ticket;
    const early = QUEUE_POLL_MIN_MS - (now() - askedAt);
    if (ticket.state === "queued" && early > 0) await sleep(early);
  }
  if (ticket.state !== "admitted") return { problem: `its ticket ended ${ticket.state}` };
  return ticket;
}

function leaseRenewer(part, call, now) {
  let renewedAt = now();
  return async () => {
    if (now() - renewedAt < LEASE_RENEW_MS) return;
    renewedAt = now();
    await call("GET", `/task-line/tickets/${part.ticket}`).catch(() => undefined);
  };
}

async function drivePart(part, { call, say, script, logs, now }) {
  const download = async (machine, path) => (await call("GET", `/computers/${machine}/files?path=${encodeURIComponent(path)}`, { raw: true, wait: 300_000 }).catch(() => ({ value: null }))).value;
  const tag = `[part ${part.part}]`;
  const fail = (problem) => {
    part.problem = problem;
    if (part.askedAt && part.seconds === undefined) part.seconds = Math.round((now() - part.askedAt) / 1000);
    part.done = true;
    say(`${tag} ${problem}`);
  };
  const ticket = await waitForTicket(part, { call, say, now });
  if (ticket.problem) return fail(ticket.problem);
  part.machine = ticket.machine.id;
  part.machineId = part.machine;
  const askedAt = now();
  part.askedAt = askedAt;
  const renew = leaseRenewer(part, call, now);
  for (;;) {
    const seen = await call("GET", `/computers/${part.machine}`, { waiting: (line) => say(`${tag} ${line}`) });
    const state = seen.value?.computer?.state;
    if (state === "running") break;
    if (state === "error") return fail(`machine ${part.machine} failed to start: ${seen.value.computer.error ?? "error"}`);
    if (now() - askedAt > BOOT_TIMEOUT_MS) return fail(`machine ${part.machine} did not start within ${BOOT_TIMEOUT_MS / 60_000} min (${state ?? `HTTP ${seen.status}`})`);
    await renew();
    await pause(BOOT_POLL_MS);
  }
  const bootedAt = now();
  say(`${tag} machine ${part.machine} running after ${Math.round((bootedAt - askedAt) / 1000)}s`);
  const exec = (command, timeoutMs = 60_000) => call("POST", `/computers/${part.machine}/exec`, { body: { command, timeoutMs }, wait: timeoutMs + 30_000, waiting: (line) => say(`${tag} ${line}`) });
  const written = await exec(`cat > gate-${part.job}.sh <<'LATERDOG_GATE_PART'\n${script}\nLATERDOG_GATE_PART\n${detachedJobStart(part.job, `bash "$HOME/gate-${part.job}.sh"`)}`);
  if (written.value?.exitCode !== 0 || !/started/.test(written.value?.stdout ?? "")) return fail(`could not start the gate on ${part.machine}: ${written.value?.stderr || written.value?.error?.message || `HTTP ${written.status}`}`);
  const probe = await exec(`python3 -c ${shellQuote(DETACHED_JOB_PROBE)}`, 20_000);
  say(`${tag} gate started; the machine ${probe.value?.stdout?.trim() === "running" ? "sees it as a running job and stays up" : "does NOT see a running job"}`);
  let exit = null;
  let unread = 0;
  while (exit === null) {
    if (now() - bootedAt > PART_TIMEOUT_MS) return fail(`no result after ${PART_TIMEOUT_MS / 3_600_000} h`);
    await pause(POLL_MS);
    await renew();
    const read = await exec(`${detachedJobState(part.job)}; echo '<<<'; tail -c +${part.offset + 1} "$HOME/runs/.logs/${part.job}.log" 2>/dev/null | head -c 200000`).catch((error) => ({ value: { error: { message: String(error) } } }));
    await renew();
    const out = read.value?.stdout;
    if (typeof out !== "string") {
      say(`${tag} could not read progress: ${read.value?.error?.message ?? `HTTP ${read.status}`}`);
      if (++unread >= UNREAD_LIMIT) return fail(`machine ${part.machine} stopped answering (${UNREAD_LIMIT} reads in a row failed)`);
      continue;
    }
    unread = 0;
    const cut = out.indexOf("<<<\n");
    const state = out.slice(0, cut).trim();
    const chunk = out.slice(cut + 4);
    part.offset += Buffer.byteLength(chunk);
    part.buffer += chunk;
    const lines = part.buffer.split("\n");
    part.buffer = lines.pop();
    for (const line of lines) {
      const cpu = /^\[remote\] cpu_usec (\d+)/.exec(line);
      if (cpu) part.cpuSeconds = Number(cpu[1]) / 1e6;
      else if (line.trim()) say(`${tag} ${line}`);
    }
    if (state !== "running" && /^\d+$/.test(state)) exit = Number(state);
  }
  if (part.buffer.trim()) say(`${tag} ${part.buffer}`);
  part.seconds = Math.round((now() - askedAt) / 1000);
  const local = join(logs, `part-${part.part}`);
  mkdirSync(local, { recursive: true });
  const work = `gate/${part.run}-${part.part}`;
  const packed = await exec(`tar czf "$HOME/${work}.tgz" -C "$HOME/${work}" logs && cp "$HOME/runs/.logs/${part.job}.log" "$HOME/${work}.console.log"`, 120_000);
  const archive = packed.value?.exitCode === 0 ? await download(part.machine, `${work}.tgz`) : null;
  const consoleLog = await download(part.machine, `${work}.console.log`);
  if (consoleLog) writeFileSync(join(local, "console.log"), consoleLog);
  if (archive) {
    writeFileSync(join(local, "logs.tgz"), archive);
    spawnSync("tar", ["xzf", join(local, "logs.tgz"), "-C", local]);
  }
  Object.assign(part, readPartLogs(join(local, "logs"), part.names));
  if (![0, 1, 3, 4].includes(exit) || !part.results) return fail(`the part stopped before its steps finished (exit ${exit}${SETUP_EXITS[exit] ? `: ${SETUP_EXITS[exit]}` : ""}); see ${join(local, "console.log")}`);
  part.done = true;
  return { exit };
}

export function readPartLogs(dir, names) {
  const resultsFile = join(dir, RESULTS_FILE);
  if (existsSync(resultsFile)) {
    const saved = JSON.parse(readFileSync(resultsFile, "utf8"));
    return { results: saved.results, commits: saved.commits };
  }
  const verdictFile = join(dir, "verdict.txt");
  if (!existsSync(verdictFile)) return {};
  const logs = Object.fromEntries(readdirSync(dir).filter((file) => file.endsWith(".log")).map((file) => [file, readFileSync(join(dir, file), "utf8")]));
  return resultsFromVerdict(readFileSync(verdictFile, "utf8"), names, logs);
}

const slug = (name) => name.replace(/[^a-z0-9]+/gi, "-");

export function resultsFromVerdict(text, names, logs = {}) {
  const lines = text.split("\n");
  const known = [BASE_STEP, ...names];
  const kinds = new Map([[BASE_STEP, "base"], ...gateSteps().map((step) => [step.name, step.kind])]);
  const results = [];
  for (const line of lines) {
    const mark = /^(ok  |FAIL|skip) (.*)$/.exec(line);
    if (!mark) continue;
    const name = known.find((candidate) => mark[2] === candidate || mark[2].startsWith(`${candidate} `));
    if (!name) continue;
    const rest = mark[2].slice(name.length);
    const exit = /^ exit (-?\d+)/.exec(rest);
    const note = rest.replace(/^ exit -?\d+/, "").replace(/^ {1,2}/, "");
    const notRun = mark[1] === "skip";
    results.push({ name, kind: kinds.get(name), code: exit ? Number(exit[1]) : null, failed: mark[1] === "FAIL", failing: [], skippedNoBrowser: [], ...(notRun ? { notRun } : {}), note });
  }
  const block = (title) => {
    const at = lines.findIndex((line) => line.startsWith(title));
    if (at === -1) return [];
    const items = [];
    for (const line of lines.slice(at + 1)) {
      if (!line.startsWith("  ")) break;
      items.push(line.trim());
    }
    return items;
  };
  const failing = block("Failing:");
  const skipped = block("Skipped without a browser:");
  const failed = results.filter((result) => result.failed);
  const logOf = (name) => Object.entries(logs).find(([file]) => file.replace(/^\d+-/, "").replace(/\.log$/, "") === slug(name))?.[1] ?? "";
  const placed = new Set();
  for (const result of failed) {
    const log = logOf(result.name);
    result.failing = failing.filter((item) => item === result.name || item.startsWith(`${result.name} (`) || (log && log.includes(item)));
    for (const item of result.failing) placed.add(item);
  }
  const rest = failing.filter((item) => !placed.has(item));
  if (failed.length) failed[0].failing.push(...rest);
  for (const result of failed) if (!result.failing.length) result.failing.push(result.name);
  const vitest = results.find((result) => result.kind === "vitest" && !result.notRun);
  if (vitest) vitest.skippedNoBrowser = skipped;
  const commits = /^VERDICT: .*? {2}head (\S+), origin\/main ([^\s;]+)/m.exec(text);
  return { results, ...(commits ? { commits: { head: commits[1], base: commits[2], offline: false } } : {}) };
}

export const SETUP_EXITS = { 20: "no work folder", 21: "pnpm could not be installed", 22: "install failed", 23: "clone failed", 24: "the commit is not in the repository", 25: `the ${BASE} commit is not in the repository`, 26: `merge conflict with ${BASE}`, 27: "the machine's packages could not be installed", 28: "the machine's root folder could not be given to root", 29: "the pinned native toolchains could not be installed" };
