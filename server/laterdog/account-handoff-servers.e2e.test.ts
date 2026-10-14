import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createCloudAiAccounts } from "../../electron/cloud-ai-accounts.mjs";
import { cloudPairingSignature } from "../cloud-home.ts";
import { fixtureClaudeLogin, fixtureCodexLogin } from "../testing/fake-ai-logins.ts";
import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { freePortBlock } from "../testing/ports.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOST = "laterdog-t-0123456789ab.fly.dev";
const ORIGIN = `https://${HOST}`;
const UUID = "0f6c5a52-8d1e-4c3b-9a7e-2b1d0c9e8f7a";
const WORK = `claude-${UUID}`;
const SECRETS = /fixture-(?:claude|codex)-(?:access|refresh|id)-\d/;
const bootstrapSecret = randomBytes(32).toString("base64url");
const OFFLINE = `data:text/javascript,${encodeURIComponent('globalThis.fetch = async () => new Response("offline fixture", { status: 503 });')}`;
const edge = { host: HOST, "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" };

interface Fixture { name: string; home: string; dataDir: string; base: string; env: NodeJS.ProcessEnv; child?: ChildProcess; log: string }
let mac: Fixture;
let cloud: Fixture;
let ownerToken: string;
let records: string | null = null;

function fixtureClis(home: string) {
  const claude = join(home, "fixture-claude.mjs");
  writeFileSync(claude, `#!/usr/bin/env node
import { existsSync } from "node:fs";
import { join } from "node:path";
if (process.argv[2] === "auth") {
  const folder = process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME, ".claude");
  console.log(JSON.stringify({ loggedIn: existsSync(join(folder, ".credentials.json")) }));
  process.exit(0);
}
await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "testing", "fake-claude-cli.ts")).href)});
`, { mode: 0o755 });
  const codex = join(home, "fixture-codex.mjs");
  writeFileSync(codex, `#!/usr/bin/env node
import { existsSync } from "node:fs";
import { join } from "node:path";
if (process.argv[2] === "--version") { console.log("codex-cli 0.154.0"); process.exit(0); }
if (process.argv[2] === "login" && process.argv[3] === "status") {
  const folder = process.env.CODEX_HOME || join(process.env.HOME, ".codex");
  if (existsSync(join(folder, "auth.json"))) { console.log("Logged in using ChatGPT"); process.exit(0); }
  console.log("Not logged in"); process.exit(1);
}
process.exit(1);
`, { mode: 0o755 });
  return { claude, codex };
}

