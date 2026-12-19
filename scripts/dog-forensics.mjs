import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MY_HOME_SESSION } from "./dev-connect.mjs";
import { readSession } from "./dev-home-proxy.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SPAN = /^(\d+)([mhd])$/;
const SPAN_MS = { m: 60_000, h: 60 * 60_000, d: 24 * 60 * 60_000 };
const VALUE_FLAGS = new Set(["since", "thread", "via", "session", "box-person", "slow"]);
const SWITCHES = new Set(["no-cloud", "json"]);
const CF = "https://api.cloudflare.com/client/v4";
export const SLOW_STEP_MS = 120_000;
export const HEAD = 240;

export const USAGE = `usage: pnpm forensics <dog name or id> [options]

One timeline of everything known about a dog's recent work: its chats, every failed or slow
tool step in its runs, the home's log and diagnostics for it, and its cloud box journal and saved
copies. Times are UTC.

  --since 48h            how far back (default 24h)
  --thread <id>          one chat only (default: every chat of the dog active in the window)
  --slow 120             a tool step this many seconds or longer counts as slow
  --via <url>            a running home proxy instead of a session
  --session <file>       a home session (default ${MY_HOME_SESSION})
  --box-person registry  whose box journal to read
  --no-cloud             skip the Cloudflare reads
  --json                 print the events as JSON
`;

export function parseArgs(argv, now = Date.now()) {
  const options = { dog: null, sinceMs: now - SPAN_MS.d, thread: null, via: null, session: MY_HOME_SESSION, boxPerson: "registry", slowMs: SLOW_STEP_MS, cloud: true, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      if (options.dog) return `one dog at a time: ${arg}`;
      options.dog = arg;
      continue;
    }
    const name = arg.slice(2);
    if (SWITCHES.has(name)) {
      if (name === "no-cloud") options.cloud = false;
      if (name === "json") options.json = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) return `unknown option ${arg}`;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) return `${arg} needs a value`;
    index += 1;
    if (name === "since") {
      const span = SPAN.exec(value);
      const at = span ? now - Number(span[1]) * SPAN_MS[span[2]] : Date.parse(value);
      if (!Number.isFinite(at)) return "--since is a span like 30m, 2h or 3d, or a date";
      options.sinceMs = at;
    }
    if (name === "slow") {
      const seconds = Number(value);
      if (!Number.isFinite(seconds) || seconds <= 0) return "--slow is a number of seconds";
      options.slowMs = seconds * 1000;
    }
    if (name === "thread") options.thread = value;
    if (name === "via") options.via = value;
    if (name === "session") options.session = value;
    if (name === "box-person") options.boxPerson = value;
  }
  if (!options.dog) return "name the dog";
  return options;
}

const head = (value, size = HEAD) => {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > size ? `${flat.slice(0, size)}…` : flat;
};

export function pickDog(bots, wanted) {
  const lower = wanted.toLowerCase();
  return bots.find((bot) => bot.id === wanted) ?? bots.find((bot) => bot.id.startsWith(wanted)) ?? bots.find((bot) => (bot.name ?? "").toLowerCase() === lower);
}

export function activeThreads(bot, sinceMs, only) {
  const tasks = bot.tasks ?? [];
  if (only) return tasks.filter((task) => task.threadId === only).map((task) => task.threadId).concat(tasks.some((task) => task.threadId === only) ? [] : [only]);
  return tasks.filter((task) => (task.updatedAt ?? 0) >= sinceMs).map((task) => task.threadId);
}

export function messageEvents(messages, threadId, sinceMs) {
  const events = [];
  for (const message of messages) {
    if (message.at < sinceMs || message.kind === "digest") continue;
    const failed = message.turnSucceeded === false ? " [turn failed]" : "";
    if (message.kind === "activity") {
      const name = message.tool?.name ?? "";
      if (name && !/\s/.test(name)) continue;
      events.push({ at: message.at, source: "chat", thread: threadId, line: `notice: ${head(name || message.text)}${failed}` });
      continue;
    }
    const who = message.role === "user" ? "person" : `dog${message.ran?.model ? ` [${message.ran.model}]` : ""}`;
    events.push({ at: message.at, source: "chat", thread: threadId, line: `${who}: ${head(message.text)}${failed}` });
  }
  return events;
}

