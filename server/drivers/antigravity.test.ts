import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, ensureDirs } from "../config.ts";
import { TurnNotStartedError, type ProviderInstance } from "../contracts.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import * as procs from "../procs.ts";
import * as envPath from "../env-path.ts";
import * as managedRuntime from "./antigravity-runtime.ts";
import {
  ANTIGRAVITY_APP_DATA_DIR,
  ANTIGRAVITY_AUTH_PREFIX,
  ANTIGRAVITY_TOKEN_FILE,
  AntigravityAcpClient,
  AntigravityAuthController,
  antigravityAcpArgs,
  antigravityProfileAuthenticated,
  antigravityProfileDirectory,
  antigravityTokenPath,
  authorizationUrlFromLine,
  catalogFromAntigravityConfigOptions,
  isValidAntigravityInitializeResult,
  legacyAntigravityTokenPath,
  parseAntigravityAuthorizationUrl,
  prepareAntigravityProfile,
  probeAntigravityModels,
  validateAntigravityCallbackInput,
  validateAntigravityCallbackUrl,
  validateAntigravityRuntime,
} from "./antigravity-acp.ts";
import {
  ANTIGRAVITY_RELEASE_VERSION,
  resolveAntigravityReleaseAsset,
  type AntigravityReleaseAsset,
} from "./antigravity-release.ts";
import { antigravityRoomRefusal, installAntigravityRuntime, resolveAntigravityRuntime } from "./antigravity-runtime.ts";
import { IMAGE_BYTES, spaceFrom } from "../laterdog/disk-budget.ts";
import * as antigravityTemp from "./antigravity-temp.ts";
import { VERIFICATION_TEMP_KEY, antigravityTempDir, sweepAntigravityTemp } from "./antigravity-temp.ts";
import {
  AntigravityDriver,
  STATIC_ANTIGRAVITY_MODELS,
  antigravityPermissionMode,
  resolveAntigravityModeValue,
} from "./antigravity.ts";
import { readJsonLines } from "../testing/json-lines.ts";

const FAKE_ACP = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-acp-cli.ts");
const scratch: string[] = [];
const VALID_TOKEN_JSON = JSON.stringify({
  token: {
    access_token: "fixture-access",
    token_type: "Bearer",
    refresh_token: "fixture-refresh",
    expiry: "2027-01-01T00:00:00Z",
    expires_in: 3599,
  },
  auth_method: "consumer",
  id_token_email: "owner@example.test",
});

function writeValidToken(instanceId: string, baseDir = DATA_DIR): string {
  const tokenPath = antigravityTokenPath(antigravityProfileDirectory(instanceId, baseDir));
  mkdirSync(dirname(tokenPath), { recursive: true });
  writeFileSync(tokenPath, VALID_TOKEN_JSON, { mode: 0o600 });
  return tokenPath;
}

function fakeRuntime(startupDelayMs = 0): { directory: string; executable: string } {
  const directory = mkdtempSync(join(tmpdir(), "laterdog-antigravity-acp-"));
  scratch.push(directory);
  const executable = join(directory, "fake-antigravity.ts");
  copyFileSync(FAKE_ACP, executable);
  if (startupDelayMs) {
    writeFileSync(executable, `#!/usr/bin/env node\nsetTimeout(() => import(${JSON.stringify(pathToFileURL(FAKE_ACP).href)}), ${startupDelayMs});\n`);
  }
  if (process.platform !== "win32") {
    chmodSync(executable, 0o755);
  }
  return { directory, executable };
}

