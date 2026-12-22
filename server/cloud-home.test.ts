import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { afterEach, expect, it } from "vitest";
import {
  CLOUD_BROWSER_SIGN_IN_MAX_TTL_S, CLOUD_HOME_MARKER, CLOUD_IGNORED_KEYS, CLOUD_PAIRING_MAX_TTL_S, CLOUD_PAIRING_NONCE_MS, CLOUD_PAIRING_SKEW_S, cloudHomeConfiguration, cloudHomeConfigured,
  cloudHomeHost, cloudHomeOffersPlace, cloudHomePlaceRefusal, cloudPairingSignature, createCloudPairing, firstCloudTurnPatch, prepareCloudHomeVolume,
  withoutIgnoredCloudKeys,
} from "./cloud-home.ts";
import { childExitLine, cloudHomeChildEnvironments, cloudHomeServerArguments, codeTrustProblem, passwdIds, spawnWithSecrets } from "./cloud-home-start.ts";
import { HOME_FATAL_REPORTS_DIR, HOME_HEALTH_FILE } from "./laterdog/home-health-log.ts";
import { RESTART_EXIT_CODE, STABLE_RUN_MS, keepRunningPolicy, restartPolicy } from "./restart.ts";
import { hostedModelPolicy } from "./hosted-models.ts";
import { resolveRequestAuth } from "./request-auth.ts";
import { SessionRegistry } from "./sessions.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { portableWorkspaceConfig, restoredWorkspaceConfig } from "./workspace-backup-policy.ts";

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await removeTempDir(directory); });
const directory = () => { const value = mkdtempSync(join(tmpdir(), "laterdog-cloud-home-")); directories.push(value); return value; };

const secret = "S".repeat(43);
const machineId = "3f9c2a4e-8b1d-4c6e-9a7f-2d5e8c1b0a93";
const contract = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  LATERDOG_CLOUD_ROLE: "home", LATERDOG_CLOUD_MACHINE_ID: machineId, LATERDOG_CLOUD_ADMIN_URL: "https://cloud.example.test",
  LATERDOG_PUBLIC_URL: "https://laterdog-u-1a2b3c4d5e6f.fly.dev", LATERDOG_CLOUD_BOOTSTRAP_SECRET: secret, ...extra,
});
const token = `laterdog_cloudai_${"t".repeat(43)}`;
const gatewayUrl = "https://cloud.example.test/api/cloud/gateway/g0123456789abcdef0123456789abcd";
const withGateway = (extra: NodeJS.ProcessEnv = {}) => contract({ LATERDOG_HOSTED_MODEL_URL: gatewayUrl, LATERDOG_HOSTED_MODEL_TOKEN: token,
  LATERDOG_HOSTED_MODELS: JSON.stringify({ anthropic: ["claude-sonnet-5"], openai: ["gpt-5.6-sol"], openrouter: ["anthropic/claude-sonnet-5"] }), ...extra });

it("is off on every ordinary server and desktop", () => {
  expect(cloudHomeConfigured({})).toBe(false);
  expect(cloudHomeConfiguration({})).toBeNull();
  expect(cloudHomeConfiguration({ LATERDOG_PUBLIC_URL: "https://selfhosted.example.test", LATERDOG_HOSTED_MODELS: "{}" })).toBeNull();
});

it("reads the Admin's contract", () => {
  expect(cloudHomeConfiguration(contract())).toEqual({
    machineId, adminOrigin: "https://cloud.example.test", publicOrigin: "https://laterdog-u-1a2b3c4d5e6f.fly.dev", bootstrapSecret: secret, warnings: [],
  });
  expect(cloudHomeConfiguration(contract({ LATERDOG_CLOUD_ADMIN_URL: "https://cloud.example.test/" }))!.adminOrigin).toBe("https://cloud.example.test");
});

it("ignores a platform gateway's settings with one warning, whatever they hold, and never serves them", () => {
  const all = cloudHomeConfiguration(withGateway())!;
  expect(Object.keys(all).sort()).toEqual(["adminOrigin", "bootstrapSecret", "machineId", "publicOrigin", "warnings"]);
  expect(all.warnings).toEqual(["ignoring LATERDOG_HOSTED_MODEL_URL, LATERDOG_HOSTED_MODEL_TOKEN, LATERDOG_HOSTED_MODELS: Cloud Pro includes no AI; people sign in with their own Claude or ChatGPT account, or an API key"]);
  for (const stray of [{ LATERDOG_HOSTED_MODEL_TOKEN: token }, { LATERDOG_HOSTED_MODEL_TOKEN: "sk-ant-api03-platform-key" }, { LATERDOG_HOSTED_MODELS: "{not json" },
    { LATERDOG_HOSTED_MODEL_URL: "https://gateway.attacker.test/v1" }, { LATERDOG_HOSTED_MODELS: "" }]) {
    const config = cloudHomeConfiguration(contract(stray))!;
    expect(config.warnings).toEqual([expect.stringMatching(new RegExp(`^ignoring ${Object.keys(stray)[0]}: Cloud Pro includes no AI`))]);
    const value = Object.values(stray)[0];
    if (value) expect(JSON.stringify(config)).not.toContain(value);
  }
  expect(hostedModelPolicy(directory(), withGateway())).toBeNull();
  expect(hostedModelPolicy(directory(), contract({ LATERDOG_HOSTED_MODEL_TOKEN: `laterdog_workspace_${"t".repeat(43)}`, LATERDOG_HOSTED_MODELS: "{}" }))).toBeNull();
  expect(Object.keys(withoutIgnoredCloudKeys(withGateway())).filter((key) => (CLOUD_IGNORED_KEYS as readonly string[]).includes(key))).toEqual([]);
  expect(withoutIgnoredCloudKeys(withGateway())).toEqual(contract());
});

