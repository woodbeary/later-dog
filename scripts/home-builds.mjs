import { execFile, spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CHECKED_ENV, LIVE_WORKERS, applicationName } from "./live-deploy-verdict.mjs";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const HOME = LIVE_WORKERS.home;
const HOME_DIR = join(root, HOME.dir);
const REGISTRY = "registry.cloudflare.com/da1336ec3e3f7d9a4971022ae074c5d7/laterdog-home-reliability@sha256:";

export const BUILDS_BRANCH = "main";
export const CLOUD_HOME_CLASS = "CloudHome";
export const GENERATED_DOCKERFILE = "./.builds/Dockerfile";
export const FROZEN_HOME_IMAGES = {
  CloudHomeHost: `${REGISTRY}b8ca34cab5a819e9890915917e6396b7374c3cfc68db2431aea1477ca9f99a0a`,
  CloudHomeHostLarge: `${REGISTRY}f1b95d6e682448c34f19d49fa8e837007ee8977aa11479441eff360106ae29c2`,
};

const FROM = /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?\s*$/i;

function say(line) {
  process.stdout.write(`home builds: ${line}\n`);
}

export function dockerStages(text) {
  const lines = text.replace(/\n+$/, "").split("\n");
  const preamble = [];
  const stages = [];
  for (const line of lines) {
    const from = FROM.exec(line);
    if (from) stages.push({ base: from[1], name: from[2] ?? null, lines: [line] });
    else if (stages.length) stages[stages.length - 1].lines.push(line);
    else preamble.push(line);
  }
  return { preamble, stages };
}

function trimmed(lines) {
  const kept = [...lines];
  while (kept.length && kept[kept.length - 1].trim() === "") kept.pop();
  return kept;
}

