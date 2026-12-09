import { MY_HOME_SESSION } from "./dev-connect.mjs";
import { readSession } from "./dev-home-proxy.mjs";
import { CHECK_KINDS, checkLines, checkReport } from "./home-checks.mjs";

export const PAGE_LIMIT = 500;
export const MAX_PAGES = 40;
const SPAN = /^(\d+)([mhd])$/;
const SPAN_MS = { m: 60_000, h: 60 * 60_000, d: 24 * 60 * 60_000 };
const READS = { diagnostics: "/api/diagnostics", timings: "/api/diagnostics", pushes: "/api/diagnostics", checks: "/api/diagnostics", log: "/api/home-log", health: "/api/home-log/health" };
const JOURNAL_VIEWS = new Set(["diagnostics", "timings", "pushes", "checks"]);
export const CHECKS_WINDOW = "24h";
export const TIMING_KINDS = "timing.";
export const PUSH_KINDS = "push.";
export const LATEST_PUSHES = 10;
const VALUE_FLAGS = new Set(["since", "kind", "source", "thread", "limit", "contains", "lines", "session", "via", "count"]);
const SWITCHES = new Set(["events", "json", "all"]);

export const USAGE = `usage: pnpm diagnostics [diagnostics|timings|pushes|checks|log|health] [options]

  diagnostics   what went wrong: the home's diagnostics journal, timings left out (default)
  timings       where the time goes: replies and each step of starting one, the last week by default
  pushes        every phone ping decision: counts by outcome, receipt errors and the latest few
  checks        is the home healthy: pings, turns, freezes, sign-ins, left running; exits 1 when one fails
  log           the home's own server log
  health        the home's health log

  --since 2h|3d|<date>   how far back (default: the last day)
  --kind account.        a kind or the start of one
  --source home|phone|desktop
  --thread <id>          one chat
  --limit 100            entries to show (at most ${PAGE_LIMIT} a read)
  --all                  read every entry in the window, page by page
  --count kind|botId|<field>  tally the entries by kind, dog, thread or one of their fields
  --events               show each entry's trace
  --json                 print what the home answered
  --contains <text>      log lines that contain this text
  --lines 200            log lines to show
  --session <file>       a home session (default ${MY_HOME_SESSION})
  --via <url>            a running home proxy instead of a session`;

export function sinceTime(text, now = Date.now()) {
  const span = SPAN.exec(text);
  const at = span ? now - Number(span[1]) * SPAN_MS[span[2]] : Date.parse(text);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

export function parseArgs(argv, now = Date.now()) {
  const options = { what: "diagnostics", events: false, json: false, all: false, count: null, session: MY_HOME_SESSION, via: null };
  const query = new URLSearchParams();
  const rest = [...argv];
  if (rest[0] && !rest[0].startsWith("--")) {
    const what = rest.shift();
    if (!(what in READS)) return `there is no ${what} to read; choose diagnostics, timings, pushes, checks, log or health`;
    options.what = what;
  }
  while (rest.length) {
    const flag = rest.shift();
    const name = flag.startsWith("--") ? flag.slice(2) : "";
    if (SWITCHES.has(name)) {
      options[name] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) return `${flag} is not an option`;
    const value = rest.shift();
    if (value === undefined || value.startsWith("--")) return `${flag} needs a value`;
    if (name === "session" || name === "via" || name === "count") options[name] = value;
    else if (name === "since" && options.what === "log") {
      const at = sinceTime(value, now);
      if (!at) return "--since is a span like 30m, 2h or 3d, or a date";
      query.set("since", at);
    } else query.set(name, value);
  }
  if (options.what === "diagnostics" && !query.has("kind")) query.set("skip", TIMING_KINDS);
  if (options.what === "timings") {
    if (!query.has("kind")) query.set("kind", TIMING_KINDS);
    if (!query.has("since")) query.set("since", "7d");
    options.all = true;
  }
  if (options.what === "pushes") {
    if (!query.has("kind")) query.set("kind", PUSH_KINDS);
    options.all = true;
  }
  if (options.what === "checks") {
    if (query.has("kind") || options.count) return "checks reads its own kinds; use --since, --json, --via or --session";
    if (!query.has("since")) query.set("since", CHECKS_WINDOW);
    options.all = true;
  }
  if (options.count || options.all) {
    if (options.what === "log" || options.what === "health") return "--all and --count read the diagnostics journal";
    query.set("limit", String(PAGE_LIMIT));
    options.all = true;
  }
  return { ...options, query };
}

function plainValue(value) {
  return typeof value === "string" && /\s/.test(value) ? JSON.stringify(value) : String(value);
}

export function entryLine(entry) {
  const parts = [entry.at.replace(/\.\d{3}Z$/, "Z"), entry.source.padEnd(7), entry.kind];
  if (entry.botId) parts.push(`dog ${entry.botId}`);
  if (entry.threadId) parts.push(`chat ${entry.threadId.slice(0, 8)}`);
  if (entry.app) parts.push(`app ${entry.app}`);
  const fields = Object.entries(entry.fields ?? {}).map(([name, value]) => `${name}=${plainValue(value)}`);
  if (fields.length) parts.push(fields.join(" "));
  if (entry.note) parts.push(`· ${entry.note}`);
  if (entry.events?.length) parts.push(`(${entry.events.length} trace events)`);
  return parts.join("  ");
}

export function eventLines(events = []) {
  return events.map((event) => {
    const fields = Object.entries(event.f ?? {}).map(([name, value]) => `${name}=${plainValue(value)}`).join(" ");
    return `    +${String(event.t).padStart(6)} ms  ${event.e}${fields ? `  ${fields}` : ""}`;
  });
}

export function percentile(sorted, share) {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(share * sorted.length) - 1))];
}

