import { DurableObject } from "cloudflare:workers";
import { accessEmail, computersCall, machinesFrom, newRun, parseStart, PROGRAMS, proxyDecision, secretsFor, sha256Hex, START_EVERY_MS, step, undoLine, WATCH_EVERY_MS } from "./runs.mjs";
import { listPage, runPage } from "./pages.mjs";
import { homeReader, watchStep } from "./watch.mjs";
import { pointerStore } from "../../../scripts/home-pointer.mjs";

const RUN_PATH = /^\/runs\/([a-z0-9]{12})$/;
const PROXY_PATH = /^\/runs\/([a-z0-9]{12})\/v1(\/.*)$/;
const ACTIVE = new Set(["asking", "booting", "running"]);

function randomHex(bytes) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function accessKeys(team) {
  const response = await fetch(`https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`, { cf: { cacheTtl: 300 } });
  return (await response.json()).keys ?? [];
}

async function mainCommit(repository, token) {
  const response = await fetch(`https://api.github.com/repos/${repository}/commits/main`, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github.sha", "user-agent": "later.dog release runner" } });
  const sha = (await response.text()).trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`GitHub did not name main's commit (HTTP ${response.status})`);
  return sha;
}

function html(body, status = 200) {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer" } });
}

export class ReleaseRuns extends DurableObject {
  async runs() {
    return (await this.ctx.storage.get("runs")) ?? {};
  }

  async watch() {
    const env = this.env;
    if (!env.HOME_URL || !env.HOME_HEALTH_KEY || !env.HOMES || !env.POINTER_KEY) return { off: "the release watch needs HOME_URL, POINTER_KEY, the HOMES bucket and the HOME_HEALTH_KEY secret" };
    const installedAt = (await this.ctx.storage.get("watchInstalledAt")) ?? Date.now();
    await this.ctx.storage.put("watchInstalledAt", installedAt);
    const before = (await this.ctx.storage.get("watch")) ?? null;
    const name = env.HOME_NAME || "your home";
    const { watch, tell } = await watchStep(before, { pointers: pointerStore(env.HOMES, env.POINTER_KEY), home: homeReader({ url: env.HOME_URL, key: env.HOME_HEALTH_KEY }), now: Date.now(), installedAt, name });
    await this.ctx.storage.put("watch", watch);
    if (tell && env.ACCOUNTS && env.OWNER_ACCOUNT) {
      this.ctx.waitUntil(env.ACCOUNTS.sendOwnerEmail(env.OWNER_ACCOUNT, { subject: `later.dog release: ${tell.subject}`, text: `${tell.text}\n\n${env.PAGE_ORIGIN}/`, attachments: [] }).catch(() => {}));
    }
    return { watch };
  }

  async watching() {
    return (await this.ctx.storage.get("watch")) ?? null;
  }