it.each<[string, NodeJS.ProcessEnv]>([
  ["only one key", { LATERDOG_CLOUD_MACHINE_ID: machineId }],
  ["no role", { ...contract(), LATERDOG_CLOUD_ROLE: undefined }],
  ["the desktop role", contract({ LATERDOG_CLOUD_ROLE: "desktop" })],
  ["no public URL", { ...contract(), LATERDOG_PUBLIC_URL: undefined }],
  ["an http Admin", contract({ LATERDOG_CLOUD_ADMIN_URL: "http://cloud.example.test" })],
  ["an Admin URL with a path", contract({ LATERDOG_CLOUD_ADMIN_URL: "https://cloud.example.test/api" })],
  ["an Admin URL with credentials", contract({ LATERDOG_CLOUD_ADMIN_URL: "https://user:pass@cloud.example.test" })],
  ["an http public URL", contract({ LATERDOG_PUBLIC_URL: "http://laterdog-u-1a2b3c4d5e6f.fly.dev" })],
  ["a machine id with a slash", contract({ LATERDOG_CLOUD_MACHINE_ID: "home/../x" })],
  ["a short secret", contract({ LATERDOG_CLOUD_BOOTSTRAP_SECRET: "S".repeat(42) })],
  ["a secret with padding", contract({ LATERDOG_CLOUD_BOOTSTRAP_SECRET: `${"S".repeat(42)}=` })],
  ["the desktop app", contract({ LATERDOG_DESKTOP_PARENT: "1" })],
  ["a hosted team workspace too", contract({ LATERDOG_ADMIN_URL: "https://cloud.example.test" })],
  ["a hosted team workspace with a gateway", withGateway({ LATERDOG_ADMIN_URL: "https://cloud.example.test", LATERDOG_ADMIN_WORKSPACE: "acme", LATERDOG_ADMIN_MEMBERSHIP: "portal" })],
])("refuses to start with %s", (_why, env) => {
  expect(() => cloudHomeConfiguration(env)).toThrow(/Cloud home configuration is invalid/);
});

it("never echoes a secret or token in its refusal", () => {
  for (const env of [contract({ LATERDOG_CLOUD_BOOTSTRAP_SECRET: `${secret}!` }), withGateway({ LATERDOG_CLOUD_BOOTSTRAP_SECRET: `${secret}!` })]) {
    try { cloudHomeConfiguration(env); expect.unreachable(); }
    catch (error) { expect(String(error)).not.toContain(secret); expect(String(error)).not.toContain(token); }
  }
});

it("offers the built-in browser and cloud computers, never this computer or a Local VM", () => {
  expect((["cloud", "vm", "local", "browser"] as const).filter(cloudHomeOffersPlace)).toEqual(["cloud", "browser"]);
  expect(cloudHomePlaceRefusal("cloud")).toBeUndefined();
  expect(cloudHomePlaceRefusal("browser")).toBeUndefined();
});

it("refuses the places it never offers with what is true there, not a setup step", () => {
  const local = cloudHomePlaceRefusal("local")!, vm = cloudHomePlaceRefusal("vm")!;
  expect(local).toBe("This computer isn't a place on My Cloud. Set Works on to Auto or Cloud computer.");
  expect(vm).toBe("Dogs on My Cloud can't use a Local VM. Set Works on to Auto or Cloud computer.");
  for (const text of [local, vm]) {
    expect(text).not.toMatch(/configure|Computer panel|install|set (?:it|one) up/i);
    expect(text.length).toBeLessThanOrEqual(160);
  }
});

function fixture() {
  const root = directory();
  let now = 1_800_000_000_000;
  const sessions = new SessionRegistry({ file: join(root, "sessions.json"), now: () => now });
  const pairing = createCloudPairing({ secret, sessions, now: () => now });
  let counter = 0;
  const sign = (body = JSON.stringify({ label: "later.dog app (Cloud)", ttlSeconds: 300 }), options: { key?: string; at?: number; nonce?: string } = {}) => {
    const timestamp = String(Math.floor((options.at ?? now) / 1000)), nonce = options.nonce ?? `nonce-${String(++counter).padStart(12, "0")}`;
    return { timestamp, nonce, signature: `v1=${cloudPairingSignature(options.key ?? secret, timestamp, nonce, body)}`, body: Buffer.from(body) };
  };
  const mint = (request = sign(), source = "203.0.113.9") => pairing.handle({ ...request, source });
  const exchange = (code: string, source = "198.51.100.4", browser = false) => sessions.exchange({ code, label: "", source, browser });
  return { sessions, sign, mint, exchange, advance: (ms: number) => { now += ms; }, now: () => now };
}

