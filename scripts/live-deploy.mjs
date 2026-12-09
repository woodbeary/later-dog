import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CHECKED_ENV, LIVE_WORKERS, PERSON_QUIET_MS, applicationName, deployVerdict, personMessages, rolledOut, rolloutOf } from "./live-deploy-verdict.mjs";
import { writeHomeDockerfile } from "./home-builds.mjs";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const HOME_SCRIPT = LIVE_WORKERS.home.script;
const HOME_CLASSES = ["CloudHomeHost", "CloudHomeHostLarge"];

function say(line) {
  process.stdout.write(`live deploy: ${line}\n`);
}

async function cf(args) {
  const { stdout } = await run("cf", args, { maxBuffer: 64 << 20, env: { ...process.env, TMPDIR: process.env.TMPDIR ?? tmpdir() } });
  const start = stdout.search(/[[{]/);
  if (start < 0) throw new Error(`cf ${args.slice(0, 3).join(" ")} printed no JSON`);
  return JSON.parse(stdout.slice(start));
}

function parseConfig(text) {
  return JSON.parse(text.replace(/^\s*\/\/.*$/gm, ""));
}

async function liveApplications(script) {
  const all = await cf(["containers", "applications", "list"]);
  return all.filter((app) => app.name.startsWith(`${script}-`));
}

async function activeInstances(applicationId) {
  return cf(["containers", "applications", "instances", "list", "--application-id", applicationId, "--state", "active"]);
}

async function recentPersonEvents(asOf) {
  const body = {
    queryId: "live-deploy-person-check",
    view: "events",
    limit: 2000,
    timeframe: { from: asOf - PERSON_QUIET_MS, to: asOf },
    parameters: {
      datasets: ["cloudflare-workers"],
      filters: [
        { key: "$workers.scriptName", operation: "eq", type: "string", value: HOME_SCRIPT },
        { key: "$workers.event.request.method", operation: "eq", type: "string", value: "POST" },
        { key: "$workers.event.request.url", operation: "includes", type: "string", value: "/api/bots/" },
      ],
    },
  };
  const result = await cf(["o11y", "telemetry", "query", "--body", JSON.stringify(body)]);
  return (result.events?.events ?? []).map((event) => {
    const request = event.$workers?.event?.request ?? {};
    return { at: event.timestamp, method: request.method, url: request.url, organization: request.cf?.asOrganization };
  });
}

async function homeActivity(machineIds) {
  if (!machineIds.length) return [];
  const require = createRequire(join(root, LIVE_WORKERS.home.dir, "package.json"));
  const dir = await mkdtemp(join(tmpdir(), "laterdog-live-deploy-"));
  const configPath = join(dir, "wrangler.json");
  await writeFile(configPath, JSON.stringify({
    name: "laterdog-live-deploy-check",
    compatibility_date: "2026-10-01",
    services: [{ binding: "HOMES", service: HOME_SCRIPT, entrypoint: "HomesApi", remote: true }],
  }));
  const proxy = await require("wrangler").getPlatformProxy({ configPath, envFiles: [], persist: false, remoteBindings: true });
  try {
    return await proxy.env.HOMES.activity(machineIds);
  } catch (error) {
    const why = `the live ${HOME_SCRIPT} Worker did not answer activity: ${String(error?.message ?? error).slice(0, 160)}`;
    return machineIds.map((machineId) => ({ machineId, busy: null, why }));
  } finally {
    await proxy.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}

async function gather(worker, configPath, asOf) {
  const config = parseConfig(await readFile(configPath, "utf8"));
  const configured = (config.containers ?? []).map((container) => ({
    name: applicationName(worker.script, container.class_name),
    policy: container.scheduling_policy ?? "default",
    configRegions: container.constraints?.regions ?? [],
    liveRegions: [],
    prepared: 0,
  }));
  if (rolledOut(configured).length === 0) return { people: [], homes: [], apps: configured };
  const live = await liveApplications(worker.script);
  const apps = configured.map((app) => {
    const found = live.find((candidate) => candidate.name === app.name);
    return { ...app, liveRegions: found?.constraints?.regions ?? [], prepared: found?.health?.instances?.healthy ?? 0 };
  });
  const homeApps = (await liveApplications(HOME_SCRIPT)).filter((app) => HOME_CLASSES.some((name) => app.name === applicationName(HOME_SCRIPT, name)));
  const machineIds = (await Promise.all(homeApps.map((app) => activeInstances(app.id)))).flat().map((instance) => instance.name).filter(Boolean);
  const [events, homes] = await Promise.all([recentPersonEvents(asOf), homeActivity([...new Set(machineIds)])]);
  return { people: personMessages(events), homes, apps };
}

function wranglerBin(dir) {
  return join(root, dir, "node_modules", "wrangler", "bin", "wrangler.js");
}

function option(args, name) {
  const index = args.indexOf(name);
  if (index < 0) return { value: undefined, rest: args };
  return { value: args[index + 1], rest: [...args.slice(0, index), ...args.slice(index + 2)] };
}

export async function main(argv) {
  if (argv[0] === "--build-hook") {
    const script = argv[1];
    if (process.env[CHECKED_ENV] === script) return 0;
    process.stderr.write(`${script} deploys only through the live deploy check, which first makes sure nobody is using their home or computers: run \`pnpm run deploy\` in its package, or \`node scripts/live-deploy.mjs <home|computers>\` from the repository root.\n`);
    return 1;
  }
  const worker = LIVE_WORKERS[argv[0]];
  if (!worker) {
    process.stderr.write(`usage: node scripts/live-deploy.mjs <${Object.keys(LIVE_WORKERS).join("|")}> [--check-only] [--as-of <ISO time>] [wrangler deploy options]\n`);
    return 2;
  }
  const checkOnly = argv.includes("--check-only");
  const { value: asOfText, rest: afterAsOf } = option(argv.slice(1).filter((arg) => arg !== "--check-only"), "--as-of");
  const { value: configName, rest: wranglerArgs } = option(afterAsOf, "--config");
  const configPath = join(root, worker.dir, configName ?? worker.config);
  const asOf = asOfText ? Date.parse(asOfText) : Date.now();
  if (Number.isNaN(asOf)) throw new Error(`--as-of ${asOfText} is not a time`);
  const rollout = checkOnly && !wranglerArgs.some((arg) => arg.startsWith("--containers-rollout")) ? "gradual" : rolloutOf(wranglerArgs);
  const gathered = rollout === "none" || rollout === "dry-run" ? { people: [], homes: [], apps: [] } : await gather(worker, configPath, asOf);
  const verdict = deployVerdict({ now: asOf, rollout, ...gathered });
  for (const line of verdict.lines) say(line);
  for (const line of verdict.refusals) say(`REFUSED ${line}`);
  if (!verdict.allowed) {
    say(`${worker.script} was not deployed. A deploy that leaves containers alone can go now with --containers-rollout=none.`);
    return 1;
  }
  if (checkOnly) {
    say(`${worker.script} could deploy now`);
    return 0;
  }
  if (worker === LIVE_WORKERS.home) await writeHomeDockerfile();
  const child = spawn(process.execPath, [wranglerBin(worker.dir), "deploy", "--config", configPath, ...wranglerArgs], {
    cwd: join(root, worker.dir),
    stdio: "inherit",
    env: { ...process.env, [CHECKED_ENV]: worker.script },
  });
  return new Promise((resolve) => child.on("exit", (code) => resolve(code ?? 1)));
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
    process.stderr.write(`live deploy: ${error.message}\n`);
    process.exit(1);
  });
}