  async list() {
    return Object.values(await this.runs()).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 20);
  }

  async get(id) {
    return (await this.runs())[id] ?? null;
  }

  async start({ program = "train", prs, message = "", by }) {
    const runs = await this.runs();
    const spec = PROGRAMS[program];
    const active = Object.values(runs).find((run) => ACTIVE.has(run.state) && (run.program ?? "train") === program);
    if (active) return { refused: `${spec.words} ${active.id} is still running; one goes at a time` };
    const held = secretsFor(program, this.env);
    if (held.missing) return { refused: `the ${spec.words} needs ${held.missing.join(" and ")} stored on the runner first` };
    const channel = program === "phone-ota" ? String(this.env.OTA_CHANNEL ?? "") : null;
    if (program === "phone-ota" && !/^[a-z0-9-]+$/.test(channel)) return { refused: "the runner names no phone update channel (OTA_CHANNEL)" };
    const id = randomHex(6);
    const token = randomHex(32);
    const commit = await mainCommit(spec.github, held.secrets.GH_TOKEN);
    runs[id] = { ...newRun({ id, job: randomHex(4), program, prs, message, channel, commit, by, tokenSha256: await sha256Hex(token) }), token };
    await this.ctx.storage.put("runs", runs);
    await this.ctx.storage.setAlarm(Date.now());
    return { id };
  }

  async proxy(id, presented, method, path, search, body, line, contentType = null) {
    const runs = await this.runs();
    const run = runs[id];
    if (!run || !ACTIVE.has(run.state) || (await sha256Hex(presented)) !== run.tokenSha256) return { status: 401, body: '{"error":{"code":"unauthorized"}}' };
    const decision = proxyDecision({ method, path, machines: run.machines });
    if (!decision.ok) return { status: decision.refuse, body: '{"error":{"code":"not_for_the_runner"}}' };
    const sent = body && body.byteLength ? { body } : {};
    const response = await this.env.COMPUTERS.fetch(new Request(`https://computers.internal/v1${path}${search}`, { method, headers: { "laterdog-line": line ?? "gate", ...(sent.body ? { "content-type": contentType || "application/json" } : {}) }, ...sent }));
    const bytes = await response.arrayBuffer();
    if (path.startsWith("/task-line/tickets")) {
      let value = null;
      try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch {}
      const seen = machinesFrom(value).filter((machine) => !run.machines.includes(machine));
      if (seen.length) {
        runs[id] = { ...run, machines: [...run.machines, ...seen] };
        await this.ctx.storage.put("runs", runs);
      }
    }
    return { status: response.status, body: bytes, contentType: response.headers.get("content-type"), retryAfter: response.headers.get("retry-after") };
  }

  async alarm() {
    const runs = await this.runs();
    let soonest = null;
    for (const [id, run] of Object.entries(runs)) {
      if (!ACTIVE.has(run.state)) continue;
      const held = secretsFor(run.program ?? "train", this.env);
      const secrets = { ...held.secrets, RUNNER_KEY: run.token };
      const next = await step(run, { call: computersCall(this.env.COMPUTERS), secrets, api: `${this.env.RUNNER_ORIGIN}/runs/${id}/v1` }).catch((error) => ({ ...run, log: `${run.log}[${new Date().toISOString()}] ${error.message}\n` }));
      runs[id] = ACTIVE.has(next.state) ? next : { ...next, token: undefined };
      if (!ACTIVE.has(next.state)) this.ctx.waitUntil(this.tell(next));
      else soonest = Math.min(soonest ?? Infinity, next.state === "running" ? WATCH_EVERY_MS : START_EVERY_MS);
    }
    await this.ctx.storage.put("runs", runs);
    if (soonest !== null) await this.ctx.storage.setAlarm(Date.now() + soonest);
  }

  async tell(run) {
    if (!this.env.ACCOUNTS || !this.env.OWNER_ACCOUNT) return;
    const program = run.program ?? "train";
    const what = program === "phone-ota" ? `phone update to ${run.channel}` : `${PROGRAMS[program].words} ${run.prs.map((pr) => `#${pr}`).join(", ")}`;
    await this.env.ACCOUNTS.sendOwnerEmail(this.env.OWNER_ACCOUNT, {
      subject: `${what}: ${run.state === "landed" ? "done" : "not done"}`,
      text: `${run.verdict}\n${undoLine(run)}\n\n${this.env.PAGE_ORIGIN}/runs/${run.id}\n\nLast lines:\n${run.log.split("\n").slice(-30).join("\n")}`,
      attachments: [],
    }).catch(() => {});
  }
}

function board(env) {
  return env.RUNS.get(env.RUNS.idFromName("board"));
}

async function serveRunner(request, env, url) {
  const match = PROXY_PATH.exec(url.pathname);
  if (!match) return new Response("Not found\n", { status: 404 });
  const presented = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!presented) return new Response('{"error":{"code":"unauthorized"}}', { status: 401 });
  const body = request.method === "GET" || request.method === "DELETE" ? null : await request.arrayBuffer();
  const answer = await board(env).proxy(match[1], presented, request.method, match[2], url.search, body, request.headers.get("laterdog-line"), request.headers.get("content-type"));
  return new Response(answer.body, { status: answer.status, headers: { "content-type": answer.contentType || "application/json", ...(answer.retryAfter ? { "retry-after": answer.retryAfter } : {}) } });
}

async function servePages(request, env, url) {
  const owners = String(env.OWNER_EMAILS ?? "").toLowerCase().split(/[\s,]+/).filter(Boolean);
  const who = await accessEmail(request, { team: env.ACCESS_TEAM, audience: env.ACCESS_AUD, owners, keys: accessKeys }).catch(() => ({ refuse: "the sign-in could not be read" }));
  if (who.refuse) return html(`<p>${who.refuse}.</p>`, 403);
  if (url.pathname === "/" && request.method === "GET") return html(listPage(await board(env).list(), "", await board(env).watching()));
  if (url.pathname === "/runs" && request.method === "POST") {
    if (request.headers.get("origin") !== env.PAGE_ORIGIN) return html("<p>Start a train from its page.</p>", 403);
    const parsed = parseStart(Object.fromEntries(await request.formData()));
    if (parsed.error) return html(listPage(await board(env).list(), parsed.error), 400);
    const started = await board(env).start({ program: parsed.program, prs: parsed.prs, message: parsed.message, by: who.email });
    if (started.refused) return html(listPage(await board(env).list(), started.refused), 409);
    return Response.redirect(`${env.PAGE_ORIGIN}/runs/${started.id}`, 303);
  }
  const run = RUN_PATH.exec(url.pathname);
  if (run && request.method === "GET") {
    const found = await board(env).get(run[1]);
    return found ? html(runPage(found)) : html("<p>No such train.</p>", 404);
  }
  return html("<p>Not found.</p>", 404);
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(board(env).watch());
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.origin === env.RUNNER_ORIGIN) return serveRunner(request, env, url);
    if (url.origin === env.PAGE_ORIGIN) return servePages(request, env, url);
    return new Response("Not found\n", { status: 404 });
  },
};