it("opens one ordinary pairing window for a correctly signed request", () => {
  const f = fixture();
  const granted = f.mint();
  expect(granted.status).toBe(200);
  expect(Object.keys(granted.body).sort()).toEqual(["code", "credential", "expiresAt"]);
  expect(granted.body.code).toMatch(/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
  expect(granted.body.credential).toMatch(/^laterdog_pair_[A-Za-z0-9_-]{43}$/);
  expect(granted.body.expiresAt).toBe(f.now() + 300_000);
  const paired = f.exchange(granted.body.code as string);
  expect(paired).toMatchObject({ ok: true, session: { label: "later.dog app (Cloud)", scopes: ["admin", "client"] } });
});

it("matches the Admin's signature byte for byte", () => {
  expect(cloudPairingSignature("k", "1800000000", "nonce-fixture-0001", "{}")).toBe("OlkaKFywjZ3VtoYxwTWpy025Itpl14gCeUrp8JYpX2o");
  expect(cloudPairingSignature("k", "1800000000", "nonce-fixture-0001", Buffer.from("{}"))).toBe("OlkaKFywjZ3VtoYxwTWpy025Itpl14gCeUrp8JYpX2o");
});

it("refuses a wrong key, a tampered request or a malformed signature, and counts each", () => {
  const f = fixture();
  const good = f.sign();
  const variants = [
    f.sign(undefined, { key: "W".repeat(43) }),
    { ...good, body: Buffer.from(JSON.stringify({ label: "later.dog app (Cloud)", ttlSeconds: 600 })) },
    { ...good, nonce: "nonce-tampered-000" },
    { ...good, timestamp: String(Number(good.timestamp) + 1) },
    { ...good, signature: good.signature.slice(3) },
    { ...good, signature: `v2=${good.signature.slice(3)}` },
    { ...good, signature: undefined },
    { ...good, signature: `v1=${"A".repeat(43)}` },
  ];
  for (const request of variants) expect(f.mint(request as typeof good)).toEqual({ status: 401, body: { error: "invalid_signature" } });
  expect(f.sessions.openPairings()).toHaveLength(0);
  expect(f.sessions.failureSources()).toEqual(["203.0.113.9"]);
  expect(f.mint(good).status).toBe(200);
});

it("locks out a source that keeps sending bad signatures", () => {
  const f = fixture();
  for (let i = 0; i < 10; i++) f.mint(f.sign(undefined, { key: "W".repeat(43) }));
  expect(f.mint().status).toBe(429);
  expect(f.mint(f.sign(), "192.0.2.77").status).toBe(200);
});

it("accepts only a fresh timestamp", () => {
  const f = fixture();
  const skew = CLOUD_PAIRING_SKEW_S * 1000;
  expect(f.mint(f.sign(undefined, { at: f.now() - skew })).status).toBe(200);
  expect(f.mint(f.sign(undefined, { at: f.now() + skew })).status).toBe(200);
  expect(f.mint(f.sign(undefined, { at: f.now() - skew - 1000 }))).toEqual({ status: 401, body: { error: "stale_request" } });
  expect(f.mint(f.sign(undefined, { at: f.now() + skew + 1000 }))).toEqual({ status: 401, body: { error: "stale_request" } });
});

it("refuses a replayed request for as long as its timestamp could be accepted", () => {
  const f = fixture();
  const request = f.sign();
  expect(f.mint(request).status).toBe(200);
  expect(f.mint(request)).toEqual({ status: 401, body: { error: "replayed_request" } });
  expect(f.sessions.openPairings()).toHaveLength(1);
  f.advance(CLOUD_PAIRING_NONCE_MS - 1);
  expect(f.mint(f.sign(undefined, { nonce: request.nonce }))).toEqual({ status: 401, body: { error: "replayed_request" } });
  expect(f.sessions.openPairings()).toHaveLength(0);
});

it("keeps every window single use and short lived, capping what the Admin asks for", () => {
  const f = fixture();
  const granted = f.mint();
  expect(f.exchange(granted.body.code as string).ok).toBe(true);
  expect(f.exchange(granted.body.code as string).ok).toBe(false);
  expect(f.exchange(granted.body.credential as string).ok).toBe(false);
  const long = f.mint(f.sign(JSON.stringify({ ttlSeconds: 86_400 })));
  expect(long.body.expiresAt).toBe(f.now() + CLOUD_PAIRING_MAX_TTL_S * 1000);
  f.advance(CLOUD_PAIRING_MAX_TTL_S * 1000);
  expect(f.exchange(long.body.code as string).ok).toBe(false);
  const plain = f.mint(f.sign("{}"));
  expect(plain.body.expiresAt).toBe(f.now() + 300_000);
  expect(f.exchange(plain.body.code as string)).toMatchObject({ ok: true, session: { label: "later.dog Cloud" } });
});

it("opens a browser sign-in only a browser redeems, by credential alone, for at most two minutes", () => {
  const f = fixture();
  const granted = f.mint(f.sign(JSON.stringify({ label: "Web browser (Cloud page)", ttlSeconds: 120, purpose: "browser", owner: "ada@example.test" })));
  expect(f.mint(f.sign(JSON.stringify({ purpose: "browser", owner: "ada.o'neil+cloud@example-mail.test" }))).status).toBe(200);
  expect(granted.status).toBe(200);
  expect(Object.keys(granted.body).sort()).toEqual(["credential", "expiresAt", "purpose"]);
  expect(granted.body).toMatchObject({ credential: expect.stringMatching(/^laterdog_pair_[A-Za-z0-9_-]{43}$/), expiresAt: f.now() + 120_000, purpose: "browser" });
  const credential = granted.body.credential as string;
  expect(f.sessions.previewBrowserSignIn(credential)).toEqual({ owner: "ada@example.test", expiresAt: f.now() + 120_000 });
  expect(f.exchange(credential).ok).toBe(false);
  expect(f.exchange(credential, "198.51.100.4", true)).toMatchObject({ ok: true, session: { scopes: ["admin", "client"], owner: "ada@example.test" } });
  expect(f.sessions.previewBrowserSignIn(credential)).toBeNull();
  expect(f.exchange(credential, "198.51.100.5", true).ok).toBe(false);
  const long = f.mint(f.sign(JSON.stringify({ ttlSeconds: 600, purpose: "browser", owner: "ada@example.test" })));
  expect(long.body.expiresAt).toBe(f.now() + CLOUD_BROWSER_SIGN_IN_MAX_TTL_S * 1000);
  expect(f.mint(f.sign(JSON.stringify({ purpose: "browser", owner: "ada@example.test" }))).body.expiresAt).toBe(f.now() + CLOUD_BROWSER_SIGN_IN_MAX_TTL_S * 1000);
  f.advance(CLOUD_BROWSER_SIGN_IN_MAX_TTL_S * 1000);
  expect(f.exchange(long.body.credential as string, "198.51.100.4", true).ok).toBe(false);
  const ordinary = f.mint();
  expect(f.exchange(ordinary.body.credential as string, "198.51.100.4", true).ok).toBe(false);
  expect(f.exchange(ordinary.body.code as string).ok).toBe(true);
});

it("refuses a body that is not the expected JSON", () => {
  const f = fixture();
  for (const body of ["[]", "not json", JSON.stringify({ label: "tab\there" }), JSON.stringify({ label: "x".repeat(81) }),
    JSON.stringify({ ttlSeconds: 0 }), JSON.stringify({ ttlSeconds: 1.5 }), JSON.stringify({ ttlSeconds: "300" }),
    JSON.stringify({ purpose: "app" }), JSON.stringify({ purpose: true }),
    ...[undefined, "", "ada", "ada@", 7, "ada@example.test\u202Eevil", "ada@exa mple.test", "a\nb@example.test", `${"a".repeat(250)}@example.test`,
      "adé@example.test", "ada@exämple.test", "<ada@example.test", "ada@example.test>", "ada@team@example.test", "ada\t@example.test", "ada@example.test\u00a0"]
      .map((owner) => JSON.stringify({ purpose: "browser", owner })),
    JSON.stringify({ owner: "not an address" })]) {
    expect(f.mint(f.sign(body)).status).toBe(400);
  }
  expect(f.sessions.openPairings()).toHaveLength(0);
});

it("treats a request the edge forwards as remote, whatever Host it claims", () => {
  const sessions = new SessionRegistry({ file: join(directory(), "sessions.json") });
  const request = (headers: Record<string, string>) => ({ method: "GET", headers, socket: { remoteAddress: "127.0.0.1", remoteFamily: "IPv4" } }) as unknown as IncomingMessage;
  const url = new URL("http://localhost/api/bots");
  for (const headers of [
    { host: "home-7f3k2.fly.dev", "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" },
    { host: "localhost:8799", "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" },
  ]) {
    const result = resolveRequestAuth(request(headers), { sessions, cookieName: "laterdog_session_x", streamPath: "/api/events", url });
    expect(result.auth).toBeNull();
    expect(result.status).toBe(403);
  }
});

it("binds a fresh volume to its machine and refuses anyone else's data", () => {
  const home = directory();
  mkdirSync(join(home, "lost+found"));
  writeFileSync(join(home, ".bashrc"), "");
  expect(prepareCloudHomeVolume(home, "home-7f3k2")).toBe("new");
  expect(JSON.parse(readFileSync(join(home, CLOUD_HOME_MARKER), "utf8"))).toEqual({ version: 1, machine: "home-7f3k2" });
  expect(prepareCloudHomeVolume(home, "home-7f3k2")).toBe("existing");
  expect(() => prepareCloudHomeVolume(home, "home-other")).toThrow(/another Cloud machine/);
  const unmarked = directory();
  writeFileSync(join(unmarked, "notes.txt"), "someone's data");
  expect(() => prepareCloudHomeVolume(unmarked, "home-7f3k2")).toThrow(/Refusing to adopt/);
  expect(readFileSync(join(unmarked, "notes.txt"), "utf8")).toBe("someone's data");
});

it("adopts a fresh volume that holds only the included services the home seeded before its first start", () => {
  const home = directory();
  writeFileSync(join(home, ".bashrc"), "");
  mkdirSync(join(home, ".laterdog"));
  writeFileSync(join(home, ".laterdog", "computers-trial-key"), "ldt_key\n");
  writeFileSync(join(home, ".laterdog", "computers-trial.json"), "{}\n");
  expect(prepareCloudHomeVolume(home, "home-7f3k2")).toBe("new");
  const used = directory();
  mkdirSync(join(used, ".laterdog"));
  writeFileSync(join(used, ".laterdog", "computers-trial-key"), "ldt_key\n");
  writeFileSync(join(used, ".laterdog", "messages.db"), "someone's chats");
  expect(() => prepareCloudHomeVolume(used, "home-7f3k2")).toThrow(/Refusing to adopt/);
  expect(readFileSync(join(used, ".laterdog", "messages.db"), "utf8")).toBe("someone's chats");
});

it("gives the edge only its routing name and the server the contract, never a gateway's settings or a secret", () => {
  const relay = { LATERDOG_CLOUD_ARCHIVE_TOKEN: "archive-fixture-private", LATERDOG_CLOUD_BOAT_TOKEN: `box_laterdog_${"b".repeat(43)}`, LATERDOG_CLOUD_VOICE_TOKEN: `laterdog_voice_${"v".repeat(43)}`, LATERDOG_CLOUD_DECIDER_TOKEN: `laterdog_decide_${"d".repeat(43)}` };
  const config = cloudHomeConfiguration(withGateway())!;
  const folders = { LATERDOG_WORK_FOLDER_LAYOUT: "/run/laterdog-work-folders/placement.json", LATERDOG_WORK_FOLDER_CHECKPOINT_SOCKET: "/run/laterdog-work-folders/checkpoint.sock" };
  const { server, edge, secrets } = cloudHomeChildEnvironments(config, { ...withGateway(), ...relay, ...folders, LATERDOG_ARCHIVE_CODEX_SESSIONS: "1", LATERDOG_MESSAGES_LATER: "1", LATERDOG_MESSAGES_REBUILD: "1", PATH: "/usr/bin" }, "/data");
  expect(server).toMatchObject(folders);
  expect(server).toMatchObject({ LATERDOG_MESSAGES_LATER: "1", LATERDOG_MESSAGES_REBUILD: "1" });
  for (const name of Object.keys(folders)) expect(edge).not.toHaveProperty(name);
  expect(server.LATERDOG_ARCHIVE_CODEX_SESSIONS).toBe("1");
  expect(edge).not.toHaveProperty("LATERDOG_ARCHIVE_CODEX_SESSIONS");
  expect(server).toMatchObject({ HOME: "/data", LATERDOG_HOME: "/data/.laterdog", LATERDOG_SERVER_PORT: "8799", LATERDOG_WEBHOOK_PORT: "8800",
    LATERDOG_PUBLIC_URL: "https://laterdog-u-1a2b3c4d5e6f.fly.dev", LATERDOG_WEBHOOK_PUBLIC_URL: "https://laterdog-u-1a2b3c4d5e6f.fly.dev", LATERDOG_CLOUD_SECRETS_FD: "3", GIT_TERMINAL_PROMPT: "0" });
  for (const key of CLOUD_IGNORED_KEYS) expect(server).not.toHaveProperty(key);
  expect(JSON.stringify(server)).not.toContain(token);
  expect(secrets).toEqual({ LATERDOG_CLOUD_BOOTSTRAP_SECRET: secret, ...relay });
  for (const value of Object.values(secrets)) {
    expect(JSON.stringify(server)).not.toContain(value);
    expect(JSON.stringify(edge)).not.toContain(value);
  }
  expect(edge.LATERDOG_CLOUD_PUBLIC_HOST).toBe(cloudHomeHost(config));
  expect(JSON.stringify(edge)).not.toContain(token);
  expect(JSON.stringify(edge)).not.toContain(secret);
  expect(passwdIds("root:x:0:0::/root:/bin/sh\ndog:x:1001:1002::/data:/bin/bash\n", "dog")).toEqual({ uid: 1001, gid: 1002 });
  expect(passwdIds("root:x:0:0::/root:/bin/sh\n", "dog")).toBeNull();
});

it("gives the server only an allow-listed environment: a secret added later, a test's key or anything unknown never reaches it", () => {
  const config = cloudHomeConfiguration(contract())!;
  const env = { ...contract(), PATH: "/usr/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8", NODE_ENV: "production", LATERDOG_STATIC_DIR: "/app/dist",
    LATERDOG_CLOUD_BOAT_URL: "https://cloud.example.test/boat", LATERDOG_TTS_DEFAULT_VOICE: "alloy",
    LATERDOG_CLOUD_FUTURE_SECRET: "later", LATERDOG_TEST_CLOUD_LEFT_BEHIND_KEY: "k".repeat(43), FLY_API_TOKEN: "fly", SOME_TOKEN: "t", HOME: "/root" };
  const { server, dropped } = cloudHomeChildEnvironments(config, env, "/data");
  expect(server).toMatchObject({ PATH: "/usr/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8", NODE_ENV: "production", LATERDOG_STATIC_DIR: "/app/dist",
    LATERDOG_CLOUD_ROLE: "home", LATERDOG_CLOUD_MACHINE_ID: machineId, LATERDOG_CLOUD_ADMIN_URL: "https://cloud.example.test",
    LATERDOG_CLOUD_BOAT_URL: "https://cloud.example.test/boat", LATERDOG_TTS_DEFAULT_VOICE: "alloy", HOME: "/data" });
  for (const name of ["LATERDOG_CLOUD_FUTURE_SECRET", "LATERDOG_TEST_CLOUD_LEFT_BEHIND_KEY", "FLY_API_TOKEN", "SOME_TOKEN"]) {
    expect(server).not.toHaveProperty(name);
    expect(dropped).toContain(name);
  }
  expect(dropped).not.toContain("LATERDOG_CLOUD_BOOTSTRAP_SECRET");
});

it("the root supervisor runs and trusts only root's code, never the volume's or anything dog could rewrite", () => {
  const files = ["/usr/local/bin/node", "/app/dist-server/cloud-home-start.js", "/app/dist-server/index.js", "/usr/local/bin/caddy", "/app/cloud/Caddyfile"];
  const image = (overrides: Record<string, { uid: number; mode: number }> = {}) => (path: string) =>
    overrides[path] ?? { uid: 0, mode: path.includes(".") || path.endsWith("node") || path.endsWith("caddy") ? 0o100755 : 0o40755 };
  expect(codeTrustProblem(files, "/data", image())).toBeNull();
  expect(codeTrustProblem(files, "/data", image({ "/app/dist-server/index.js": { uid: 1001, mode: 0o100644 } }))).toBe("/app/dist-server/index.js is not root's");
  expect(codeTrustProblem(files, "/data", image({ "/app/dist-server/cloud-home-start.js": { uid: 0, mode: 0o100666 } }))).toBe("/app/dist-server/cloud-home-start.js is writable by others than root");
  expect(codeTrustProblem(files, "/data", image({ "/app/dist-server": { uid: 1001, mode: 0o40755 } }))).toBe("/app/dist-server is not root's");
  expect(codeTrustProblem(files, "/data", image({ "/app": { uid: 0, mode: 0o40777 } }))).toBe("/app is writable by others than root");
  expect(codeTrustProblem(["/tmp/caddy"], "/data", image({ "/tmp": { uid: 0, mode: 0o41777 } }))).toBeNull();
  expect(codeTrustProblem([...files, "/data/.local/bin/caddy"], "/data", image())).toBe("/data/.local/bin/caddy is on the volume");
  expect(codeTrustProblem(files, "/data", () => { throw new Error("ENOENT"); })).toBe("/usr/local/bin/node cannot be checked");
});

it("builds a Cloud home image that refuses any code the root supervisor runs that is not root's", () => {
  const dockerfile = readFileSync(join(import.meta.dirname, "../Dockerfile"), "utf8");
  const image = dockerfile.slice(dockerfile.indexOf("FROM runtime AS cloud-home"), dockerfile.indexOf("FROM runtime AS server"));
  const check = image.indexOf('untrusted="$(find /app /usr/local/bin/caddy \\( ! -user root -o ! -type l -perm /022 \\) -print)"');
  expect(image.slice(check)).toMatch(/^untrusted=.*\n && if \[ -n "\$untrusted" \]; then .*exit 1; fi \\\n/);
  expect(check).toBeGreaterThan(image.lastIndexOf("COPY "));
  expect(check).toBeLessThan(image.indexOf("CMD ["));
});

it("a restart policy starts the server again only when it asks to after a restore, and only a few times in a row", () => {
  for (const code of [0, 1, null]) expect(restartPolicy().again(code)).toBe(false);
  expect(restartPolicy().again(RESTART_EXIT_CODE, true)).toBe(false);
  const policy = restartPolicy(() => 0);
  expect([1, 2, 3, 4, 5, 6].map(() => policy.again(RESTART_EXIT_CODE, false))).toEqual([true, true, true, true, true, false]);
});

it("the Cloud launcher starts a server or edge that stopped after running steadily again in place, and lets one that fails at once stop the home", () => {
  const launcher = readFileSync(join(import.meta.dirname, "cloud-home-start.ts"), "utf8");
  expect(launcher).toContain("const policy = keepRunningPolicy();");
  expect(launcher).toContain("if (!policy.again(code, stopping)) return false;");
  expect(launcher).toContain("const edgePolicy = keepRunningPolicy();");
  expect(launcher).toContain("if (!edgePolicy.again(code, stopping)) return false;");
  let now = 0;
  const policy = keepRunningPolicy(() => now);
  for (const code of [0, 1, null]) expect(policy.again(code)).toBe(false);
  now = STABLE_RUN_MS;
  expect(policy.again(0)).toBe(true);
  now += 1_000;
  expect(policy.again(null)).toBe(false);
  now += STABLE_RUN_MS;
  expect(policy.again(1)).toBe(true);
  now += STABLE_RUN_MS;
  expect(policy.again(0, true)).toBe(false);
  expect(policy.again(RESTART_EXIT_CODE, true)).toBe(false);
  const asked = keepRunningPolicy(() => 0);
  expect([1, 2, 3, 4, 5, 6].map(() => asked.again(RESTART_EXIT_CODE))).toEqual([true, true, true, true, true, false]);
});

it("the Cloud launcher says how each part of the home ended and what the kernel did for memory, and starts the server with crash reports that leave out its environment", () => {
  expect(childExitLine("the server", null, "SIGABRT", 9012.4, false, 0))
    .toBe("cloud home: the server was ended by SIGABRT after 9012 s; the kernel has ended 0 processes for lack of memory since the machine started; the home stops");
  expect(childExitLine("the server", 75, null, 3, true, null)).toBe("cloud home: the server exited with code 75 after 3 s; starting it again");
  expect(childExitLine("the edge", null, "SIGKILL", 0.4, false, 2))
    .toBe("cloud home: the edge was ended by SIGKILL after 0 s; the kernel has ended 2 processes for lack of memory since the machine started; the home stops");
  expect(childExitLine("the server", null, null, 1, false, null)).toBe("cloud home: the server exited with code none after 1 s; the home stops");
  expect(cloudHomeServerArguments("/app/dist-server", "/data/.laterdog/fatal-error-reports")).toEqual([
    "--disable-sigusr1", "--no-global-search-paths", "--report-on-fatalerror", "--report-exclude-env", "--report-exclude-network", "--report-directory=/data/.laterdog/fatal-error-reports",
    join("/app/dist-server", "index.js"),
  ]);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("the Cloud launcher writes why the server stopped into the home's own health log before the home stops", () => {
  const home = directory();
  const tools = directory();
  const edge = join(tools, "edge");
  writeFileSync(edge, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
  writeFileSync(join(tools, "Caddyfile"), ":8080\n");
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "cloud-home-start.ts")], {
    encoding: "utf8", timeout: 15_000,
    env: { ...contract(), PATH: process.env.PATH, HOME: home, LATERDOG_CLOUD_EDGE_BIN: edge, LATERDOG_CLOUD_EDGE_CONFIG: join(tools, "Caddyfile") },
  });
  expect(result.status).toBe(1);
  const log = readFileSync(join(home, ".laterdog", HOME_HEALTH_FILE), "utf8");
  expect(log).toMatch(/^\S+Z cloud home: the server exited with code 1 after \d+ s(; the kernel has ended \d+ process(es)? for lack of memory since the machine started)?; the home stops$/m);
  expect(log).toMatch(/^\S+Z cloud home: the edge was ended by SIGTERM after \d+ s.*; the home stops$/m);
  expect(log).not.toContain(secret);
  expect(statSync(join(home, ".laterdog", HOME_FATAL_REPORTS_DIR)).mode & 0o777).toBe(0o700);
  expect(statSync(join(home, ".laterdog", HOME_HEALTH_FILE)).mode & 0o777).toBe(0o600);
});

it("records the first finished bot turn once, on a Cloud home only, and a moved workspace never brings its own", () => {
  const now = new Date("2026-09-30T08:00:00.000Z");
  const turn = { cloudHome: true, recorded: undefined, ok: true, known: true, now };
  expect(firstCloudTurnPatch(turn)).toEqual({ onboarding: { firstTurnAt: "2026-09-30T08:00:00.000Z" } });
  expect(firstCloudTurnPatch({ ...turn, cloudHome: false })).toBeNull();
  expect(firstCloudTurnPatch({ ...turn, recorded: "2026-09-29T08:00:00.000Z" })).toBeNull();
  expect(firstCloudTurnPatch({ ...turn, ok: false })).toBeNull();
  expect(firstCloudTurnPatch({ ...turn, known: false })).toBeNull();
  const mac = { language: "en", onboarding: { completedAt: "2026-09-01T00:00:00.000Z", version: 1, firstTurnAt: "2026-08-01T00:00:00.000Z" } };
  expect(restoredWorkspaceConfig(portableWorkspaceConfig(mac), { onboarding: { hintsSeen: ["cloud-setup-hidden"] } }).onboarding)
    .toEqual({ hintsSeen: ["cloud-setup-hidden"] });
  expect(restoredWorkspaceConfig(portableWorkspaceConfig(mac), {}).onboarding).toBeUndefined();
});

it.skipIf(process.platform === "win32")("hands the server its secrets over a pipe it reads once: never its environment, never a grandchild's", async () => {
  const dir = mkdtempSync(join(tmpdir(), "laterdog-cloud-secrets-"));
  try {
    const script = join(dir, "server.mjs");
    const out = join(dir, "out.json");
    writeFileSync(script, `
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
const { takeCloudSecrets } = await import(${JSON.stringify(join(import.meta.dirname, "cloud-home.ts"))});
const secrets = takeCloudSecrets();
const parentEnviron = (pid) => process.platform === "linux"
  ? readFileSync("/proc/" + pid + "/environ", "utf8")
  : execFileSync("ps", ["eww", "-p", String(pid), "-o", "command="]).toString();
const child = spawnSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"], { encoding: "utf8" });
writeFileSync(${JSON.stringify(out)}, JSON.stringify({ secrets, env: process.env, own: parentEnviron(process.pid), child: child.stdout }));
`);
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), LATERDOG_CLOUD_SECRETS_FD: "3", VISIBLE_PROBE: "visible" };
    const child = spawnWithSecrets(process.execPath, [script], env, { LATERDOG_CLOUD_BOOTSTRAP_SECRET: secret, LATERDOG_CLOUD_BOAT_TOKEN: "box_laterdog_probe-token" });
    await new Promise((resolve) => child.once("exit", resolve));
    const seen = JSON.parse(readFileSync(out, "utf8"));
    expect(seen.secrets).toEqual({ LATERDOG_CLOUD_BOOTSTRAP_SECRET: secret, LATERDOG_CLOUD_BOAT_TOKEN: "box_laterdog_probe-token" });
    if (process.platform !== "win32") expect(seen.own).toContain("VISIBLE_PROBE=visible");
    for (const where of [seen.own, JSON.stringify(seen.env), seen.child]) {
      expect(where).not.toContain(secret);
      expect(where).not.toContain("box_laterdog_probe-token");
    }
    expect(seen.child).not.toContain("LATERDOG_CLOUD_SECRETS_FD");
  } finally {
    await removeTempDir(dir);
  }
});