export function runEvents(run, activities, slowMs = SLOW_STEP_MS) {
  const events = [];
  for (const step of activities) {
    if (step.kind !== "tool") continue;
    const tookMs = step.endedAt && step.startedAt ? step.endedAt - step.startedAt : undefined;
    const failed = step.state === "failed";
    const slow = tookMs !== undefined && tookMs >= slowMs;
    if (!failed && !slow) continue;
    const who = step.actorId === "parent" ? "dog" : "helper";
    const took = tookMs !== undefined ? ` ${Math.round(tookMs / 1000)} s` : "";
    events.push({ at: step.startedAt, source: "run", thread: run.threadId, line: `${who} ${step.label} ${failed ? "FAILED" : "slow"}${took}: ${head(step.input, 160)} -> ${head(step.output, 300)}` });
  }
  if (run.failureCount) events.push({ at: run.startedAt, source: "run", thread: run.threadId, line: `run ${run.id.slice(0, 8)} on ${run.provider ?? "?"} ended ${run.state}/${run.observation ?? "?"} with ${run.failureCount} failed steps of ${run.activityCount ?? "?"}` });
  return events;
}

export function logEvents(text, sinceMs) {
  const events = [];
  for (const raw of text.split("\n")) {
    const match = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s+(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+)?(.*)$/.exec(raw);
    if (!match) continue;
    const at = Date.parse(match[1]);
    if (at >= sinceMs) events.push({ at, source: "home log", line: head(match[2], 400) });
  }
  return events;
}

export function diagnosticEvents(entries) {
  return entries.filter((entry) => !String(entry.kind).startsWith("push.")).map((entry) => ({ at: Date.parse(entry.at), source: `journal ${entry.source ?? ""}`.trim(), thread: entry.threadId, line: `${entry.kind} ${head(entry.fields ?? {}, 300)}` }));
}

export function boxEvents(journal, dog) {
  return journal.filter((event) => !event.dog || event.dog === dog).map((event) => ({ at: Date.parse(event.at), source: "box", line: event.line.replace(/^laterdog computers: \[box\] /, "") }));
}

export function journalDays(sinceMs, now) {
  const days = [];
  for (let at = Date.parse(new Date(sinceMs).toISOString().slice(0, 10)); at <= now; at += SPAN_MS.d) days.push(new Date(at).toISOString().slice(0, 10));
  return days;
}

export function timeline(events) {
  return [...events].sort((a, b) => a.at - b.at).map((event) => `${new Date(event.at).toISOString().slice(5, 19).replace("T", " ")}  ${event.source.padEnd(13)} ${event.thread ? `${event.thread.slice(0, 8)} ` : ""}${event.line}`);
}

function homeTarget(options) {
  if (options.via) return { origin: new URL(options.via).origin, headers: {} };
  const home = readSession(options.session);
  return { origin: home.url.origin, headers: { authorization: `Bearer ${home.token}` } };
}

async function homeRead(home, path, fetchImpl, as = "json") {
  const response = await fetchImpl(`${home.origin}${path}`, { headers: { ...home.headers, accept: "application/json, text/plain", "user-agent": "laterdog-dev-tools" } });
  if (!response.ok) throw new Error(`${path} answered ${response.status}`);
  return as === "json" ? response.json() : response.text();
}