export function homeDockerfile(rootText, homeText, build = "") {
  const app = dockerStages(rootText);
  const home = dockerStages(homeText);
  if (app.preamble.some((line) => line.trim())) throw new Error("The repository Dockerfile has lines before its first stage.");
  if (!app.stages.some((stage) => stage.name === "cloud-home")) throw new Error("The repository Dockerfile has no cloud-home stage.");
  const finals = home.stages.filter((stage) => stage.base === "${BASE_IMAGE}");
  if (finals.length !== 1 || home.stages[home.stages.length - 1] !== finals[0]) throw new Error("The home Dockerfile must end with one stage built FROM ${BASE_IMAGE}.");
  if (home.preamble.some((line) => line.trim() && !line.startsWith("ARG BASE_IMAGE="))) throw new Error("The home Dockerfile has more than BASE_IMAGE before its first stage.");
  const taken = new Set(app.stages.map((stage) => stage.name).filter(Boolean));
  const clash = home.stages.find((stage) => stage.name && taken.has(stage.name));
  if (clash) throw new Error(`Both Dockerfiles name a stage ${clash.name}.`);
  if (/["\\$\s]/.test(build)) throw new Error(`The build name ${JSON.stringify(build)} is not a plain word.`);
  const stamped = (line) => (line.startsWith("ARG LATERDOG_BUILD=") ? `ARG LATERDOG_BUILD="${build}"` : line);
  const homeStages = home.stages.map((stage) => stage === finals[0]
    ? ["FROM cloud-home", ...stage.lines.slice(1).map(stamped)]
    : stage.lines);
  const appStages = app.stages.filter((stage) => stage.name !== "server").map((stage) => trimmed(stage.lines));
  return `${[...appStages, ...homeStages.map(trimmed)].map((lines) => lines.join("\n")).join("\n\n")}\n`;
}

export function buildsRefusal(env) {
  if (env.WORKERS_CI !== "1") return "this deploy runs only inside Workers Builds; from a Mac, use `pnpm run deploy` in deploy/laterdog/home";
  if (env.WORKERS_CI_BRANCH !== BUILDS_BRANCH) return `this build is for ${env.WORKERS_CI_BRANCH || "an unnamed branch"}; only ${BUILDS_BRANCH} deploys the home Worker`;
  return null;
}

export function configRefusals(config) {
  const refusals = [];
  const containers = config.containers ?? [];
  for (const [className, image] of Object.entries(FROZEN_HOME_IMAGES)) {
    const entry = containers.find((candidate) => candidate.class_name === className);
    if (!entry) refusals.push(`${className} is missing, and a deploy without it would remove the computers of every home still on it`);
    else if (entry.image !== image) refusals.push(`${className} names ${entry.image}, not ${image}; a new image there restarts every home on it at once, so move those homes by hand with the live deploy check`);
  }
  for (const entry of containers) {
    if (entry.class_name === CLOUD_HOME_CLASS || entry.class_name in FROZEN_HOME_IMAGES) continue;
    refusals.push(`${entry.class_name} is a container this deploy does not know`);
  }
  const cloud = containers.find((entry) => entry.class_name === CLOUD_HOME_CLASS);
  if (!cloud) refusals.push(`${CLOUD_HOME_CLASS} is missing`);
  else if (cloud.scheduling_policy !== "durable_object") refusals.push(`${CLOUD_HOME_CLASS} must run beside its Durable Object, so that a deploy restarts none of its homes`);
  else if (cloud.images?.home?.dockerfile !== GENERATED_DOCKERFILE) refusals.push(`${CLOUD_HOME_CLASS} must build its home image from ${GENERATED_DOCKERFILE}`);
  return refusals;
}

export function liveRefusals(config, applications) {
  const refusals = [];
  for (const entry of config.containers ?? []) {
    if (entry.scheduling_policy === "durable_object") continue;
    const name = applicationName(config.name, entry.class_name);
    const live = applications.find((application) => application.name === name);
    if (!live) continue;
    const liveDigest = String(live.image ?? "").match(/sha256:[a-f0-9]{64}$/)?.[0];
    if (!liveDigest || !entry.image?.endsWith(`@${liveDigest}`)) refusals.push(`${name} runs ${live.image || "an image it does not name"}, but this deploy names ${entry.image}; it would restart every home on it`);
  }
  return refusals;
}

function wrangler(args) {
  return [join(HOME_DIR, "node_modules", "wrangler", "bin", "wrangler.js"), ...args];
}

async function liveApplications(env) {
  const { stdout } = await run(process.execPath, wrangler(["containers", "list", "--json"]), { cwd: HOME_DIR, env, maxBuffer: 64 << 20 });
  const start = stdout.search(/[[{]/);
  if (start < 0) throw new Error("wrangler containers list printed no JSON");
  return JSON.parse(stdout.slice(start));
}

export async function writeHomeDockerfile(build = "") {
  const [rootText, homeText] = await Promise.all([readFile(join(root, "Dockerfile"), "utf8"), readFile(join(HOME_DIR, "Dockerfile"), "utf8")]);
  const target = join(HOME_DIR, GENERATED_DOCKERFILE);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, homeDockerfile(rootText, homeText, build));
  return target;
}

export async function main(env = process.env) {
  const refusal = buildsRefusal(env);
  if (refusal) {
    say(`not deployed: ${refusal}`);
    return 1;
  }
  const configPath = join(HOME_DIR, HOME.config);
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const fromConfig = configRefusals(config);
  const fromLive = fromConfig.length ? [] : liveRefusals(config, await liveApplications(env));
  for (const line of [...fromConfig, ...fromLive]) say(`REFUSED ${line}`);
  if (fromConfig.length || fromLive.length) {
    say(`${HOME.script} was not deployed`);
    return 1;
  }
  const build = String(env.WORKERS_CI_COMMIT_SHA ?? "").slice(0, 40);
  const dockerfile = await writeHomeDockerfile(build);
  say(`homes on ${CLOUD_HOME_CLASS} get the image built from ${build || "this checkout"} (${dockerfile}); each moves to it only once its person is away and its last save is clean`);
  say(`the old computers keep ${Object.values(FROZEN_HOME_IMAGES).map((image) => image.slice(-64, -52)).join(" and ")}, so this deploy restarts none of their homes`);
  const child = spawn(process.execPath, wrangler(["deploy", "--config", configPath]), {
    cwd: HOME_DIR,
    stdio: "inherit",
    env: { ...env, [CHECKED_ENV]: HOME.script },
  });
  const deployed = await new Promise((resolve) => child.on("exit", (code) => resolve(code ?? 1)));
  if (deployed !== 0) return deployed;
  const { main: releaseOnMerge } = await import("./build-release.mjs");
  return releaseOnMerge(env);
}

if (import.meta.main) {
  main().then((code) => process.exit(code), (error) => {
    process.stderr.write(`home builds: ${error.message}\n`);
    process.exit(1);
  });
}