async function launch(name: "mac" | "cloud"): Promise<Fixture> {
  const home = mkdtempSync(join(tmpdir(), `laterdog-accounts-${name}-`));
  const dataDir = join(home, ".laterdog");
  mkdirSync(dataDir, { recursive: true });
  const cli = fixtureClis(home);
  const instances: Record<string, unknown> = {
    ...Object.fromEntries(["cursor", "openaiCompat", "qwen", "hermes", "pi", "chatgpt"].map((id) => [id, { driver: "not-a-real-driver" }])),
    claude: { driver: "claudeAgent", displayName: "Claude", config: { cli: cli.claude } },
    codex: { driver: "codex", displayName: "ChatGPT", config: { cli: cli.codex } },
    ...(name === "mac" ? { [WORK]: { driver: "claudeAgent", displayName: "Work Claude", config: { cli: cli.claude, configDir: join(dataDir, "providers", WORK) } } } : {}),
  };
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ instances }));
  if (name === "mac") {
    for (const [folder, file, text] of [
      [join(home, ".claude"), ".credentials.json", JSON.stringify({ claudeAiOauth: fixtureClaudeLogin(1) })],
      [join(dataDir, "providers", WORK), ".credentials.json", JSON.stringify({ claudeAiOauth: fixtureClaudeLogin(11) })],
      [join(home, ".codex"), "auth.json", JSON.stringify(fixtureCodexLogin(1))],
    ] as const) {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(join(folder, file), text, { mode: 0o600 });
    }
  }
  const port = await freePortBlock([0, 1]);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, USER: "fixture.user", LATERDOG_HOME: dataDir,
    LATERDOG_SERVER_PORT: String(port), LATERDOG_WEBHOOK_PORT: String(port + 1),
    ...(name === "cloud" ? {
      LATERDOG_CLOUD_ROLE: "home", LATERDOG_CLOUD_MACHINE_ID: "3f9c2a4e-8b1d-4c6e-9a7f-2d5e8c1b0a93", LATERDOG_CLOUD_ADMIN_URL: "https://cloud.example.test",
      LATERDOG_CLOUD_BOOTSTRAP_SECRET: bootstrapSecret, LATERDOG_PUBLIC_URL: ORIGIN,
    } : {}),
  };
  const fixture: Fixture = { name, home, dataDir, base: `http://127.0.0.1:${port}`, env, log: "" };
  const child = spawn(process.execPath, ["--import", OFFLINE, join(SERVER_DIR, "index.ts")], { cwd: join(SERVER_DIR, ".."), env, stdio: ["ignore", "pipe", "pipe"] });
  fixture.child = child;
  child.stdout?.on("data", (chunk) => { fixture.log += chunk; });
  child.stderr?.on("data", (chunk) => { fixture.log += chunk; });
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`the ${name} server exited:\n${fixture.log}`);
    try { if ((await (await fetch(`${fixture.base}/api/health`)).json() as { pid?: number }).pid === child.pid) return fixture; } catch {}
    if (Date.now() > deadline) throw new Error(`the ${name} server did not start:\n${fixture.log}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function cloudGrant() {
  const body = JSON.stringify({ label: "later.dog app (Cloud)", ttlSeconds: 300 });
  const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(16).toString("base64url");
  const response = await fetch(`${cloud.base}/api/cloud/pairing`, { method: "POST", body, headers: {
    ...edge, "content-type": "application/json", "x-laterdog-cloud-timestamp": timestamp, "x-laterdog-cloud-nonce": nonce,
    "x-laterdog-cloud-signature": `v1=${cloudPairingSignature(bootstrapSecret, timestamp, nonce, body)}`,
  } });
  const granted = await response.json() as { code: string };
  expect(response.status, JSON.stringify(granted)).toBe(200);
  return { origin: ORIGIN, code: granted.code };
}

async function instances(fixture: Fixture, token?: string) {
  const response = await fetch(`${fixture.base}/api/instances`, { headers: token ? { ...edge, authorization: `Bearer ${token}` } : {} });
  const body = await response.json() as { instances: Array<{ instanceId: string; displayName: string; snapshot: { state: string; authenticated?: boolean; reason?: string } }> };
  expect(response.status, JSON.stringify(body)).toBe(200);
  return new Map(body.instances.map((instance) => [instance.instanceId, instance]));
}

function engine() {
  return createCloudAiAccounts({
    localRequest: (route, init) => fetch(`${mac.base}${route}`, init),
    fetchImpl: ((url: string, init: RequestInit = {}) => fetch(String(url).replace(ORIGIN, cloud.base), {
      ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), ...edge },
    })) as typeof fetch,
    keychain: null,
    read: () => records,
    write: (contents) => { records = contents; },
  });
}
const home = { origin: ORIGIN, grant: cloudGrant };

beforeAll(async () => {
  [mac, cloud] = await Promise.all([launch("mac"), launch("cloud")]);
  const paired = await fetch(`${cloud.base}/api/auth/pair`, { method: "POST", headers: { ...edge, "content-type": "application/json" }, body: JSON.stringify({ code: (await cloudGrant()).code }) });
  ownerToken = (await paired.json() as { token: string }).token;
}, 90_000);

afterAll(async () => {
  for (const fixture of [mac, cloud]) {
    if (!fixture) continue;
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    await removeTempDir(fixture.home);
  }
});

it("a real Mac server and a real Cloud home move three sign-ins up and back, and neither side uses one the other holds", async () => {
  const before = await instances(mac);
  for (const id of ["claude", WORK, "codex"]) expect(before.get(id)?.snapshot, id).toMatchObject({ state: "available", authenticated: true });
  const homeBefore = await instances(cloud, ownerToken);
  expect(homeBefore.get("claude")?.snapshot.authenticated).toBe(false);
  expect(homeBefore.has(WORK)).toBe(false);

  const browser = await fetch(`${cloud.base}/api/cloud-accounts/claude`, { method: "PUT", headers: { ...edge, "content-type": "application/json" },
    body: JSON.stringify({ kind: "claude", displayName: "Claude", login: fixtureClaudeLogin(9) }) });
  expect([401, 403]).toContain(browser.status);

  const summary = await engine().ensure(home);
  expect(summary, cloud.log.slice(-3000)).toEqual({ moved: { claude: 2, chatgpt: 1 }, stayed: [], waiting: [] });

  const macAfter = await instances(mac);
  for (const id of ["claude", WORK, "codex"]) expect(macAfter.get(id)?.snapshot).toMatchObject({ state: "unavailable", reason: expect.stringContaining("on My Cloud") });
  const homeAfter = await instances(cloud, ownerToken);
  expect(homeAfter.get(WORK)).toMatchObject({ displayName: "Work Claude", snapshot: { state: "available", authenticated: true } });
  for (const id of ["claude", "codex"]) expect(homeAfter.get(id)?.snapshot, id).toMatchObject({ state: "available", authenticated: true });
  const workFile = join(cloud.dataDir, "providers", WORK, ".credentials.json");
  expect(statSync(workFile).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(workFile, "utf8"))).toEqual({ claudeAiOauth: fixtureClaudeLogin(11) });
  expect(JSON.parse(readFileSync(join(cloud.dataDir, "providers", "codex", "auth.json"), "utf8"))).toEqual(fixtureCodexLogin(1));
  expect(existsSync(join(cloud.home, ".claude", ".credentials.json"))).toBe(false);
  const config = JSON.parse(readFileSync(join(cloud.dataDir, "config.json"), "utf8")) as { instances: Record<string, { config?: { configDir?: string }; environment?: Record<string, string> }> };
  expect(config.instances[WORK]?.config?.configDir).toBe(join(cloud.dataDir, "providers", WORK));
  expect(config.instances.codex?.environment?.CODEX_HOME).toBe(join(cloud.dataDir, "providers", "codex"));

  writeFileSync(workFile, JSON.stringify({ claudeAiOauth: fixtureClaudeLogin(12) }), { mode: 0o600 });
  const back = await engine().bringBack(home);
  expect(back.stayed).toEqual([]);
  expect([...back.returned].sort()).toEqual(["ChatGPT", "Claude", "Work Claude"]);
  expect(JSON.parse(readFileSync(join(mac.dataDir, "providers", WORK, ".credentials.json"), "utf8"))).toEqual({ claudeAiOauth: fixtureClaudeLogin(12) });
  const macBack = await instances(mac);
  for (const id of ["claude", WORK, "codex"]) expect(macBack.get(id)?.snapshot, id).toMatchObject({ state: "available", authenticated: true });
  const homeBack = await instances(cloud, ownerToken);
  for (const id of ["claude", WORK, "codex"]) expect(homeBack.get(id)?.snapshot.authenticated, id).toBe(false);

  for (const log of [mac.log, cloud.log, records ?? ""]) expect(log).not.toMatch(SECRETS);
}, 120_000);
