import { detachedJobStart, detachedJobState, shellQuote } from "../../../deploy/laterdog/computers/src/detached-jobs.ts";

export const RUNNER_LINE = "gate";
export const RUNNER_SIZE = "large";
export const REPOSITORY = "https://github.com/woodbeary/later-dog.git";
export const COMPUTERS = "https://computers.internal/v1";
export const START_EVERY_MS = 15_000;
export const WATCH_EVERY_MS = 30_000;
export const BOOT_LIMIT_MS = 15 * 60_000;
export const RUN_LIMIT_MS = 3 * 60 * 60_000;
export const LOG_KEEP = 200_000;
export const UNREAD_LIMIT = 20;
export const MAX_PRS = 12;

export function parseStart(form) {
  const program = String(form.program ?? "train");
  if (program !== "train") return { error: `${program} is not a program the runner has; it runs train` };
  const numbers = String(form.prs ?? "").split(/[\s,]+/).filter(Boolean);
  const prs = numbers.map((value) => (/^#?\d{1,6}$/.test(value) ? Number(value.replace("#", "")) : NaN));
  if (!prs.length || prs.some((pr) => !Number.isInteger(pr) || pr < 1)) return { error: "name the pull requests by number, for example 510 511" };
  if (prs.length > MAX_PRS) return { error: `at most ${MAX_PRS} pull requests in one train` };
  return { program, prs: [...new Set(prs)] };
}

export function runnerScript({ run, job, commit, prs, api, repository = REPOSITORY }) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("the runner starts only from a full commit of main");
  const work = `$HOME/release/${run}`;
  return [
    `set -u`,
    `export PATH="$HOME/.local/bin:$PATH" CI=1`,
    `say() { echo "[runner] $*"; }`,
    `secrets="$HOME/release-${job}.env"`,
    `set -a; . "$secrets"; set +a; rm -f "$secrets"`,
    `work=${work} && rm -rf "$work" && mkdir -p "$work" && cd "$work" || exit 20`,
    `command -v pnpm > /dev/null || npm install -g --prefix "$HOME/.local" pnpm@10 > /dev/null 2>&1 || exit 21`,
    `git clone --quiet --filter=blob:none --no-checkout ${shellQuote(repository)} repo && cd repo || exit 23`,
    `git -c advice.detachedHead=false checkout --quiet --detach ${commit} || exit 24`,
    `git config credential.helper '!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$GH_TOKEN"; }; f'`,
    `say "running the train program of main ${commit.slice(0, 12)}"`,
    `pnpm install --frozen-lockfile > "$work/install.log" 2>&1 || { tail -20 "$work/install.log"; exit 22; }`,
    `printf '%s' "$RUNNER_KEY" > "$work/computers-key" && chmod 600 "$work/computers-key" && unset RUNNER_KEY`,
    `LATERDOG_COMPUTERS_API=${shellQuote(api)} LATERDOG_COMPUTERS_KEY_FILE="$work/computers-key" LATERDOG_BUILD_DIR="$work/builds" node scripts/train.mjs ${prs.join(" ")} --trailer ${shellQuote(`Run-By: release runner ${run}`)}`,
  ].join("\n");
}

export function startCommand({ job, script, secrets }) {
  const lines = Object.entries(secrets).map(([name, value]) => `${name}=${shellQuote(value)}`).join("\n");
  return `if [ -e "$HOME/runs/.logs/${job}.command" ]; then echo started; exit 0; fi\numask 077 && cat > "$HOME/release-${job}.env" <<'LATERDOG_RELEASE_ENV'\n${lines}\nLATERDOG_RELEASE_ENV\n${detachedJobStart(job, script)}`;
}

export function readCommand(job, offset) {
  return `${detachedJobState(job)}; echo '<<<'; tail -c +${offset + 1} "$HOME/runs/.logs/${job}.log" 2>/dev/null | head -c 100000`;
}

export function readProgress(stdout) {
  const cut = stdout.indexOf("<<<\n");
  if (cut < 0) return null;
  const state = stdout.slice(0, cut).trim();
  return { exit: /^\d+$/.test(state) ? Number(state) : null, chunk: stdout.slice(cut + 4) };
}

export function keptLog(log, chunk) {
  const joined = log + chunk;
  return joined.length > LOG_KEEP ? joined.slice(joined.length - LOG_KEEP) : joined;
}

export function verdictOf(log, exit) {
  if (exit === 0) {
    const landed = /^train: landed (.*)$/m.exec(log);
    return { ok: true, line: landed ? `landed ${landed[1]}` : "finished" };
  }
  const refused = [...log.matchAll(/^train: (.*)$/gm)].at(-1)?.[1];
  return { ok: false, line: refused ?? `the runner stopped with exit ${exit}` };
}

export function computersCall(computers) {
  return async (method, path, body) => {
    const response = await computers.fetch(new Request(`${COMPUTERS}${path}`, {
      method,
      headers: { "laterdog-line": RUNNER_LINE, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    const text = await response.text();
    let value = null;
    try { value = text ? JSON.parse(text) : null; } catch { value = null; }
    return { status: response.status, value };
  };
}

export async function step(run, { call, secrets, now = Date.now(), api }) {
  const at = new Date(now).toISOString();
  const note = (line) => ({ ...run, log: keptLog(run.log, `[${at}] ${line}\n`) });
  const finish = async (next, outcome) => {
    if (next.ticket) await call("DELETE", `/task-line/tickets/${next.ticket}`).catch(() => {});
    if (next.machine) await call("POST", `/computers/${next.machine}/sleep`).catch(() => {});
    return { ...next, state: outcome.ok ? "landed" : "failed", verdict: outcome.line, endedAt: at, ticket: null };
  };
  if (run.state === "asking") {
    if (!run.ticket) {
      const taken = await call("POST", "/task-line/tickets", { key: `release:${run.id}`, thread: `release:${run.id}`, size: RUNNER_SIZE, class: "task" });
      if (!taken.value?.ticket) return finish(note(`could not get a machine: HTTP ${taken.status}`), { ok: false, line: "the computers service gave no machine" });
      run = { ...note(`asked for a machine on the ${RUNNER_LINE} line`), ticket: taken.value.ticket.id };
      if (taken.value.ticket.state !== "admitted") return run;
      return { ...run, state: "booting", machine: taken.value.ticket.machine.id, admittedAt: at };
    }
    const polled = await call("GET", `/task-line/tickets/${run.ticket}`);
    const ticket = polled.value?.ticket;
    if (!ticket) return finish(note(`the ticket was lost: HTTP ${polled.status}`), { ok: false, line: "the machine's ticket was lost" });
    if (ticket.state === "queued") return now - Date.parse(run.createdAt) > BOOT_LIMIT_MS ? finish(note("no machine within 15 min"), { ok: false, line: "no machine came within 15 min" }) : run;
    if (ticket.state !== "admitted") return finish(note(`the ticket ended ${ticket.state}`), { ok: false, line: `the machine's ticket ended ${ticket.state}` });
    return { ...note(`machine ${ticket.machine.id} admitted`), state: "booting", machine: ticket.machine.id, admittedAt: at };
  }
  if (run.state === "booting") {
    await call("GET", `/task-line/tickets/${run.ticket}`);
    const seen = await call("GET", `/computers/${run.machine}`);
    const state = seen.value?.computer?.state;
    if (state === "error") return finish(note(`machine ${run.machine} failed to start`), { ok: false, line: "the machine failed to start" });
    if (state !== "running") return now - Date.parse(run.admittedAt) > BOOT_LIMIT_MS ? finish(note("the machine did not start within 15 min"), { ok: false, line: "the machine did not start" }) : run;
    const script = runnerScript({ run: run.id, job: run.job, commit: run.commit, prs: run.prs, api });
    const started = await call("POST", `/computers/${run.machine}/exec`, { command: startCommand({ job: run.job, script, secrets }), timeoutMs: 60_000 });
    if (started.value?.exitCode !== 0 || !/started/.test(started.value?.stdout ?? "")) return finish(note(`could not start the runner: HTTP ${started.status}`), { ok: false, line: "the runner could not start" });
    return { ...note(`runner started on ${run.machine} from main ${run.commit.slice(0, 12)}`), state: "running", startedAt: at, offset: 0, unread: 0 };
  }
  if (run.state === "running") {
    await call("GET", `/task-line/tickets/${run.ticket}`);
    if (now - Date.parse(run.startedAt) > RUN_LIMIT_MS) return finish(note("no result after 3 h"), { ok: false, line: "no result after 3 h" });
    const read = await call("POST", `/computers/${run.machine}/exec`, { command: readCommand(run.job, run.offset), timeoutMs: 20_000 });
    const progress = typeof read.value?.stdout === "string" ? readProgress(read.value.stdout) : null;
    if (!progress) {
      const unread = run.unread + 1;
      return unread >= UNREAD_LIMIT ? finish({ ...note(`machine ${run.machine} stopped answering`), unread }, { ok: false, line: "the runner's machine stopped answering" }) : { ...run, unread };
    }
    const next = { ...run, unread: 0, offset: run.offset + new TextEncoder().encode(progress.chunk).length, log: keptLog(run.log, progress.chunk) };
    if (progress.exit === null) return next;
    return finish(next, verdictOf(next.log, progress.exit));
  }
  return run;
}

export function newRun({ id, job, prs, commit, by, now = Date.now(), tokenSha256 }) {
  return { id, job, program: "train", prs, commit, by, state: "asking", createdAt: new Date(now).toISOString(), ticket: null, machine: null, log: "", tokenSha256, machines: [] };
}

const PROXIED = [
  [/^\/task-line\/tickets$/, ["POST"]],
  [/^\/task-line\/tickets\/tkt_[a-z2-7]{16}$/, ["GET", "DELETE"]],
  [/^\/computers\/([A-Za-z0-9_-]{1,64})$/, ["GET"]],
  [/^\/computers\/([A-Za-z0-9_-]{1,64})\/(exec|sleep)$/, ["POST"]],
  [/^\/computers\/([A-Za-z0-9_-]{1,64})\/files$/, ["GET"]],
];

export function proxyDecision({ method, path, machines }) {
  for (const [pattern, methods] of PROXIED) {
    const match = pattern.exec(path);
    if (!match) continue;
    if (!methods.includes(method)) return { refuse: 405 };
    if (match[1] && !machines.includes(match[1])) return { refuse: 403 };
    return { ok: true };
  }
  return { refuse: 404 };
}

export function machinesFrom(value) {
  const machine = value?.ticket?.machine?.id;
  return typeof machine === "string" ? [machine] : [];
}

export async function sha256Hex(text) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64urlBytes(text) {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

export async function accessEmail(request, { team, audience, owners, keys, now = Date.now() }) {
  if (!team || !audience) return { refuse: "this runner is not behind Cloudflare Access yet" };
  const token = request.headers.get("cf-access-jwt-assertion") ?? "";
  const [head, body, signature] = token.split(".");
  if (!head || !body || !signature) return { refuse: "sign in through Cloudflare Access" };
  const header = JSON.parse(new TextDecoder().decode(base64urlBytes(head)));
  const claims = JSON.parse(new TextDecoder().decode(base64urlBytes(body)));
  const jwk = (await keys(team)).find((key) => key.kid === header.kid);
  if (!jwk || header.alg !== "RS256") return { refuse: "the sign-in was not made by this team" };
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, base64urlBytes(signature), new TextEncoder().encode(`${head}.${body}`));
  if (!valid) return { refuse: "the sign-in does not verify" };
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(audience)) return { refuse: "the sign-in is for another application" };
  if (typeof claims.exp !== "number" || claims.exp * 1000 < now) return { refuse: "the sign-in has expired" };
  const email = String(claims.email ?? "").toLowerCase();
  if (!owners.includes(email)) return { refuse: `${email || "this account"} may not start trains` };
  return { email };
}