export function wranglerToken() {
  const raw = execFileSync(join(ROOT, "node_modules/.bin/wrangler"), ["auth", "token", "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], cwd: ROOT });
  return JSON.parse(raw).token;
}

export async function cloudReader(fetchImpl = fetch, token = wranglerToken()) {
  const headers = { authorization: `Bearer ${token}` };
  const call = async (path) => {
    const response = await fetchImpl(`${CF}${path}`, { headers });
    if (!response.ok) throw new Error(`Cloudflare ${path.split("?")[0]} answered ${response.status}`);
    return response;
  };
  const accounts = await (await call("/accounts")).json();
  const account = accounts.result?.[0]?.id;
  if (!account) throw new Error("no Cloudflare account is reachable with this sign-in");
  const bucket = `/accounts/${account}/r2/buckets/laterdog-box-state/objects`;
  return {
    async list(prefix) {
      const objects = [];
      let cursor = "";
      for (let page = 0; page < 20; page += 1) {
        const body = await (await call(`${bucket}?prefix=${encodeURIComponent(prefix)}&per_page=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)).json();
        objects.push(...(body.result ?? []));
        cursor = body.result_info?.cursor ?? "";
        if (!body.result_info?.is_truncated || !cursor) break;
      }
      return objects;
    },
    async read(key) {
      return (await call(`${bucket}/${encodeURIComponent(key)}`)).text();
    },
  };
}

async function boxStory(cloud, person, dog, sinceMs, now) {
  const journal = [];
  for (const day of journalDays(sinceMs, now)) {
    for (const object of await cloud.list(`box/${person}/journal/${day}/`)) {
      const name = object.key.split("/").pop();
      if (!name.includes(dog) && /-(saved|not-saved|kept-daily|restored|not-restored|went-back|not-went-back)-/.test(name)) continue;
      journal.push(JSON.parse(await cloud.read(object.key)));
    }
  }
  const places = [`profiles/${dog}.`, `profiles-daily/${dog}/`, `profiles-before/${dog}/`];
  const copies = [];
  for (const place of places) copies.push(...(await cloud.list(`box/${person}/${place}`)));
  for (const place of places) copies.push(...(await cloud.list(`box/${person}/changes/${place}`)));
  return { journal: journal.filter((event) => Date.parse(event.at) >= sinceMs), copies };
}

export async function run(argv, { out = (line) => process.stdout.write(`${line}\n`), fetchImpl = fetch, now = Date.now(), cloud } = {}) {
  const options = parseArgs(argv, now);
  if (typeof options === "string") throw new Error(`${options}\n\n${USAGE}`);
  const home = homeTarget(options);
  const listed = await homeRead(home, "/api/bots?messages=0", fetchImpl);
  const bot = pickDog(listed.bots ?? listed, options.dog);
  if (!bot) throw new Error(`no dog called ${options.dog} on this home`);
  const events = [];
  const gaps = [];
  const threads = activeThreads(bot, options.sinceMs, options.thread);
  const span = `${Math.max(1, Math.ceil((now - options.sinceMs) / 60_000))}m`;
  for (const threadId of threads) {
    const read = await homeRead(home, `/api/threads/${threadId}/messages?limit=200`, fetchImpl).catch((error) => { gaps.push(`chat ${threadId}: ${error.message}`); return { messages: [] }; });
    events.push(...messageEvents(read.messages ?? [], threadId, options.sinceMs));
    const runs = await homeRead(home, `/api/threads/${threadId}/runs?limit=40`, fetchImpl).catch((error) => { gaps.push(`runs ${threadId}: ${error.message}`); return { runs: [] }; });
    for (const summary of (runs.runs ?? []).filter((candidate) => candidate.startedAt >= options.sinceMs)) {
      const detail = await homeRead(home, `/api/threads/${threadId}/runs/${summary.id}?limit=200`, fetchImpl).catch((error) => { gaps.push(`run ${summary.id}: ${error.message}`); return { activities: [] }; });
      events.push(...runEvents({ ...summary, threadId }, detail.activities ?? [], options.slowMs));
    }
    const journal = await homeRead(home, `/api/diagnostics?since=${span}&thread=${threadId}&limit=500`, fetchImpl).catch((error) => { gaps.push(`diagnostics ${threadId}: ${error.message}`); return { entries: [] }; });
    events.push(...diagnosticEvents(journal.entries ?? []));
  }
  const log = await homeRead(home, `/api/home-log?lines=20000&contains=${bot.id.slice(0, 8)}`, fetchImpl, "text").catch((error) => { gaps.push(`home log: ${error.message}`); return ""; });
  events.push(...logEvents(log, options.sinceMs));
  let copies = [];
  if (options.cloud) {
    try {
      const reader = cloud ?? (await cloudReader(fetchImpl));
      const story = await boxStory(reader, options.boxPerson, bot.id, options.sinceMs, now);
      events.push(...boxEvents(story.journal, bot.id));
      copies = story.copies;
    } catch (error) {
      gaps.push(`cloud box: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (options.json) {
    out(JSON.stringify({ dog: { id: bot.id, name: bot.name, model: bot.modelSelection, computer: bot.computer }, threads, copies, gaps, events: [...events].sort((a, b) => a.at - b.at) }, null, 2));
    return;
  }
  out(`${bot.name} ${bot.id}  model ${bot.modelSelection?.model ?? "?"} on ${bot.modelSelection?.instanceId ?? "?"}  computer ${bot.computer ?? "none"}`);
  out(`since ${new Date(options.sinceMs).toISOString()}  chats ${threads.length ? threads.map((id) => id.slice(0, 8)).join(", ") : "none active"}`);
  for (const copy of copies) out(`saved copy ${copy.key.replace(/^box\/[^/]+\//, "")}  ${copy.size} bytes  ${copy.last_modified ?? copy.uploaded ?? ""}`);
  for (const gap of gaps) out(`not read: ${gap}`);
  out("");
  for (const line of timeline(events)) out(line);
}

if (import.meta.main) {
  run(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