function buildTarGz(name: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, "utf8");
  header.write("0000755\0", 100, "ascii");
  header.write("0000000\0", 108, "ascii");
  header.write("0000000\0", 116, "ascii");
  header.write(`${payload.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  header.write("00000000000\0", 136, "ascii");
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  let checksum = 0;
  for (let index = 0; index < 512; index += 1) checksum += header[index]!;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  const padBytes = (512 - (payload.length % 512)) % 512;
  const tar = Buffer.concat([header, payload, Buffer.alloc(padBytes, 0), Buffer.alloc(1024, 0)]);
  return gzipSync(tar);
}

function pinnedRelease(): { archive: Buffer; asset: AntigravityReleaseAsset } {
  const payload = Buffer.from("#!/bin/sh\nexit 0\n", "utf8");
  const archive = buildTarGz("antigravity", payload);
  const sha256 = createHash("sha256").update(archive).digest("hex");
  return {
    archive,
    asset: {
      version: "1.6.2",
      url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/test/cli.tar.gz",
      sha256,
      archiveBytes: archive.length,
      format: "tar.gz",
      executable: { name: "antigravity", bytes: payload.length },
    },
  };
}

function pinnedBinaryRelease(): { archive: Buffer; asset: AntigravityReleaseAsset } {
  const payload = Buffer.from("#!/bin/sh\nexit 0\n", "utf8");
  const sha256 = createHash("sha256").update(payload).digest("hex");
  return {
    archive: payload,
    asset: {
      version: "1.6.2",
      url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/test/cli_windows_x64.exe",
      sha256,
      archiveBytes: payload.length,
      format: "binary",
      executable: { name: "cli_windows_x64.exe", bytes: payload.length },
    },
  };
}

const runtimeVersions = (baseDir: string) => join(baseDir, "tools", "antigravity-acp", `${process.platform}-${process.arch}`, "versions");

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  delete process.env.FAKE_ACP_AUTH_METHOD;
  delete process.env.FAKE_ACP_MODELS;
  delete process.env.FAKE_ACP_MODES;
  delete process.env.FAKE_ACP_DUMP;
  delete process.env.FAKE_ACP_PAD_QUESTION_OPTION;
  while (scratch.length) await removeTempDir(scratch.pop()!);
});

describe("official Antigravity catalog", () => {
  it("uses current Antigravity 1.6 models as the offline fallback", () => {
    expect(STATIC_ANTIGRAVITY_MODELS.default).toBe("gemini-4-neon");
    expect(STATIC_ANTIGRAVITY_MODELS.options.map((option) => option.id)).toEqual([
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-helium",
      "gemini-4-hydrogen",
      "gemini-pro-orchestrator-neon",
      "gemini-pro-orchestrator",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
    ]);
  });

  it("reads the authenticated account catalog from ACP config options", () => {
    const options = [{
      id: "model",
      type: "select",
      currentValue: "account-low",
      options: [
        { value: "account-high", name: "Account High" },
        { group: "More", options: [{ value: "account-low", name: "Account Low" }] },
      ],
    }];
    expect(catalogFromAntigravityConfigOptions(options, "missing")).toEqual({
      default: "account-low",
      options: [
        { id: "account-high", label: "Account High" },
        { id: "account-low", label: "Account Low" },
      ],
    });
  });
});

describe("Antigravity sign-in lifecycle", () => {
  it("preserves failed setup errors until retry or external recovery, without reviving stale errors", async () => {
    if (!resolveAntigravityReleaseAsset()) return;
    const fake = fakeRuntime();
    const custom = join(fake.directory, "not-installed");
    const install = vi.spyOn(managedRuntime, "installAntigravityRuntime")
      .mockRejectedValueOnce(new Error("Antigravity initialization timed out: fixture failure"));
    const instance = await AntigravityDriver.create({
      instanceId: "failed-antigravity-install",
      displayName: "Antigravity fixture", enabled: true,
      config: { cli: custom, fullAuto: false },
      environment: {},
    });
    try {
      await expect(instance.installRuntime!()).rejects.toThrow("fixture failure");
      expect(await instance.snapshot()).toEqual({ state: "unavailable", reason: "Antigravity initialization timed out: fixture failure", missing: true });
      expect((await instance.snapshot()).reason).toContain("fixture failure");
      copyFileSync(fake.executable, custom);
      if (process.platform !== "win32") chmodSync(custom, 0o755);
      expect((await instance.snapshot()).state).toBe("available");
      unlinkSync(custom);
      const unavailable = await instance.snapshot();
      expect(unavailable.state).toBe("unavailable");
      expect(unavailable.missing).toBe(true);
      expect(unavailable.reason).not.toContain("fixture failure");
      install.mockRejectedValueOnce(new Error("Antigravity initialization timed out: fixture failure"));
      await expect(instance.installRuntime!()).rejects.toThrow("fixture failure");
      install.mockResolvedValueOnce({ executablePath: fake.executable, source: "managed", version: "1.6.2" });
      await instance.installRuntime!();
      expect((await instance.snapshot()).reason).not.toContain("fixture failure");
    } finally {
      await instance.dispose();
    }
  });

  it("uses the same discovered PATH for readiness and Google sign-in", async () => {
    const fake = fakeRuntime();
    const executable = join(fake.directory, process.platform === "win32" ? "antigravity.exe" : "antigravity");
    copyFileSync(fake.executable, executable);
    if (process.platform !== "win32") chmodSync(executable, 0o755);
    vi.stubEnv("PATH", "");
    vi.spyOn(envPath, "augmentedPath").mockReturnValue(fake.directory);
    const authenticate = vi.spyOn(AntigravityAuthController.prototype, "start").mockResolvedValue({
      phase: "succeeded", flowId: null, authorizationUrl: null, expiresAt: null,
    });
    const instance = await AntigravityDriver.create({
      instanceId: "path-only-antigravity",
      displayName: "Antigravity fixture",
      enabled: true,
      config: { cli: "agy", fullAuto: false },
      environment: { PATH: "" },
    });
    try {
      expect((await instance.snapshot()).state).toBe("available");
      await expect(instance.startAuthentication!()).resolves.toMatchObject({ phase: "succeeded" });
      expect(authenticate).toHaveBeenCalledWith(
        expect.objectContaining({ executablePath: executable }),
        expect.objectContaining({ environment: expect.objectContaining({ PATH: fake.directory }) }),
      );
    } finally {
      await instance.dispose();
    }
  });

  it.each(["cancel", "provider failure"])("contains %s after handing the browser a sign-in URL", async (ending) => {
    const fake = fakeRuntime();
    const url = "https://accounts.google.com/o/oauth2/auth?response_type=code&state=fixture&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback";
    writeFileSync(fake.executable, `#!/usr/bin/env node
console.log("Open this link in a browser to log in with Google:");
console.log("  " + ${JSON.stringify(url)});
${ending === "provider failure" ? "setTimeout(() => process.exit(1), 100);" : "setInterval(() => {}, 1000);"}
`);
    if (process.platform !== "win32") chmodSync(fake.executable, 0o755);
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const profile = await prepareAntigravityProfile({ instanceId: "auth-lifecycle", runtime, baseDir: fake.directory });
    const controller = new AntigravityAuthController();
    try {
      const flow = await controller.start(runtime, profile);
      expect(flow.phase).toBe("waiting");
      expect(flow.authorizationUrl).toBe(url);
      if (ending === "cancel") controller.cancel();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await expect(controller.complete(flow.flowId!, "4/fixture-authorization-code"))
        .rejects.toThrow(/no longer active/u);
    } finally {
      controller.cancel();
    }
  });

  it("completes acp --login OOB sign-in by piping the pasted authorization code and saving the token", async () => {
    const fake = fakeRuntime();
    const url = "https://accounts.google.com/o/oauth2/auth?response_type=code&state=fixture-oob&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback";
    writeFileSync(fake.executable, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const geminiDir = args[args.indexOf('--gemini-dir') + 1];
const appDataDir = args[args.indexOf('--app-data-dir') + 1];
console.log("Open this link in a browser to log in with Google:");
console.log("  " + ${JSON.stringify(url)});
createInterface({ input: process.stdin }).once('line', (line) => {
  if (line.trim() !== '4/valid-code-12345') process.exit(2);
  const target = join(geminiDir, appDataDir);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'antigravity-oauth-token'), ${JSON.stringify(VALID_TOKEN_JSON)}, { mode: 0o600 });
  process.exit(0);
});
`);
    if (process.platform !== "win32") chmodSync(fake.executable, 0o755);
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const profile = await prepareAntigravityProfile({ instanceId: "auth-oob-complete", runtime, baseDir: fake.directory });
    const controller = new AntigravityAuthController();
    try {
      const flow = await controller.start(runtime, profile);
      expect(flow).toMatchObject({ phase: "waiting", authorizationUrl: url });
      await controller.complete(flow.flowId!, "4/valid-code-12345");
      expect(await antigravityProfileAuthenticated(profile)).toBe(true);
    } finally {
      controller.cancel();
    }
  });
});

