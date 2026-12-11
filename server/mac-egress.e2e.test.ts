import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createComputerSharing } from "../electron/computer-sharing.mjs";
import { createMacEgress } from "../electron/mac-egress.mjs";
import { cloudPairingSignature } from "./cloud-home.ts";
import { EGRESS_LIMITS } from "./laterdog/mac-egress-settings.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { leasePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const HOST = "laterdog-t-0123456789ab.fly.dev";
const MAC = "Jo's MacBook Air";
const secret = randomBytes(32).toString("base64url");
let home = "";
let base = "";
let child: ChildProcess | undefined;
let log = "";
let owner = "";
let connector: ReturnType<typeof createComputerSharing> | undefined;

const forwarded = { host: HOST, "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https", origin: `https://${HOST}` };

async function api(method: string, path: string, options: { body?: unknown; token?: string } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...forwarded,
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "laterdog-mac-egress-home-"));
  const dataDir = join(home, ".laterdog");
  mkdirSync(dataDir, { recursive: true });
  const port = await leasePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  const offlinePrelude = `data:text/javascript,${encodeURIComponent('const real = globalThis.fetch; globalThis.fetch = async (url, init) => String(url).startsWith("http://127.0.0.1:") ? real(url, init) : new Response("offline fixture", { status: 503 });')}`;
  child = spawn(process.execPath, ["--import", offlinePrelude, join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."),
    env: {
      PATH: process.env.PATH, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: home, USERPROFILE: home, LATERDOG_HOME: dataDir, LATERDOG_SERVER_PORT: String(port), LATERDOG_WEBHOOK_PORT: String(port + 1),
      LATERDOG_CLOUD_ROLE: "home", LATERDOG_CLOUD_MACHINE_ID: "3f9c2a4e-8b1d-4c6e-9a7f-2d5e8c1b0a93", LATERDOG_CLOUD_ADMIN_URL: "https://cloud.example.test",
      LATERDOG_CLOUD_BOOTSTRAP_SECRET: secret, LATERDOG_PUBLIC_URL: `https://${HOST}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk) => { log += chunk; });
  child.stderr?.on("data", (chunk) => { log += chunk; });
  const deadline = Date.now() + 25_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`the Cloud home exited:\n${log}`);
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch {}
    if (Date.now() > deadline) throw new Error(`the Cloud home did not start:\n${log}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const body = JSON.stringify({ label: "later.dog app (Cloud)", ttlSeconds: 300 });
  const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(16).toString("base64url");
  const granted = await (await fetch(`${base}/api/cloud/pairing`, { method: "POST", headers: {
    host: HOST, "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https", "content-type": "application/json",
    "x-laterdog-cloud-timestamp": timestamp, "x-laterdog-cloud-nonce": nonce, "x-laterdog-cloud-signature": `v1=${cloudPairingSignature(secret, timestamp, nonce, body)}`,
  }, body })).json() as { code: string };
  const paired = await api("POST", "/api/auth/pair", { body: { code: granted.code } });
  expect(paired.status, JSON.stringify(paired.body)).toBe(200);
  owner = paired.body.token;
}, 40_000);

afterAll(async () => {
  connector?.close();
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  if (home) await removeTempDir(home);
});

it("a Cloud home offers the Mac's internet, keeps it off until the owner turns it on, and shows the lent Mac carrying it", async () => {
  expect((await api("GET", "/.well-known/laterdog/environment")).body.capabilities).toMatchObject({ sharedComputers: true, cloudHome: true, macEgress: true });
  expect(await api("GET", "/api/egress", { token: owner })).toEqual({ status: 200, body: { on: false, via: "cloud", mac: null, why: "off", limits: EGRESS_LIMITS } });
  expect((await api("PUT", "/api/egress", { token: owner, body: { on: "yes" } })).status).toBe(400);
  expect((await api("PUT", "/api/egress", { token: owner, body: { on: true } })).body).toMatchObject({ on: true, via: "cloud", mac: null, why: "no-mac" });

  const macHome = realpathSync(mkdtempSync(join(tmpdir(), "laterdog-mac-egress-mac-")));
  const env = { id: "my-cloud", name: "My Cloud", origin: base };
  class BearerSocket extends WebSocket {
    constructor(url: string, init: { headers: Record<string, string> }) {
      super(url, { headers: { ...init.headers, authorization: `Bearer ${owner}` } } as never);
    }
  }
  const egress = createMacEgress({
    WebSocket: BearerSocket as never,
    lookup: async (host) => isIP(host) ? [{ address: host, family: isIP(host) }] : [],
    vetAddress: (address) => address === "127.0.0.1",
  });
  connector = createComputerSharing({
    file: join(home, "desktop-profile", "computer-sharing.json"), environments: () => [env], cuaConnection: async () => null,
    hostControl: async () => ({ renew: async () => {}, release: async () => {} }),
    enabled: async () => false,
    cloud: () => ({ status: "connected", accountId: "acct_fixture", origin: base }),
    home: macHome, computerName: () => MAC, retryMs: 500, egress,
    fetch: (url: string, init: RequestInit) => fetch(url, { ...init, headers: { ...init.headers as Record<string, string>, authorization: `Bearer ${owner}`, ...forwarded } }),
  });
  connector.start({ maintainer: false });
  await expect.poll(() => connector!.cloudState(env).connected, { timeout: 8000 }).toBe(true);
  await expect.poll(() => egress.connected(), { timeout: 8000 }).toBe(true);
  await expect.poll(() => connector!.cloudState(env).egress, { timeout: 5000 }).toBe(true);
  const carried = (await api("GET", "/api/egress", { token: owner })).body;
  expect(carried).toEqual({ on: true, via: "mac", mac: { id: expect.any(String), name: MAC, online: true, ready: true }, limits: EGRESS_LIMITS });

  await new Promise((resolve) => setTimeout(resolve, 21_000));
  expect(egress.connected(), "a poll that says the home holds this Mac's tunnel leaves it alone").toBe(true);

  expect((await api("PUT", "/api/mac-access", { token: owner, body: { computers: { [carried.mac.id]: "never" } } })).status).toBe(200);
  expect((await api("GET", "/api/egress", { token: owner })).body).toMatchObject({ on: true, via: "cloud", why: "mac-never" });
  await expect.poll(() => connector!.cloudState(env).egress, { timeout: 5000 }).toBeUndefined();
  expect((await api("PUT", "/api/mac-access", { token: owner, body: { computers: { [carried.mac.id]: "always" } } })).status).toBe(200);
  expect((await api("GET", "/api/egress", { token: owner })).body).toMatchObject({ on: true, via: "mac" });
  await expect.poll(() => connector!.cloudState(env).egress, { timeout: 5000 }).toBe(true);
  expect((await api("PUT", "/api/egress", { token: owner, body: { on: false } })).body).toMatchObject({ on: false, via: "cloud", why: "off" });
  await expect.poll(() => connector!.cloudState(env).egress, { timeout: 5000 }).toBeUndefined();
  expect(egress.connected(), "the tunnel stays up while the setting is off, ready for the owner to turn it on").toBe(true);
  expect((await api("PUT", "/api/egress", { token: owner, body: { on: true } })).body).toMatchObject({ on: true, via: "mac" });
  await expect.poll(() => connector!.cloudState(env).egress, { timeout: 5000 }).toBe(true);

  await connector.setHome(false);
  await expect.poll(() => egress.connected(), { timeout: 5000 }).toBe(false);
  await expect.poll(async () => (await api("GET", "/api/egress", { token: owner })).body.via, { timeout: 5000 }).toBe("cloud");
  expect((await api("PUT", "/api/egress", { token: owner, body: { on: false } })).body).toMatchObject({ on: false, via: "cloud", why: "off" });
  rmSync(macHome, { recursive: true, force: true });
}, 60_000);