export function spread(values) {
  const sorted = values.filter((value) => typeof value === "number" && Number.isFinite(value)).sort((a, b) => a - b);
  return sorted.length ? { n: sorted.length, p50: percentile(sorted, 0.5), p90: percentile(sorted, 0.9), max: sorted.at(-1) } : null;
}

function spreadText(stats) {
  if (!stats) return "never".padStart(21);
  return [stats.p50, stats.p90, stats.max].map((value) => value.toFixed(1).padStart(5)).join(" /");
}

function grouped(entries, keyOf) {
  const groups = new Map();
  for (const entry of entries) {
    const key = keyOf(entry);
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  return [...groups].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
}

export const REPLY_STEPS = [
  ["message → prompt sent", null, "promptSent"],
  ["prompt sent → model answered", "promptSent", "modelAnswered"],
  ["model answered → first text", "modelAnswered", "firstWords"],
  ["first text → first shown", "firstWords", "firstShown"],
];

const isSeconds = (value) => typeof value === "number" && Number.isFinite(value);

export function replySteps(fields = {}) {
  return REPLY_STEPS.map(([, from, to]) => {
    const start = from === null ? 0 : fields[from];
    return isSeconds(start) && isSeconds(fields[to]) ? Math.round((fields[to] - start) * 10) / 10 : null;
  });
}

function replyGroupLines(label, replies) {
  const fields = replies.map((entry) => entry.fields ?? {});
  const failed = fields.filter((field) => field.ok === false).length;
  const steps = fields.map((field) => replySteps(field));
  const rows = [
    ["first shown", spread(fields.map((field) => field.firstShown))],
    ...REPLY_STEPS.map(([name], index) => [`  ${name}`, spread(steps.map((step) => step[index]))]),
    ["first words", spread(fields.map((field) => field.firstWords))],
    ["done", spread(fields.map((field) => field.done))],
  ];
  const lines = [`  ${label} (${replies.length}${failed ? `, ${failed} failed` : ""})`];
  for (const [name, stats] of rows) if (stats || name === "first shown") lines.push(`    ${name.padEnd(32)} ${String(stats?.n ?? 0).padStart(5)}  ${spreadText(stats)}`);
  const held = fields.filter((field) => field.holdsBeforeText > 0);
  const tooled = fields.filter((field) => field.toolsBeforeText > 0).length;
  if (held.length || tooled) {
    const why = grouped(held, (field) => String(field.holdWhy ?? "?")).map(([reason, list]) => `${reason} ${list.length}`).join(", ");
    lines.push(`    before any text: ${tooled} with tools, ${held.length} held${why ? ` (${why})` : ""}`);
  }
  const prompt = spread(fields.map((field) => field.promptTokens));
  const shares = fields.filter((field) => field.inputTokens > 0 && isSeconds(field.cacheRead)).map((field) => field.cacheRead / field.inputTokens);
  if (prompt || shares.length) {
    const share = spread(shares);
    lines.push(`    prompt ${prompt ? `${Math.round(prompt.p50)} tokens p50` : "not counted"}, cache read ${share ? `${Math.round(share.p50 * 100)}% of input p50, ${Math.round(percentile([...shares].sort((a, b) => a - b), 0.1) * 100)}% at the low end` : "not counted"}`);
  }
  return lines;
}

const engineStart = (fields = {}) => fields.warm === true ? "warm engine" : fields.warm === false ? "cold engine" : "engine start not marked";
const modelSetting = (fields = {}) => [fields.engine ?? "?", fields.model, fields.effort ? `Thinking ${fields.effort}` : null].filter(Boolean).join(" · ");

export function replyReport(list) {
  const lines = [`replies (${list.length}): seconds from the message, p50 / p90 / max; each reply's four steps add up to its first shown`];
  lines.push(...replyGroupLines("all", list));
  for (const [label, replies] of grouped(list, (entry) => engineStart(entry.fields))) lines.push(...replyGroupLines(label, replies));
  for (const [label, replies] of grouped(list, (entry) => modelSetting(entry.fields))) lines.push(...replyGroupLines(label, replies));
  return lines;
}

export function timingReport(entries) {
  const lines = [];
  for (const [kind, list] of grouped(entries, (entry) => entry.kind)) {
    if (lines.length) lines.push("");
    if (kind === "timing.reply") {
      lines.push(...replyReport(list));
      continue;
    }
    lines.push(`${kind.replace(/^timing\./, "")} (${list.length}): seconds per step, p50 / p90 / max`);
    const steps = new Map();
    for (const entry of list) {
      for (const [field, value] of Object.entries(entry.fields ?? {})) if (typeof value === "number") steps.set(field, [...(steps.get(field) ?? []), value]);
    }
    const rows = [...steps].map(([field, values]) => [field, spread(values)]).sort((a, b) => Number(a[0] === "total") - Number(b[0] === "total") || b[1].p90 - a[1].p90 || a[0].localeCompare(b[0]));
    for (const [field, stats] of rows) lines.push(`  ${field.padEnd(32)} ${String(stats.n).padStart(5)}  ${spreadText(stats)}`);
  }
  return lines.length ? lines : ["No timings in that window."];
}

export function pushReport(entries, latest = LATEST_PUSHES) {
  const decisions = entries.filter((entry) => entry.kind === "push.decision");
  const receipts = entries.filter((entry) => entry.kind === "push.receipt");
  if (!decisions.length && !receipts.length) return ["No phone pings in that window."];
  const lines = [`ping decisions (${decisions.length}) by outcome`];
  for (const [outcome, list] of grouped(decisions, (entry) => String(entry.fields?.outcome ?? "?"))) {
    const reasons = grouped(list.filter((entry) => entry.fields?.why), (entry) => String(entry.fields.why)).map(([why, rows]) => `${why} ${rows.length}`);
    lines.push(`  ${outcome.padEnd(14)} ${String(list.length).padStart(5)}${reasons.length ? `  ${reasons.join(", ")}` : ""}`);
  }
  lines.push("", `receipt problems (${receipts.length})`);
  for (const [error, list] of grouped(receipts, (entry) => String(entry.fields?.error ?? "?"))) lines.push(`  ${String(list.length).padStart(5)}  ${error}`);
  lines.push("", `latest ${Math.min(latest, decisions.length)} decisions`);
  for (const entry of decisions.slice(0, latest)) lines.push(`  ${entryLine(entry)}`);
  return lines;
}

const ENTRY_KEYS = new Set(["kind", "source", "botId", "threadId", "app"]);

export function tally(entries, by) {
  const counts = new Map();
  for (const entry of entries) {
    const value = ENTRY_KEYS.has(by) ? entry[by] : entry.fields?.[by];
    const key = value === undefined ? "(none)" : String(value);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([key, count]) => `${String(count).padStart(6)}  ${key}`);
}

function target(options) {
  if (options.via) return { origin: new URL(options.via).origin, headers: {} };
  const home = readSession(options.session);
  return { origin: home.url.origin, headers: { authorization: `Bearer ${home.token}` } };
}

function errorText(text) {
  try {
    return JSON.parse(text).error ?? text.slice(0, 300);
  } catch {
    return text.slice(0, 300);
  }
}

async function read(home, path, query, fetchImpl) {
  const response = await fetchImpl(`${home.origin}${path}${query.size ? `?${query}` : ""}`, { headers: { ...home.headers, accept: "application/json, text/plain" } });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(response.status === 404 && path === READS.diagnostics ? "this home keeps no diagnostics yet (it is older than the journal)" : `the home answered ${response.status}: ${errorText(text)}`);
  }
  return text;
}