describe("stopping the runtime before touching its files", () => {
  it.skipIf(process.platform === "win32")("waits through forced shutdown when the verified runtime ignores EOF and TERM", async () => {
    const fake = fakeRuntime();
    writeFileSync(fake.executable, `#!/usr/bin/env node\nprocess.on('SIGTERM', () => {});\nsetInterval(() => {}, 1 << 30);\nawait import(${JSON.stringify(pathToFileURL(FAKE_ACP).href)});\n`);
    const runtime = await resolveAntigravityRuntime(fake.executable);
    vi.stubEnv("FAKE_ACP_AGENT_NAME", "Antigravity ACP Server");
    vi.stubEnv("FAKE_ACP_AGENT_VERSION", "1.6.2");
    vi.stubEnv("FAKE_ACP_AUTH_METHOD", "oauth-personal");
    const spawned = vi.spyOn(procs, "spawnCli");
    try {
      await expect(validateAntigravityRuntime(runtime, "1.6.2")).resolves.toBeUndefined();
      expect(spawned.mock.results[0]!.value.signalCode).toBe("SIGKILL");
    } finally {
      await Promise.all(spawned.mock.results.map(({ value }) => procs.killCliTree(value, 0)));
    }
  }, 20_000);

  it("ends the runtime's input and lets it exit by itself before any forced stop", async () => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const profile = await prepareAntigravityProfile({ instanceId: "graceful-close", runtime, baseDir: fake.directory });
    const client = new AntigravityAcpClient(runtime, profile, fake.directory);
    await client.initialize();
    const kill = vi.spyOn(procs, "killCliTree");
    client.close();
    expect(client.child.stdin?.writableEnded).toBe(true);
    expect(kill).not.toHaveBeenCalled();
    expect(await client.closeAndWait()).toBe(true);
    expect(client.child.exitCode).toBe(0);
    expect(client.child.signalCode).toBeNull();
  });

  it("validates a real fake runtime and waits for its process to close before returning", async () => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    vi.stubEnv("FAKE_ACP_AGENT_NAME", "Antigravity ACP Server");
    vi.stubEnv("FAKE_ACP_AGENT_VERSION", "1.6.2");
    vi.stubEnv("FAKE_ACP_AUTH_METHOD", "oauth-personal");
    let sawClose = false;
    const spawn = procs.spawnCli;
    const spawned = vi.spyOn(procs, "spawnCli").mockImplementation((...args) => {
      const child = spawn(...args);
      child.once("close", () => { sawClose = true; });
      return child;
    });
    await validateAntigravityRuntime(runtime, "1.6.2");
    expect(spawned).toHaveBeenCalledTimes(1);
    expect(sawClose).toBe(true);
    const child = spawned.mock.results[0]!.value;
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });

  it("closeAndWait resolves only once the process is gone, so a rename on Windows cannot hit a running executable", async () => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const profile = await prepareAntigravityProfile({ instanceId: "close-and-wait", runtime, baseDir: fake.directory });
    const client = new AntigravityAcpClient(runtime, profile, fake.directory);
    await client.initialize();
    expect(client.child.exitCode).toBeNull();
    expect(await client.closeAndWait()).toBe(true);
    expect(client.child.exitCode !== null || client.child.signalCode !== null).toBe(true);
    expect(await client.closeAndWait(100)).toBe(true);
  });
});