it("hands the server the connected-apps broker: its address in the environment, its token only through the secrets pipe", () => {
  const config = cloudHomeConfiguration(contract())!;
  const brokerToken = "c".repeat(64);
  const { server, edge, secrets, dropped } = cloudHomeChildEnvironments(config, {
    ...contract(), PATH: "/usr/bin", LATERDOG_COMPOSIO_BROKER_URL: "https://laterdog-composio.example.test", LATERDOG_COMPOSIO_BROKER_TOKEN: brokerToken,
  }, "/data");
  expect(server.LATERDOG_COMPOSIO_BROKER_URL).toBe("https://laterdog-composio.example.test");
  expect(dropped).not.toContain("LATERDOG_COMPOSIO_BROKER_URL");
  expect(secrets.LATERDOG_COMPOSIO_BROKER_TOKEN).toBe(brokerToken);
  expect(JSON.stringify(server)).not.toContain(brokerToken);
  expect(JSON.stringify(edge)).not.toContain(brokerToken);
});

it("serves the window its release carries beside the server, and the image's window when the release came without one", () => {
  const config = cloudHomeConfiguration(contract())!;
  const env = { ...contract(), PATH: "/usr/bin", LATERDOG_STATIC_DIR: "/app/dist" };
  const withWindow = mkdtempSync(join(tmpdir(), "laterdog-release-window-"));
  const without = mkdtempSync(join(tmpdir(), "laterdog-release-plain-"));
  try {
    mkdirSync(join(withWindow, "window"));
    writeFileSync(join(withWindow, "window", "index.html"), "<!doctype html>");
    expect(cloudHomeChildEnvironments(config, env, "/data", withWindow).server.LATERDOG_STATIC_DIR).toBe(join(withWindow, "window"));
    expect(cloudHomeChildEnvironments(config, env, "/data", without).server.LATERDOG_STATIC_DIR).toBe("/app/dist");
    expect(cloudHomeChildEnvironments(config, env, "/data").server.LATERDOG_STATIC_DIR).toBe("/app/dist");
  } finally {
    rmSync(withWindow, { recursive: true, force: true });
    rmSync(without, { recursive: true, force: true });
  }
});

it("hands the server how long its person counts as here, so a test home can be told its person left sooner", () => {
  const config = cloudHomeConfiguration(contract())!;
  const { server, dropped } = cloudHomeChildEnvironments(config, { ...contract(), PATH: "/usr/bin", LATERDOG_PERSON_AWAY_MS: "60000" }, "/data");
  expect(server.LATERDOG_PERSON_AWAY_MS).toBe("60000");
  expect(dropped).not.toContain("LATERDOG_PERSON_AWAY_MS");
  expect(cloudHomeChildEnvironments(config, { ...contract(), PATH: "/usr/bin" }, "/data").server).not.toHaveProperty("LATERDOG_PERSON_AWAY_MS");
});
