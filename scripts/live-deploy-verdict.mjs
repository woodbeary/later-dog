export const PERSON_QUIET_MS = 20 * 60_000;

export const PERSON_MESSAGE_PATH = /^\/api\/bots\/[^/]+\/(?:messages|warm)$/;

const CLOUDFLARE_ORGANIZATION = "Cloudflare, Inc.";

export const LIVE_WORKERS = {
  home: { script: "laterdog-home", dir: "deploy/laterdog/home", config: "wrangler.production.json" },
  computers: { script: "laterdog-computers", dir: "deploy/laterdog/computers", config: "wrangler.jsonc" },
};

export const CHECKED_ENV = "LATERDOG_LIVE_DEPLOY";

export function rolloutOf(args) {
  if (args.includes("--dry-run")) return "dry-run";
  const flag = args.find((arg) => arg.startsWith("--containers-rollout="));
  const index = args.indexOf("--containers-rollout");
  const value = flag ? flag.slice("--containers-rollout=".length) : index >= 0 ? args[index + 1] : "gradual";
  return value === "none" ? "none" : value === "immediate" ? "immediate" : "gradual";
}

export function personMessages(events) {
  const latest = new Map();
  for (const event of events) {
    if (event.method !== "POST" || event.organization === CLOUDFLARE_ORGANIZATION) continue;
    let url;
    try {
      url = new URL(event.url);
    } catch {
      continue;
    }
    if (!PERSON_MESSAGE_PATH.test(url.pathname)) continue;
    latest.set(url.hostname, Math.max(latest.get(url.hostname) ?? 0, event.at));
  }
  return [...latest].map(([host, at]) => ({ host, at }));
}

export function applicationName(script, className) {
  return `${script}-${className.toLowerCase()}`;
}

function sameRegions(a, b) {
  return JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...(b ?? [])].sort());
}

function regionsText(regions) {
  return regions?.length ? regions.join(", ") : "any region";
}

export function rolledOut(apps) {
  return apps.filter((app) => app.policy !== "durable_object");
}

export function deployVerdict({ now, rollout, people, homes, apps }) {
  const lines = [];
  const refusals = [];
  if (rollout === "dry-run") return { allowed: true, lines: ["dry run: nothing is deployed"], refusals };
  if (rollout === "none") {
    return { allowed: true, lines: ["Worker code only (--containers-rollout=none): no home or computer restarts, and the deployed images stay"], refusals };
  }
  for (const app of apps) {
    if (app.policy === "durable_object") lines.push(`${app.name}: runs beside its Durable Object, which starts new images itself; this deploy restarts none of its computers`);
  }
  const rolled = rolledOut(apps);
  if (rolled.length === 0) {
    lines.push("no container app here takes part in a rollout, so this deploy restarts no home or computer");
    return { allowed: true, lines, refusals };
  }
  for (const { host, at } of people) {
    const minutes = Math.floor((now - at) / 60_000);
    if (now - at < PERSON_QUIET_MS) refusals.push(`${host}: the person sent or started a message ${minutes} min ago; wait until ${PERSON_QUIET_MS / 60_000} min have passed`);
  }
  if (!people.length) lines.push(`no message from anyone in the last ${PERSON_QUIET_MS / 60_000} min`);
  for (const home of homes) {
    if (home.busy === true) refusals.push(`${home.machineId}: a turn is running`);
    else if (home.busy === null) refusals.push(`${home.machineId}: cannot tell whether a turn is running (${home.why ?? "no answer"})`);
    else lines.push(`${home.machineId}: no turn running`);
  }
  for (const app of rolled) {
    if (!sameRegions(app.configRegions, app.liveRegions)) {
      refusals.push(`${app.name}: its prepared instances are in ${regionsText(app.liveRegions)} but this deploy moves it to ${regionsText(app.configRegions)}, where none are prepared yet`);
      continue;
    }
    if (!(app.prepared >= 1)) refusals.push(`${app.name}: no prepared instance is waiting in ${regionsText(app.liveRegions)}, so a restarted home would wait for a new one`);
    else lines.push(`${app.name}: ${app.prepared} prepared instance(s) waiting in ${regionsText(app.liveRegions)}`);
  }
  return { allowed: refusals.length === 0, lines, refusals };
}