describe("official Antigravity runtime", () => {
  it("pins Google's release metadata for all supported hosts", () => {
    expect(ANTIGRAVITY_RELEASE_VERSION).toBe("1.6.2");
    for (const [platform, arch] of [
      ["darwin", "arm64"],
      ["darwin", "x64"],
      ["linux", "x64"],
      ["linux", "arm64"],
      ["win32", "x64"],
      ["win32", "arm64"],
    ] as const) {
      const asset = resolveAntigravityReleaseAsset(platform, arch);
      expect(asset).not.toBeNull();
      expect(asset!.version).toBe(ANTIGRAVITY_RELEASE_VERSION);
      expect(asset!.url).toMatch(/^https:\/\/storage\.googleapis\.com\/antigravity-public\/antigravity-cli\/1\.6\.2-/u);
      expect(asset!.sha256).toMatch(/^[a-f0-9]{64}$/u);
      expect(asset!.archiveBytes).toBeGreaterThan(100_000_000);
      expect(asset!.executable.bytes).toBeGreaterThan(100_000_000);
    }
  });

  function testValidatesAcpInitializeResults() {
    const basePayload = {
      protocolVersion: 1,
      agentInfo: { name: "Antigravity ACP Server", version: "1.6.2" },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {} },
        auth: { logout: {} },
      },
      authMethods: [{ id: "oauth-personal" }],
    };

    expect(isValidAntigravityInitializeResult(basePayload, "1.6.2")).toBe(true);
    expect(isValidAntigravityInitializeResult({
      ...basePayload,
      agentInfo: { name: "Google Antigravity", version: "1.6.2" },
    }, "1.6.2")).toBe(true);
    expect(isValidAntigravityInitializeResult({
      ...basePayload,
      agentInfo: { name: "antigravity-acp", version: "agy_acp_server_1.6.2" },
    }, "1.6.2")).toBe(true);

    expect(isValidAntigravityInitializeResult({ ...basePayload, protocolVersion: 2 }, "1.6.2")).toBe(false);
    expect(isValidAntigravityInitializeResult({
      ...basePayload,
      agentInfo: { name: "rogue-agent", version: "1.6.2" },
    }, "1.6.2")).toBe(false);
    expect(isValidAntigravityInitializeResult({
      ...basePayload,
      agentInfo: { name: "Antigravity ACP Server", version: "2.0.0" },
    }, "1.6.2")).toBe(false);
    expect(isValidAntigravityInitializeResult({
      ...basePayload,
      agentCapabilities: { loadSession: false, sessionCapabilities: { resume: true }, auth: { logout: true } },
    }, "1.6.2")).toBe(false);
    expect(isValidAntigravityInitializeResult({
      ...basePayload,
      authMethods: [{ id: "api-key" }],
    }, "1.6.2")).toBe(false);
    expect(isValidAntigravityInitializeResult({
      ...basePayload,
      agentInfo: { name: "Antigravity ACP Server", version: 1 },
    }, "1.6.2")).toBe(false);
    expect(isValidAntigravityInitializeResult(null, "1.6.2")).toBe(false);
    expect(isValidAntigravityInitializeResult(undefined, "1.6.2")).toBe(false);
  }

  it("validates ACP initialize results from official Antigravity releases", testValidatesAcpInitializeResults);

  const officialInitialize = {
    protocolVersion: 1,
    agentInfo: { name: "Antigravity ACP Server", version: ANTIGRAVITY_RELEASE_VERSION },
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { list: {}, resume: {} },
      auth: { logout: {} },
    },
    authMethods: [{ id: "oauth-personal", name: "Continue with Google" }],
  };

  it("accepts the official runtime's object-shaped capabilities", () => {
    expect(isValidAntigravityInitializeResult(officialInitialize, ANTIGRAVITY_RELEASE_VERSION)).toBe(true);
  });

  it.each([undefined, null, false, [], "true", 1])("rejects malformed operation capabilities: %j", (value) => {
    for (const capabilities of [
      { ...officialInitialize.agentCapabilities, sessionCapabilities: { resume: value } },
      { ...officialInitialize.agentCapabilities, auth: { logout: value } },
    ]) {
      expect(isValidAntigravityInitializeResult({ ...officialInitialize, agentCapabilities: capabilities }, ANTIGRAVITY_RELEASE_VERSION)).toBe(false);
    }
  });

  it("accepts a single executable without a legacy localharness_external sibling", async () => {
    const fake = fakeRuntime();
    await expect(resolveAntigravityRuntime(fake.executable)).resolves.toMatchObject({
      executablePath: fake.executable,
      source: "override",
    });
  });

  it.each([
    "agy.cmd",
    "C:\\Users\\Someone\\AppData\\Roaming\\npm\\agy.cmd",
    "C:\\Tools\\agy.exe",
    "C:\\Tools\\agy.bat",
    "C:\\Tools\\agy.ps1",
    "/opt/homebrew/bin/agy",
    "/Users/someone/.local/bin/agy",
  ])("resolves the official runtime from PATH when saved path %s is missing", async (legacyPath) => {
    const fake = fakeRuntime();
    const officialExecutable = join(fake.directory, process.platform === "win32" ? "antigravity.exe" : "antigravity");
    copyFileSync(fake.executable, officialExecutable);
    if (process.platform !== "win32") chmodSync(officialExecutable, 0o755);
    const runtime = await resolveAntigravityRuntime(legacyPath, { PATH: fake.directory }, fake.directory);
    expect(runtime).toMatchObject({ executablePath: officialExecutable, source: "path" });
  });

  it("explains the official setup when a legacy CLI has no replacement installed", async () => {
    if (!resolveAntigravityReleaseAsset()) return;
    const fake = fakeRuntime();
    await expect(resolveAntigravityRuntime("/old/bin/agy", { PATH: "" }, fake.directory))
      .rejects.toThrow(/Install official Antigravity, then Sign in with Google/);
  });

  it("preserves a valid explicitly selected executable named agy", async () => {
    const fake = fakeRuntime();
    const custom = join(fake.directory, "agy");
    copyFileSync(fake.executable, custom);
    if (process.platform !== "win32") chmodSync(custom, 0o755);
    await expect(resolveAntigravityRuntime(custom, { PATH: "" }, fake.directory))
      .resolves.toMatchObject({ executablePath: custom, source: "override" });
  });

  it("does not silently replace an unrecognized custom executable", async () => {
    const fake = fakeRuntime();
    await expect(resolveAntigravityRuntime(join(fake.directory, "custom-acp"), { PATH: "" }, fake.directory))
      .rejects.toThrow(/custom Antigravity executable/);
  });

  it("atomically prepares one complete profile and migrates a valid legacy handed-over token", async () => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const profileDirectory = join(fake.directory, "profile");
    const legacy = legacyAntigravityTokenPath(profileDirectory);
    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(legacy, VALID_TOKEN_JSON, { mode: 0o600 });
    const profiles = await Promise.all(Array.from({ length: 4 }, () => prepareAntigravityProfile({
      instanceId: "shared",
      runtime,
      baseEnv: {},
      profileDirectory,
    })));
    const tokenPath = profiles[0]!.tokenPath;
    expect(tokenPath).toBe(join(profileDirectory, ANTIGRAVITY_APP_DATA_DIR, ANTIGRAVITY_TOKEN_FILE));
    expect(readFileSync(tokenPath, "utf8")).toBe(VALID_TOKEN_JSON);
    expect(await antigravityProfileAuthenticated(profiles[0]!)).toBe(true);
    expect(readdirSync(join(profileDirectory, ANTIGRAVITY_APP_DATA_DIR)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("does not count a legacy Python token file the 1.6 CLI cannot sign in with", async () => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const profile = await prepareAntigravityProfile({ instanceId: "legacy-python-layout", runtime, baseEnv: {}, baseDir: fake.directory });
    writeFileSync(profile.tokenPath, '{"client_id":"fixture-client","refresh_token":"fixture-refresh"}', { mode: 0o600 });
    expect(await antigravityProfileAuthenticated(profile)).toBe(false);
  });

  it("keeps the existing Google sign-in when the runtime version changes", async () => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const input = { instanceId: "persistent", runtime, baseEnv: {}, baseDir: fake.directory };
    const before = await prepareAntigravityProfile(input);
    writeFileSync(before.tokenPath, VALID_TOKEN_JSON, { mode: 0o600 });
    const after = await prepareAntigravityProfile({ ...input, runtime: { ...runtime, version: "new-version" } });
    expect(after.tokenPath).toBe(before.tokenPath);
    expect(readFileSync(after.tokenPath, "utf8")).toBe(VALID_TOKEN_JSON);
    expect(await antigravityProfileAuthenticated(after)).toBe(true);
  });

  it("discovers account models when the packaged runtime takes over five seconds to start", async () => {
    const fake = fakeRuntime(5_500);
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const profile = await prepareAntigravityProfile({
      instanceId: "slow-start", runtime, baseDir: fake.directory,
      baseEnv: { PATH: process.env.PATH, FAKE_ACP_AUTH_METHOD: "oauth-personal", FAKE_ACP_MODELS: "gemini-4-neon,claude-opus-5-5" },
    });
    await expect(probeAntigravityModels({ runtime, profile, fallbackDefault: "gemini-4-neon" }))
      .resolves.toMatchObject({ options: [{ id: "gemini-4-neon" }, { id: "claude-opus-5-5" }] });
  }, 20_000);

  it("rejects a download redirected to insecure HTTP", async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "laterdog-antigravity-insecure-"));
    scratch.push(baseDir);
    const asset: AntigravityReleaseAsset = {
      version: "insecure-test",
      url: "https://storage.googleapis.com/antigravity-public/test.tar.gz",
      sha256: "00".repeat(32),
      archiveBytes: 1,
      format: "tar.gz",
      executable: { name: "antigravity", bytes: 1 },
    };
    const response = new Response(new Uint8Array([0]), { headers: { "content-length": "1" } });
    Object.defineProperty(response, "url", { value: "http://storage.googleapis.com/antigravity-public/test.tar.gz" });
    await expect(installAntigravityRuntime({
      baseDir,
      asset,
      fetchImpl: async () => response,
    })).rejects.toThrow(/redirected outside/u);
  });

  it("coalesces, verifies, extracts tar.gz, and reuses a pinned download without touching another install", async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "laterdog-antigravity-install-"));
    scratch.push(baseDir);
    const versions = runtimeVersions(baseDir);
    const otherStaging = join(versions, ".install-other-active", "runtime");
    mkdirSync(otherStaging, { recursive: true });
    const otherFile = join(otherStaging, "antigravity");
    writeFileSync(otherFile, "another app process is still installing");
    const { archive, asset } = pinnedRelease();
    let fetches = 0;
    let validations = 0;
    const options = {
      baseDir,
      asset,
      fetchImpl: async () => {
        fetches += 1;
        return new Response(archive, { headers: { "content-length": String(archive.length) } });
      },
      validate: async () => { validations += 1; },
    };
    const first = installAntigravityRuntime(options);
    expect(installAntigravityRuntime(options)).toBe(first);
    const installed = await first;
    expect(readFileSync(installed.executablePath, "utf8")).toBe("#!/bin/sh\nexit 0\n");
    await installAntigravityRuntime(options);
    expect(fetches).toBe(1);
    expect(validations).toBe(2);
    expect(readFileSync(otherFile, "utf8")).toBe("another app process is still installing");
    expect(readdirSync(versions).filter((name) => name.startsWith(".install-"))).toEqual([".install-other-active"]);
  });

  it("installs a direct binary release asset without archive extraction", async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "laterdog-antigravity-binary-"));
    scratch.push(baseDir);
    const { archive, asset } = pinnedBinaryRelease();
    const installed = await installAntigravityRuntime({
      baseDir,
      asset,
      fetchImpl: async () => new Response(archive, { headers: { "content-length": String(archive.length) } }),
    });
    expect(installed.executablePath.endsWith("cli_windows_x64.exe")).toBe(true);
    expect(readFileSync(installed.executablePath, "utf8")).toBe("#!/bin/sh\nexit 0\n");
  });

  it("refuses to download on a home whose work space cannot hold the install, with a plain message", async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "laterdog-antigravity-room-"));
    scratch.push(baseDir);
    const GB = 1024 ** 3;
    const space = spaceFrom({ at: 0, disk: { totalBytes: 19.2 * GB, freeBytes: 0.08 * 19.2 * GB }, systemBytes: IMAGE_BYTES, ownBytes: 0, saveSliceBytes: 0, saveCopyBytes: 0, pendingRestoreBytes: 0 });
    const asset: AntigravityReleaseAsset = {
      ...pinnedRelease().asset,
      archiveBytes: 250_000_000,
      executable: { name: "antigravity", bytes: 500_000_000 },
    };
    expect(antigravityRoomRefusal(null, asset)).toBeNull();
    expect(antigravityRoomRefusal(spaceFrom({ at: 0, disk: { totalBytes: 19.2 * GB, freeBytes: 0.5 * 19.2 * GB }, systemBytes: IMAGE_BYTES, ownBytes: 0, saveSliceBytes: 0, saveCopyBytes: 0, pendingRestoreBytes: 0 }), asset)).toBeNull();
    let fetches = 0;
    await expect(installAntigravityRuntime({ baseDir, asset, space: () => space, fetchImpl: async () => { fetches += 1; return new Response(""); } }))
      .rejects.toThrow(/^Antigravity needs 715 MB of the home's work space to install and \d+ MB is left\. Free space in Storage, or run Antigravity on a cloud computer\.$/);
    expect(fetches).toBe(0);
    expect(readdirSync(runtimeVersions(baseDir))).toEqual([]);
  });

  it("refuses to install on a full home whatever the size, and installs once the home is below full", async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "laterdog-antigravity-full-"));
    scratch.push(baseDir);
    const GB = 1024 ** 3;
    const MB = 1024 ** 2;
    const homeWith = (allowance: number) => spaceFrom({ at: 0, disk: { totalBytes: 19.2 * GB, freeBytes: 1024 * MB + allowance }, systemBytes: IMAGE_BYTES, ownBytes: 0, saveSliceBytes: 0, saveCopyBytes: 0, pendingRestoreBytes: 0 });
    let space = homeWith(100 * MB);
    expect(space.level).toBe("full");
    const { archive, asset } = pinnedRelease();
    let fetches = 0;
    const options = {
      baseDir,
      asset,
      space: () => space,
      inUse: () => false,
      fetchImpl: async () => { fetches += 1; return new Response(archive, { headers: { "content-length": String(archive.length) } }); },
    };
    await expect(installAntigravityRuntime(options))
      .rejects.toThrow(/^The home's disk is full, so Antigravity can't be installed now\. Free space in Storage, or run Antigravity on a cloud computer\.$/);
    expect(fetches).toBe(0);
    expect(readdirSync(runtimeVersions(baseDir))).toEqual([]);
    space = homeWith(300 * MB);
    expect(space.level).toBe("tight");
    const installed = await installAntigravityRuntime(options);
    expect(fetches).toBe(1);
    expect(installed.executablePath.startsWith(join(runtimeVersions(baseDir), asset.sha256))).toBe(true);
  });

  it("removes the other versions once an install completes, keeping one still running and installs in progress", async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "laterdog-antigravity-versions-"));
    scratch.push(baseDir);
    const versions = runtimeVersions(baseDir);
    for (const name of ["old-idle", "old-running", ".install-other-active"]) {
      mkdirSync(join(versions, name), { recursive: true });
      writeFileSync(join(versions, name, "antigravity"), "older runtime");
    }
    const { archive, asset } = pinnedRelease();
    const asked: string[] = [];
    const options = {
      baseDir,
      asset,
      fetchImpl: async () => new Response(archive, { headers: { "content-length": String(archive.length) } }),
      inUse: (path: string) => { asked.push(path); return path.endsWith("old-running"); },
    };
    await installAntigravityRuntime(options);
    expect(readdirSync(versions).sort()).toEqual([".install-other-active", asset.sha256, "old-running"].sort());
    expect(asked.sort()).toEqual([join(versions, "old-idle"), join(versions, "old-running")]);
    mkdirSync(join(versions, "old-again"));
    await installAntigravityRuntime(options);
    expect(readdirSync(versions).sort()).toEqual([".install-other-active", asset.sha256, "old-running"].sort());
  });

  it("keeps every other version on a computer that is not a Cloud home", async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "laterdog-antigravity-mac-"));
    scratch.push(baseDir);
    const versions = runtimeVersions(baseDir);
    mkdirSync(join(versions, "older"), { recursive: true });
    vi.stubEnv("LATERDOG_CLOUD_ROLE", "");
    const { archive, asset } = pinnedRelease();
    await installAntigravityRuntime({ baseDir, asset, fetchImpl: async () => new Response(archive, { headers: { "content-length": String(archive.length) } }) });
    expect(readdirSync(versions).sort()).toEqual([asset.sha256, "older"].sort());
  });

  it("isolates profiles by instance and strips ambient Google credentials", async () => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const first = await prepareAntigravityProfile({
      instanceId: "work",
      runtime,
      baseEnv: { HOME: "/tmp/home", GEMINI_API_KEY: "must-not-leak", GOOGLE_API_KEY: "also-no" },
    });
    const second = await prepareAntigravityProfile({ instanceId: "personal", runtime, baseEnv: {} });
    expect(first.directory).not.toBe(second.directory);
    expect(first.environment.GEMINI_API_KEY).toBeUndefined();
    expect(first.environment.GOOGLE_API_KEY).toBeUndefined();
    expect(first.environment.GEMINI_HOME).toBe(first.directory);
    expect(first.environment.HOME).toBe(first.directory);
  });

  it("points TEMP on Windows at one stable folder per instance under DATA_DIR/tmp", async () => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const input = {
      instanceId: "work",
      runtime,
      baseDir: fake.directory,
      platform: "win32" as const,
      baseEnv: { Temp: "C:\\Users\\ada\\AppData\\Local\\Temp", tmp: "C:\\Temp", PATH: process.env.PATH },
    };
    const first = await prepareAntigravityProfile(input);
    const again = await prepareAntigravityProfile(input);
    const expected = antigravityTempDir(fake.directory, "work");
    expect(first.tempDirectory).toBe(expected);
    expect(first.environment.TEMP).toBe(expected);
    expect(first.environment.TMP).toBe(expected);
    expect(Object.keys(first.environment).filter((key) => /^(?:temp|tmp)$/iu.test(key)).sort()).toEqual(["TEMP", "TMP"]);
    expect(statSync(expected).isDirectory()).toBe(true);
    expect(again.environment).toEqual(first.environment);
    expect(expected.startsWith(join(fake.directory, "tmp", "agy"))).toBe(true);
    expect(expected.startsWith(first.directory)).toBe(false);
    const other = await prepareAntigravityProfile({ ...input, instanceId: "personal" });
    expect(other.environment.TEMP).not.toBe(expected);
  });

  it("leaves TEMP alone on macOS and Linux", async () => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    for (const platform of ["darwin", "linux"] as const) {
      const profile = await prepareAntigravityProfile({
        instanceId: "work", runtime, baseDir: fake.directory, platform, baseEnv: { TEMP: "/inherited", TMPDIR: "/inherited-dir" },
      });
      expect(profile.tempDirectory).toBeUndefined();
      expect(profile.environment.TEMP).toBe("/inherited");
      expect(profile.environment.TMPDIR).toBe("/inherited-dir");
    }
    expect(existsSync(join(fake.directory, "tmp"))).toBe(false);
  });

  it("clears what an earlier run of this instance left behind when the driver starts", async () => {
    ensureDirs();
    const instanceId = "antigravity-leftovers";
    const abandoned = join(antigravityTempDir(DATA_DIR, instanceId), "_MEI7ffffff02");
    const verification = join(antigravityTempDir(DATA_DIR, VERIFICATION_TEMP_KEY), "_MEI7ffffff03");
    for (const folder of [abandoned, verification]) {
      mkdirSync(join(folder, "google3"), { recursive: true });
      writeFileSync(join(folder, "google3", "payload.bin"), "unpacked");
    }
    const scheduled = vi.spyOn(antigravityTemp, "scheduleAntigravityTempSweep");
    const instance = await AntigravityDriver.create({
      instanceId,
      displayName: "Antigravity fixture",
      enabled: true,
      config: { cli: join(DATA_DIR, "not-installed"), fullAuto: false },
      environment: {},
    });
    try {
      expect(scheduled).toHaveBeenCalledWith(instanceId);
      expect(scheduled).toHaveBeenCalledWith(VERIFICATION_TEMP_KEY);
      await sweepAntigravityTemp(instanceId);
      await sweepAntigravityTemp(VERIFICATION_TEMP_KEY);
      expect(existsSync(abandoned)).toBe(false);
      expect(existsSync(verification)).toBe(false);
    } finally {
      await instance.dispose();
    }
  });

  it("bounds model discovery with one deadline", async () => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const profile = await prepareAntigravityProfile({
      instanceId: "slow-models",
      runtime,
      baseEnv: { ...process.env, FAKE_ACP_MODE: "hang-initialize" },
    });
    const started = Date.now();
    await expect(probeAntigravityModels({
      runtime,
      profile,
      fallbackDefault: STATIC_ANTIGRAVITY_MODELS.default,
      timeoutMs: 100,
    })).rejects.toThrow(/timed out/u);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("Antigravity OAuth validation", () => {
  const state = "state-123";
  const oobRedirect = "https://antigravity.google/oauth-callback";
  const oobUrl = `https://accounts.google.com/o/oauth2/auth?response_type=code&state=${state}&redirect_uri=${encodeURIComponent(oobRedirect)}`;
  const loopbackRedirect = "http://127.0.0.1:8765/";
  const loopbackUrl = `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=${state}&redirect_uri=${encodeURIComponent(loopbackRedirect)}`;

  it("accepts Google OOB and loopback authorization requests and rejects untrusted hosts", () => {
    expect(ANTIGRAVITY_AUTH_PREFIX).toContain("authenticate the ACP server");
    expect(parseAntigravityAuthorizationUrl(oobUrl)).toEqual({
      authorizationUrl: oobUrl,
      redirectUri: oobRedirect,
      state,
      mode: "oob",
    });
    expect(parseAntigravityAuthorizationUrl(loopbackUrl)).toEqual({
      authorizationUrl: loopbackUrl,
      redirectUri: loopbackRedirect,
      state,
      mode: "loopback",
    });
    expect(() => parseAntigravityAuthorizationUrl(oobUrl.replace("accounts.google.com", "example.com"))).toThrow(/invalid/u);
    expect(() => parseAntigravityAuthorizationUrl(loopbackUrl.replace("127.0.0.1", "localhost"))).toThrow(/invalid/u);
  });

  it("reads the sign-in link from acp --login output and legacy announcements", () => {
    expect(authorizationUrlFromLine(`  ${oobUrl}`)).toBe(oobUrl);
    expect(authorizationUrlFromLine(`__LATERDOG_ANTIGRAVITY_AUTH_URL__${JSON.stringify(loopbackUrl)}`)).toBe(loopbackUrl);
    expect(authorizationUrlFromLine(`${ANTIGRAVITY_AUTH_PREFIX}${loopbackUrl}`)).toBe(loopbackUrl);
  });

  it("ignores ordinary server logs, including ones quoting a link", () => {
    expect(authorizationUrlFromLine("I0905 11:02:06.473720 8283299200 main.py:80] Starting AGY ACP Server...")).toBeNull();
    expect(authorizationUrlFromLine(`I0905 credential_manager.py:553] ${ANTIGRAVITY_AUTH_PREFIX}${loopbackUrl}`)).toBeNull();
    expect(authorizationUrlFromLine("__LATERDOG_ANTIGRAVITY_AUTH_URL__not-json")).toBeNull();
    expect(authorizationUrlFromLine("")).toBeNull();
  });

  it("validates pasted OOB authorization codes, OOB callback URLs, and loopback redirects", () => {
    expect(validateAntigravityCallbackInput({ redirectUri: oobRedirect, state, mode: "oob" }, "4/0A-fixture-code")).toBe("4/0A-fixture-code");
    const oobLanded = `${oobRedirect}?code=4%2Fsecret&state=${state}`;
    expect(validateAntigravityCallbackInput({ redirectUri: oobRedirect, state, mode: "oob" }, oobLanded)).toBe(oobLanded);
    expect(() => validateAntigravityCallbackInput({ redirectUri: oobRedirect, state, mode: "oob" }, `${oobRedirect}?code=4%2Fsecret&state=wrong`)).toThrow(/does not belong/u);
    expect(validateAntigravityCallbackUrl(
      { redirectUri: loopbackRedirect, state },
      `${loopbackRedirect}?code=secret&state=${state}&iss=${encodeURIComponent("https://accounts.google.com")}`,
    ).searchParams.get("code")).toBe("secret");
    expect(() => validateAntigravityCallbackUrl(
      { redirectUri: loopbackRedirect, state },
      `${loopbackRedirect}?code=secret&state=wrong`,
    )).toThrow(/does not belong/u);
  });
});

describe("Antigravity driver over shared ACP", () => {
  let instance: ProviderInstance | null = null;
  let recorder: EventRecorder | null = null;

  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
  });

  it("uses managed setup and maps permission modes for 1.6 and legacy runtimes", () => {
    expect(AntigravityDriver.defaultConfig()).toEqual({ cli: "agy", fullAuto: false, workspace: undefined });
    expect(AntigravityDriver.install?.docsUrl).toContain("antigravity-acp");
    if (resolveAntigravityReleaseAsset()) expect(AntigravityDriver.install?.managed?.downloadBytes).toBeGreaterThan(0);
    expect(antigravityPermissionMode(false)).toBe("default");
    expect(antigravityPermissionMode(false, "ask")).toBe("default");
    expect(antigravityPermissionMode(false, "auto")).toBe("default");
    expect(antigravityPermissionMode(false, "edits")).toBe("accept-edits");
    expect(antigravityPermissionMode(true)).toBe("auto");
    expect(antigravityPermissionMode(true, "edits")).toBe("auto");

    const v16Modes = [{ id: "mode", type: "select", options: [{ value: "default" }, { value: "accept-edits" }, { value: "auto" }, { value: "plan" }] }];
    expect(resolveAntigravityModeValue("auto", v16Modes)).toBe("auto");
    expect(resolveAntigravityModeValue("accept-edits", v16Modes)).toBe("accept-edits");
    expect(resolveAntigravityModeValue("default", v16Modes)).toBe("default");

    const legacyModes = [{ id: "mode", type: "select", options: [{ value: "default" }, { value: "auto_edit" }, { value: "yolo" }] }];
    expect(resolveAntigravityModeValue("auto", legacyModes)).toBe("yolo");
    expect(resolveAntigravityModeValue("accept-edits", legacyModes)).toBe("auto_edit");
  });

  it.each(["ask", "edits", "auto", "full"] as const)("runs an authenticated %s turn with explicit mode and session-scoped MCP", async (approvalMode) => {
    ensureDirs();
    const fake = fakeRuntime();
    const dump = join(fake.directory, "dump.json");
    const instanceId = "antigravity-work";
    writeValidToken(instanceId);
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: "Antigravity Work",
      environment: {
        GEMINI_API_KEY: "must-not-leak",
        GOOGLE_API_KEY: "also-must-not-leak",
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-4-neon,gemini-4-carbon",
        FAKE_ACP_MODES: "default,accept-edits,auto,plan",
        FAKE_ACP_DUMP: dump,
        TEMP: fake.directory,
        TMP: fake.directory,
      },
      enabled: true,
      config: { cli: fake.executable, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "thread-antigravity",
      text: "hello",
      approvalMode,
      resumeCursor: "fake-acp-session",
      model: "gemini-4-carbon",
      integrations: {
        custom: { docs: { command: "docs-mcp", args: ["serve"], env: { TOKEN: "scoped" } } },
      },
      cwd: fake.directory,
    });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    const events = recorder.events.filter((event) => event.turnId === turnId);
    expect(events.some((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
    const dumpState = JSON.parse(readFileSync(dump, "utf8"));
    expect(dumpState.argv).toEqual(antigravityAcpArgs({ directory: antigravityProfileDirectory(instanceId) }));
    expect(dumpState.env.GEMINI_HOME).toBe(antigravityProfileDirectory(instanceId));
    expect(dumpState.env.GEMINI_API_KEY).toBeUndefined();
    expect(dumpState.env.GOOGLE_API_KEY).toBeUndefined();
    const calls = JSON.parse(readFileSync(`${dump}.config.json`, "utf8"));
    expect(calls).toEqual([
      { method: "session/set_config_option", params: { sessionId: "fake-acp-session", configId: "model", value: "gemini-4-carbon" } },
      { method: "session/set_config_option", params: { sessionId: "fake-acp-session", configId: "mode", value: approvalMode === "full" ? "auto" : approvalMode === "edits" ? "accept-edits" : "default" } },
    ]);
    const mcp = JSON.parse(readFileSync(`${dump}.mcp.json`, "utf8"));
    expect(mcp).toEqual([{ name: "docs", command: "docs-mcp", args: ["serve"], env: [{ name: "TOKEN", value: "scoped" }] }]);
    const expectedTemp = process.platform === "win32" ? antigravityTempDir(DATA_DIR, instanceId) : fake.directory;
    expect([dumpState.env.TEMP, dumpState.env.TMP]).toEqual([expectedTemp, expectedTemp]);
  });

  it("keeps one process across approval and model changes and updates its catalog from the live session", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const dump = join(fake.directory, "dump.json");
    const launches = join(fake.directory, "launches");
    const instanceId = "antigravity-pooled";
    writeValidToken(instanceId);
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: "Antigravity",
      environment: {
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-4-neon,gemini-4-carbon,claude-opus-5-5",
        FAKE_ACP_MODES: "default,accept-edits,auto",
        FAKE_ACP_DUMP: dump,
        FAKE_ACP_LAUNCH_COUNT_FILE: launches,
      },
      enabled: true,
      config: { cli: fake.executable, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    const run = async (approvalMode: "ask" | "full" | "edits", model: string, threadId = "thread-pooled") => {
      const { turnId } = await instance!.adapter.sendTurn({
        threadId, text: "hello", approvalMode, model, cwd: fake.directory,
      });
      expect(await recorder!.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    };
    await run("ask", "gemini-4-neon");
    await run("full", "gemini-4-neon");
    await run("edits", "claude-opus-5-5");
    expect(Number(readFileSync(launches, "utf8"))).toBe(1);
    expect(instance.models.options.map((option) => option.id)).toEqual(["gemini-4-neon", "gemini-4-carbon", "claude-opus-5-5"]);
    expect(JSON.parse(readFileSync(`${dump}.config.json`, "utf8")).map((call: any) => [call.params.configId, call.params.value])).toEqual([
      ["mode", "default"],
      ["mode", "auto"],
      ["model", "claude-opus-5-5"],
      ["mode", "accept-edits"],
    ]);
  });

  it("falls back cleanly from a retired legacy model to the account's live default model", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const instanceId = "antigravity-fallback-model";
    writeValidToken(instanceId);
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: "Antigravity",
      environment: {
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-4-neon,gemini-4-carbon",
        FAKE_ACP_MODES: "default,accept-edits,auto",
      },
      enabled: true,
      config: { cli: fake.executable, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "thread-retired-model",
      text: "hello",
      approvalMode: "ask",
      model: "gemini-3.8-flash-high",
      cwd: fake.directory,
    });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(done).toMatchObject({ ok: true });
    const events = recorder.events.filter((event) => event.turnId === turnId);
    expect(events.some((event) => event.type === "runtime.notice" && event.message.includes("gemini-3.8-flash-high") && event.message.includes("gemini-4-neon"))).toBe(true);
  });

  it("fails closed when Antigravity does not confirm its permission mode", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const instanceId = "antigravity-unconfirmed-mode";
    writeValidToken(instanceId);
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: undefined,
      environment: {
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-4-neon",
        FAKE_ACP_MODES: "default,auto",
        FAKE_ACP_EMPTY_MODE_ACK: "1",
      },
      enabled: true,
      config: { cli: fake.executable, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "thread-unconfirmed-mode",
      text: "hello",
      cwd: fake.directory,
    });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({
      ok: false,
    });
    expect(recorder.events.some(
      (event) => event.type === "runtime.error" && /did not apply auto permission mode/u.test(event.message),
    )).toBe(true);
  });

  it("runs each turn of a pooled, resumed session under that turn's own permission mode", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const dump = join(fake.directory, "dump.json");
    const rpcDump = join(fake.directory, "rpc.json");
    const launches = join(fake.directory, "launches");
    const instanceId = "antigravity-mode-per-turn";
    writeValidToken(instanceId);
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: "Antigravity",
      environment: {
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-4-neon",
        FAKE_ACP_MODES: "default,auto,accept-edits",
        FAKE_ACP_DUMP: dump,
        FAKE_ACP_RPC_DUMP: rpcDump,
        FAKE_ACP_LAUNCH_COUNT_FILE: launches,
      },
      enabled: true,
      config: { cli: fake.executable, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
    const promptModes = () => readJsonLines(`${dump}.prompts.jsonl`)
      .map((prompt) => prompt.mode as string);
    const sequence = [
      ["full", "auto"], ["full", "auto"], ["ask", "default"], ["auto", "default"],
      ["ask", "default"], ["full", "auto"], ["edits", "accept-edits"], ["ask", "default"],
    ] as const;
    for (const [index, [approvalMode, native]] of sequence.entries()) {
      const { turnId } = await instance.adapter.sendTurn({
        threadId: "thread-mode-per-turn",
        text: `turn ${index}`,
        approvalMode,
        model: "gemini-4-neon",
        cwd: fake.directory,
        ...(index ? { resumeCursor: "fake-acp-session" } : {}),
        integrations: { agents: { command: "agents-mcp", args: [], env: { TOKEN: `turn-${index}` } } },
      });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
      expect(promptModes()).toHaveLength(index + 1);
      expect([approvalMode, promptModes().at(-1)]).toEqual([approvalMode, native]);
    }
    expect(Number(readFileSync(launches, "utf8"))).toBe(1);
    expect((JSON.parse(readFileSync(rpcDump, "utf8")) as string[]).filter((method) => method === "session/resume"))
      .toHaveLength(sequence.length - 1);
  });

  it.each(["empty", "error"] as const)(
    "never prompts a pooled session whose stricter mode was not confirmed (%s answer), and replaces its process",
    async (answer) => {
      ensureDirs();
      const fake = fakeRuntime();
      const dump = join(fake.directory, "dump.json");
      const launches = join(fake.directory, "launches");
      const modeAck = join(fake.directory, "mode-ack");
      const instanceId = `antigravity-unconfirmed-downgrade-${answer}`;
      writeValidToken(instanceId);
      instance = await AntigravityDriver.create({
        instanceId,
        displayName: "Antigravity",
        environment: {
          FAKE_ACP_AUTH_METHOD: "oauth-personal",
          FAKE_ACP_MODELS: "gemini-4-neon",
          FAKE_ACP_MODES: "default,auto",
          FAKE_ACP_DUMP: dump,
          FAKE_ACP_LAUNCH_COUNT_FILE: launches,
          FAKE_ACP_MODE_ACK_FILE: modeAck,
        },
        enabled: true,
        config: { cli: fake.executable, fullAuto: false },
      });
      recorder = recordEvents(instance.adapter);
      const promptModes = () => existsSync(`${dump}.prompts.jsonl`)
        ? readJsonLines(`${dump}.prompts.jsonl`).map((prompt) => prompt.mode as string)
        : [];
      const turn = (approvalMode: "full" | "ask", index: number, startupRecovery = false) => instance!.adapter.sendTurn({
        threadId: "thread-unconfirmed-downgrade",
        text: `turn ${index}`,
        approvalMode,
        model: "gemini-4-neon",
        cwd: fake.directory,
        ...(index ? { resumeCursor: "fake-acp-session" } : {}),
        ...(startupRecovery ? { startupRecovery } : {}),
      });
      const run = async (approvalMode: "full" | "ask", index: number) => {
        const { turnId } = await turn(approvalMode, index);
        return recorder!.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      };
      expect(await run("full", 0)).toMatchObject({ ok: true });
      expect(promptModes()).toEqual(["auto"]);
      writeFileSync(modeAck, answer);
      expect(await run("ask", 1)).toMatchObject({ ok: false });
      expect(promptModes()).toEqual(["auto"]);
      writeFileSync(modeAck, "");
      expect(await run("ask", 2)).toMatchObject({ ok: true });
      expect(promptModes()).toEqual(["auto", "default"]);
      expect(Number(readFileSync(launches, "utf8"))).toBe(2);
      expect(await run("full", 3)).toMatchObject({ ok: true });
      writeFileSync(modeAck, answer);
      await expect(turn("ask", 4, true)).rejects.toBeInstanceOf(TurnNotStartedError);
      expect(promptModes()).toEqual(["auto", "default", "auto"]);
      writeFileSync(modeAck, "");
      expect(await run("ask", 5)).toMatchObject({ ok: true });
      expect(promptModes()).toEqual(["auto", "default", "auto", "default"]);
      expect(Number(readFileSync(launches, "utf8"))).toBe(3);
    },
  );

  it.each([
    ["question", undefined],
    ["question", "full"],
    ["permission", "full"],
  ] as const)("keeps Antigravity %s requests interactive with mode %s", async (requestKind, approvalMode) => {
    ensureDirs();
    const fake = fakeRuntime();
    const instanceId = "antigravity-question";
    writeValidToken(instanceId);
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: undefined,
      environment: {
        FAKE_ACP_MODE: requestKind,
        FAKE_ACP_PAD_QUESTION_OPTION: "1",
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-4-neon",
        FAKE_ACP_MODES: "default,auto",
      },
      enabled: true,
      config: { cli: fake.executable, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "thread-question", text: "ask me", cwd: fake.directory, approvalMode });
    const opened = await recorder.until((event) => event.type === "request.opened");
    expect(opened).toMatchObject({ requestType: requestKind });
    if (requestKind === "question") expect(opened).toMatchObject({ summary: "Which color?", choices: ["Blue", "Green"] });
    await instance.adapter.respondToRequest("thread-question", (opened as { requestId: string }).requestId, {
      behavior: requestKind === "question" ? "answer" : "allow",
      message: "Green",
    });
    expect(await recorder.until((event) => event.type === "request.resolved")).toMatchObject({
      behavior: requestKind === "question" ? "answer" : "allow",
      source: "user",
    });
    expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
  });
});