export async function readAll(home, query, fetchImpl) {
  const kept = [];
  const seen = new Set();
  let page = new URLSearchParams(query);
  for (let pages = 0; pages < MAX_PAGES; pages += 1) {
    const { entries } = JSON.parse(await read(home, READS.diagnostics, page, fetchImpl));
    let added = 0;
    for (const entry of entries) {
      const key = JSON.stringify(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      kept.push(entry);
      added += 1;
    }
    if (entries.length < Number(page.get("limit") ?? PAGE_LIMIT) || added === 0) return { entries: kept, complete: true };
    page = new URLSearchParams(page);
    page.set("until", entries.at(-1).at);
  }
  return { entries: kept, complete: false };
}

export async function run(argv, { out = (line) => process.stdout.write(`${line}\n`), fetchImpl = fetch, now = Date.now() } = {}) {
  const options = parseArgs(argv, now);
  if (typeof options === "string") throw new Error(`${options}\n\n${USAGE}`);
  const home = target(options);
  if (!JOURNAL_VIEWS.has(options.what)) {
    const text = await read(home, READS[options.what], options.query, fetchImpl);
    out(text.replace(/\n$/, ""));
    return;
  }
  if (options.what === "checks") return runChecks(home, options, fetchImpl, out, now);
  const { entries, complete } = options.all
    ? await readAll(home, options.query, fetchImpl)
    : { ...JSON.parse(await read(home, READS.diagnostics, options.query, fetchImpl)), complete: true };
  if (options.json) {
    out(JSON.stringify({ entries }, null, 2));
    return;
  }
  if (options.count) {
    for (const line of tally(entries, options.count)) out(line);
    out(`${entries.length} entries${complete ? "" : `, the newest ${MAX_PAGES * PAGE_LIMIT} only`}`);
    return;
  }
  if (options.what === "pushes") {
    for (const line of pushReport(entries)) out(line);
    if (!complete) out(`the newest ${MAX_PAGES * PAGE_LIMIT} entries only`);
    return;
  }
  if (options.what === "timings") {
    for (const line of timingReport(entries)) out(line);
    if (!complete) out(`the newest ${MAX_PAGES * PAGE_LIMIT} entries only`);
    return;
  }
  if (!entries.length) out("Nothing in that window.");
  for (const entry of entries) {
    out(entryLine(entry));
    if (options.events) for (const line of eventLines(entry.events)) out(line);
  }
}

async function runChecks(home, options, fetchImpl, out, now) {
  const since = sinceTime(options.query.get("since"), now);
  if (!since) throw new Error("--since is a span like 30m, 2h or 3d, or a date");
  const entries = [];
  let complete = true;
  for (const kind of CHECK_KINDS) {
    const query = new URLSearchParams(options.query);
    query.set("kind", kind);
    const read = await readAll(home, query, fetchImpl);
    entries.push(...read.entries);
    complete &&= read.complete;
  }
  const report = checkReport(entries, now, now - Date.parse(since));
  const failed = report.filter((check) => check.status === "fail").length;
  if (options.json) out(JSON.stringify({ since, until: new Date(now).toISOString(), complete, checks: report }, null, 2));
  else {
    for (const line of checkLines(report, `home checks from ${since.replace(/\.\d{3}Z$/, "Z")} to ${new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z")}, ${entries.length} entries read`)) out(line);
    if (!complete) out(`some kinds had more than ${MAX_PAGES * PAGE_LIMIT} entries; only the newest were read`);
  }
  return { failed };
}

if (import.meta.main) {
  if (process.argv.includes("--help")) {
    process.stdout.write(`${USAGE}\n`);
  } else {
    run(process.argv.slice(2)).then((result) => {
      if (result?.failed) process.exitCode = 1;
    }, (error) => {
      process.stderr.write(`diagnostics: ${error.message}\n`);
      process.exitCode = 1;
    });
  }
}
