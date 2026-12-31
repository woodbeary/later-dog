import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { DATA_DIR, stripWorkspaceCredentialEnv } from "../config.ts";
import { writeFileAtomic } from "../atomic.ts";
import { killCliTree, spawnCli } from "../procs.ts";
import type { ModelCatalog } from "../contracts.ts";
import type { ChildProcess } from "node:child_process";
import type { AntigravityRuntime } from "./antigravity-runtime.ts";
import {
  VERIFICATION_TEMP_KEY,
  antigravityTempDir,
  setAntigravityTempEnvironment,
  sweepAntigravityTemp,
} from "./antigravity-temp.ts";

export const ANTIGRAVITY_AUTH_PREFIX = "Open the following link to authenticate the ACP server: ";
export const ANTIGRAVITY_APP_DATA_DIR = "antigravity-cli";
export const ANTIGRAVITY_TOKEN_FILE = "antigravity-oauth-token";
const LEGACY_ACP_DIR = "antigravity-acp";
const LEGACY_TOKEN_FILE = "acp_token.json";
const OOB_REDIRECT_URI = "https://antigravity.google/oauth-callback";
const AUTH_TIMEOUT_MS = 5 * 60_000;
const STARTUP_TIMEOUT_MS = 90_000;
const MAX_PROTOCOL_LINE_BYTES = 16 * 1024 * 1024;
const MAX_DIAGNOSTIC_LINE_CHARS = 64 * 1024;
const GRACEFUL_EXIT_MS = 5_000;
const ACCEPTED_AGENT_NAMES = new Set(["Antigravity ACP Server", "antigravity-acp", "Google Antigravity"]);

export interface AntigravityProfile {
  directory: string;
  tokenPath: string;
  legacyTokenPath: string;
  environment: NodeJS.ProcessEnv;
  tempDirectory?: string;
}

const REMOVED_ENVIRONMENT_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "AGY_ACP_DEFAULT_MODEL",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "ANTIGRAVITY_HARNESS_PATH",
  "BROWSER",
  "PYTHONUNBUFFERED",
  "ELECTRON_RUN_AS_NODE",
]);

const BROWSER_MARKER = "__LATERDOG_ANTIGRAVITY_AUTH_URL__";

function takeLines(buffer: string): { lines: string[]; rest: string } {
  const parts = buffer.split("\n");
  const rest = parts.pop() ?? "";
  return { lines: parts.map((line) => line.replace(/\r$/u, "")), rest };
}

function startupHint(line: string): string | undefined {
  if (/no space left|not enough (?:space|disk)|disk (?:is )?full|winerror\s*112/iu.test(line)) {
    return "The runtime reported insufficient disk space while starting.";
  }
  if (/failed to (?:extract|load (?:python|embedded python))|could not load python/iu.test(line)) {
    return "The runtime reported a problem unpacking or loading its bundled Python runtime.";
  }
  if (/permission denied|access is denied|winerror\s*5\b/iu.test(line)) {
    return "The runtime reported a file or process permission failure.";
  }
  if (/address family not supported|failed to create.*(?:socket|listener)|failed to bind/iu.test(line)) {
    return "The runtime reported a local network listener failure.";
  }
  return undefined;
}

export function authorizationUrlFromLine(line: string): string | null {
  if (line.startsWith(ANTIGRAVITY_AUTH_PREFIX)) return line.slice(ANTIGRAVITY_AUTH_PREFIX.length).trim();
  if (line.startsWith(BROWSER_MARKER)) {
    try {
      const url = JSON.parse(line.slice(BROWSER_MARKER.length));
      return typeof url === "string" ? url : null;
    } catch {
      return null;
    }
  }
  const trimmed = line.trim();
  if (/^https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?\S+$/u.test(trimmed)) return trimmed;
  return null;
}

export function antigravityProfileDirectory(instanceId: string, baseDir = DATA_DIR): string {
  return join(baseDir, "providers", "antigravity", createHash("sha256").update(instanceId).digest("hex"));
}

export function antigravityTokenPath(profileDirectory: string): string {
  return join(profileDirectory, ANTIGRAVITY_APP_DATA_DIR, ANTIGRAVITY_TOKEN_FILE);
}

export function legacyAntigravityTokenPath(profileDirectory: string): string {
  return join(profileDirectory, LEGACY_ACP_DIR, LEGACY_TOKEN_FILE);
}

export function antigravityAcpArgs(profile: Pick<AntigravityProfile, "directory">): string[] {
  return ["acp", "--process-per-session", "--gemini-dir", profile.directory, "--app-data-dir", ANTIGRAVITY_APP_DATA_DIR];
}

export function antigravityLoginArgs(profile: Pick<AntigravityProfile, "directory">): string[] {
  return ["acp", "--login", "--gemini-dir", profile.directory, "--app-data-dir", ANTIGRAVITY_APP_DATA_DIR];
}

function hasFreshNestedAccessToken(token: Record<string, unknown>, now = Date.now()): boolean {
  if (typeof token.access_token !== "string" || !token.access_token.trim()) return false;
  if (token.expiry === undefined || token.expiry === null) return true;
  const expiry = typeof token.expiry === "number"
    ? (token.expiry < 1e12 ? token.expiry * 1000 : token.expiry)
    : typeof token.expiry === "string"
      ? Date.parse(token.expiry)
      : 0;
  return Number.isFinite(expiry) && expiry > now;
}

export function isValidAntigravityTokenPayload(saved: unknown, now = Date.now()): boolean {
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return false;
  const record = saved as Record<string, unknown>;
  const nested = record.token;
  if (!nested || typeof nested !== "object" || Array.isArray(nested)) return false;
  const token = nested as Record<string, unknown>;
  if (typeof token.refresh_token === "string" && token.refresh_token.trim().length > 0) return true;
  return hasFreshNestedAccessToken(token, now);
}

async function readValidTokenFile(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size <= 0 || info.size > 1024 * 1024) return null;
    const raw = await readFile(filePath, { encoding: "utf8" });
    const parsed = JSON.parse(raw) as unknown;
    return isValidAntigravityTokenPayload(parsed) ? raw : null;
  } catch {
    return null;
  }
}

export async function prepareAntigravityProfile(input: {
  instanceId: string;
  runtime: AntigravityRuntime;
  baseEnv?: NodeJS.ProcessEnv;
  baseDir?: string;
  profileDirectory?: string;
  tempDirectory?: string;
  platform?: NodeJS.Platform;
}): Promise<AntigravityProfile> {
  const directory = resolve(input.profileDirectory ?? antigravityProfileDirectory(input.instanceId, input.baseDir));
  const cliDirectory = join(directory, ANTIGRAVITY_APP_DATA_DIR);
  await mkdir(cliDirectory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    const { chmod } = await import("node:fs/promises");
    await chmod(directory, 0o700);
    await chmod(cliDirectory, 0o700);
  }
  const tokenPath = antigravityTokenPath(directory);
  const legacyTokenPath = legacyAntigravityTokenPath(directory);
  if (!existsSync(tokenPath) && existsSync(legacyTokenPath)) {
    const migrated = await readValidTokenFile(legacyTokenPath);
    if (migrated !== null) {
      writeFileAtomic(tokenPath, migrated, { mode: 0o600 });
    }
  }

  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(input.baseEnv ?? process.env)) {
    if (!REMOVED_ENVIRONMENT_KEYS.has(key.toUpperCase())) environment[key] = value;
  }
  stripWorkspaceCredentialEnv(environment);
  Object.assign(environment, {
    HOME: directory,
    USERPROFILE: directory,
    GEMINI_HOME: directory,
    ELECTRON_RUN_AS_NODE: "1",
  });
  let tempDirectory: string | undefined;
  if ((input.platform ?? process.platform) === "win32") {
    tempDirectory = resolve(input.tempDirectory ?? antigravityTempDir(input.baseDir ?? DATA_DIR, input.instanceId));
    await mkdir(tempDirectory, { recursive: true });
    setAntigravityTempEnvironment(environment, tempDirectory, "win32");
  }
  return {
    directory,
    tokenPath,
    legacyTokenPath,
    environment,
    ...(tempDirectory ? { tempDirectory } : {}),
  };
}

export async function antigravityProfileAuthenticated(profile: Pick<AntigravityProfile, "tokenPath"> & { legacyTokenPath?: string }): Promise<boolean> {
  if ((await readValidTokenFile(profile.tokenPath)) !== null) return true;
  if (profile.legacyTokenPath && (await readValidTokenFile(profile.legacyTokenPath)) !== null) return true;
  return false;
}

interface PendingRpc {
  resolve(value: any): void;
  reject(error: Error): void;
  timer?: ReturnType<typeof setTimeout>;
}

export class AntigravityAcpClient {
  readonly child: ChildProcess;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private buffer = "";
  private diagnosticBuffer = "";
  private initializationComplete = false;
  private startupOutputBytes = 0;
  private startupDiagnosticBytes = 0;
  private nativeStartupHint?: string;
  private closed = false;
  private stopping?: Promise<boolean>;
  private readonly onAuthorizationUrl?: (url: string) => void;
  readonly exited: Promise<void>;

  constructor(
    runtime: AntigravityRuntime,
    profile: Pick<AntigravityProfile, "directory" | "environment">,
    cwd: string,
    onAuthorizationUrl?: (url: string) => void,
  ) {
    this.onAuthorizationUrl = onAuthorizationUrl;
    this.child = spawnCli(
      runtime.executablePath,
      antigravityAcpArgs(profile),
      { cwd, env: profile.environment, stdio: ["pipe", "pipe", "pipe"] },
    );
    this.child.stdout!.setEncoding("utf8");
    this.child.stdout!.on("data", (chunk: string) => this.consume(chunk));
    this.child.stderr!.setEncoding("utf8");
    this.child.stderr!.on("data", (chunk: string) => this.consumeDiagnostics(chunk));
    this.child.once("error", (error) => this.failAll(error));
    this.exited = new Promise((resolveExit) => {
      this.child.once("close", (code, signal) => {
        this.noteStartupDiagnostic(this.diagnosticBuffer);
        this.diagnosticBuffer = "";
        if (!this.closed) this.failAll(new Error(
          `Antigravity ACP exited ${code ?? signal ?? "unexpectedly"}.${this.nativeStartupHint ? ` ${this.nativeStartupHint}` : ""}`,
        ));
        resolveExit();
      });
    });
  }

  private consume(chunk: string) {
    if (this.closed) return;
    if (!this.initializationComplete) this.startupOutputBytes += Buffer.byteLength(chunk);
    this.buffer += chunk;
    if (Buffer.byteLength(this.buffer) > MAX_PROTOCOL_LINE_BYTES) {
      this.failAll(new Error("Antigravity sent a protocol line that is too large."));
      this.close();
      return;
    }
    const { lines, rest } = takeLines(this.buffer);
    this.buffer = rest;
    for (const line of lines) {
      if (this.announceAuthorizationUrl(line)) continue;
      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof message?.id !== "number") continue;
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      this.pending.delete(message.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (message.error) {
        const error = new Error(message.error.message ?? "Antigravity ACP request failed.");
        Object.assign(error, { code: message.error.code, data: message.error.data });
        pending.reject(error);
      } else pending.resolve(message.result);
    }
  }

  private announceAuthorizationUrl(line: string): boolean {
    const raw = authorizationUrlFromLine(line);
    if (raw === null) return false;
    try {
      this.onAuthorizationUrl?.(parseAntigravityAuthorizationUrl(raw).authorizationUrl);
    } catch (error) {
      this.failAll(error instanceof Error ? error : new Error(String(error)));
    }
    return true;
  }

  private consumeDiagnostics(chunk: string) {
    if (!this.initializationComplete) this.startupDiagnosticBytes += Buffer.byteLength(chunk);
    const { lines, rest } = takeLines(this.diagnosticBuffer + chunk);
    this.diagnosticBuffer = rest.length > MAX_DIAGNOSTIC_LINE_CHARS ? "" : rest;
    for (const line of lines) {
      if (!this.announceAuthorizationUrl(line)) this.noteStartupDiagnostic(line);
    }
  }

  private noteStartupDiagnostic(line: string) {
    if (!this.initializationComplete) this.nativeStartupHint ??= startupHint(line);
  }

  private failAll(error: Error) {
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  request(method: string, params: unknown, timeoutMs = 30_000): Promise<any> {
    if (this.closed) return Promise.reject(new Error("Antigravity ACP is closed."));
    const id = this.nextId++;
    return new Promise((resolveRequest, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (method === "initialize") {
          this.noteStartupDiagnostic(this.diagnosticBuffer);
          reject(new Error(
            `Antigravity initialization timed out after ${Math.ceil(timeoutMs / 1_000)} seconds (${process.platform}-${process.arch}). ` +
            "The executable was found, but did not finish starting. " +
            (this.nativeStartupHint ? `${this.nativeStartupHint} ` : "") +
            `Startup output: ${this.startupOutputBytes} bytes; diagnostic output: ${this.startupDiagnosticBytes} bytes. ` +
            "Retry setup. If it still fails, share this error and your later.dog version; do not paste Google sign-in links or tokens.",
          ));
        } else reject(new Error(`${method} timed out.`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: resolveRequest, reject, timer });
      this.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async initialize(timeoutMs = STARTUP_TIMEOUT_MS): Promise<any> {
    const initialized = await this.request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "laterdog", version: "0.0.0" },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }, timeoutMs);
    this.initializationComplete = true;
    this.nativeStartupHint = undefined;
    return initialized;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error("Antigravity ACP was closed."));
    this.stopping = this.stopGracefully();
  }

  private async stopGracefully(): Promise<boolean> {
    try {
      this.child.stdin?.end();
    } catch {}
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.exited,
      new Promise<void>((resolveWait) => {
        timer = setTimeout(resolveWait, GRACEFUL_EXIT_MS);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
    return killCliTree(this.child);
  }

  async closeAndWait(timeoutMs = 12_000): Promise<boolean> {
    this.close();
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<boolean>((resolveWait) => {
      timer = setTimeout(() => resolveWait(false), timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([this.stopping!, timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }
}

export function parseAntigravityAuthorizationUrl(authorizationUrl: string): {
  authorizationUrl: string;
  redirectUri: string;
  state: string;
  mode: "oob" | "loopback";
} {
  if (authorizationUrl.length > 16_384 || /\s/u.test(authorizationUrl)) {
    throw new Error("Antigravity returned an invalid Google sign-in URL.");
  }
  const url = new URL(authorizationUrl);
  const state = url.searchParams.get("state");
  const redirectUri = url.searchParams.get("redirect_uri");
  if (
    url.origin !== "https://accounts.google.com" ||
    (url.pathname !== "/o/oauth2/auth" && url.pathname !== "/o/oauth2/v2/auth") ||
    url.username || url.password || url.hash ||
    url.searchParams.getAll("state").length !== 1 ||
    url.searchParams.getAll("redirect_uri").length !== 1 ||
    url.searchParams.getAll("response_type").length !== 1 ||
    url.searchParams.get("response_type") !== "code" ||
    !state || state.length > 512 || /\s/u.test(state) ||
    !redirectUri
  ) throw new Error("Antigravity returned an invalid Google sign-in URL.");
  if (redirectUri === OOB_REDIRECT_URI) {
    return { authorizationUrl, redirectUri, state, mode: "oob" };
  }
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/u.test(redirectUri)) {
    throw new Error("Antigravity returned an invalid Google sign-in URL.");
  }
  const redirect = new URL(redirectUri);
  if (Number(redirect.port) < 1024 || Number(redirect.port) > 65535) {
    throw new Error("Antigravity returned an invalid Google sign-in URL.");
  }
  return { authorizationUrl, redirectUri, state, mode: "loopback" };
}

export function validateAntigravityCallbackUrl(
  pending: { redirectUri: string; state: string },
  callbackUrl: string,
): URL {
  if (callbackUrl.length > 16_384) throw new Error("The sign-in response URL is too long.");
  let callback: URL;
  try { callback = new URL(callbackUrl); }
  catch { throw new Error("Paste the complete redirect URL from Google."); }
  const expected = new URL(pending.redirectUri);
  const states = callback.searchParams.getAll("state");
  const codes = callback.searchParams.getAll("code");
  const errors = callback.searchParams.getAll("error");
  const issuers = callback.searchParams.getAll("iss");
  const isOob = pending.redirectUri === OOB_REDIRECT_URI;
  const validHost = isOob
    ? callback.protocol === "https:" && callback.origin === expected.origin && callback.pathname === expected.pathname
    : callback.protocol === "http:" && callback.hostname === "127.0.0.1" && callback.origin === expected.origin && callback.pathname === expected.pathname;
  if (
    !validHost ||
    callback.username || callback.password || callback.hash ||
    states.length !== 1 || states[0] !== pending.state ||
    !((codes.length === 1 && codes[0] && errors.length === 0) ||
      (errors.length === 1 && errors[0] && codes.length === 0)) ||
    issuers.length > 1 || (issuers.length === 1 && issuers[0] !== "https://accounts.google.com")
  ) throw new Error("This redirect URL does not belong to the current sign-in.");
  return callback;
}

export function validateAntigravityCallbackInput(
  pending: { redirectUri: string; state: string; mode?: "oob" | "loopback" },
  rawInput: string,
): string {
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > 16_384 || /[\r\n\0]/u.test(trimmed)) {
    throw new Error("Paste the authorization code or redirect URL from Google.");
  }
  const mode = pending.mode ?? (pending.redirectUri === OOB_REDIRECT_URI ? "oob" : "loopback");
  if (mode === "loopback") {
    return validateAntigravityCallbackUrl(pending, trimmed).toString();
  }
  if (/^https?:\/\//iu.test(trimmed)) {
    const callback = validateAntigravityCallbackUrl(pending, trimmed);
    if (callback.searchParams.get("error")) {
      throw new Error("Google sign-in was cancelled or denied.");
    }
    return callback.toString();
  }
  if (/\s/u.test(trimmed) || trimmed.length < 8 || trimmed.length > 4_096 || !/^[\x21-\x7e]+$/u.test(trimmed)) {
    throw new Error("Paste the authorization code or complete redirect URL from Google.");
  }
  return trimmed;
}

export function forwardAntigravityCallback(callback: URL): Promise<void> {
  return new Promise((resolveForward, reject) => {
    const req = httpRequest({
      protocol: "http:",
      hostname: "127.0.0.1",
      port: callback.port,
      path: `${callback.pathname}${callback.search}`,
      method: "GET",
      agent: false,
      timeout: 10_000,
    }, (response) => {
      response.resume();
      response.once("end", () => {
        const status = response.statusCode ?? 0;
        if (status >= 200 && status < 300) resolveForward();
        else reject(new Error("Could not deliver the Google sign-in response."));
      });
      response.once("error", reject);
    });
    req.once("timeout", () => req.destroy(new Error("The Google sign-in response timed out.")));
    req.once("error", reject);
    req.end();
  });
}

function modelOptions(value: unknown): ModelCatalog["options"] {
  if (!Array.isArray(value)) return [];
  const result: ModelCatalog["options"] = [];
  const seen = new Set<string>();
  const visit = (entry: any) => {
    if (Array.isArray(entry?.options)) return entry.options.forEach(visit);
    const id = typeof entry?.value === "string" ? entry.value : "";
    if (!id || seen.has(id)) return;
    seen.add(id);
    result.push({ id, label: typeof entry?.name === "string" && entry.name.trim() ? entry.name.trim() : id });
  };
  value.forEach(visit);
  return result;
}

export function catalogFromAntigravityConfigOptions(
  configOptions: unknown,
  fallbackDefault: string,
): ModelCatalog | null {
  const model = Array.isArray(configOptions)
    ? configOptions.find((option: any) => option?.id === "model" && option?.type === "select")
    : null;
  const options = modelOptions(model?.options);
  if (!options.length) return null;
  const current = typeof model?.currentValue === "string" ? model.currentValue : "";
  return { default: options.some((option) => option.id === fallbackDefault) ? fallbackDefault : current || options[0]!.id, options };
}

export async function probeAntigravityModels(input: {
  runtime: AntigravityRuntime;
  profile: AntigravityProfile;
  cwd?: string;
  fallbackDefault: string;
  timeoutMs?: number;
}): Promise<ModelCatalog> {
  const deadline = Date.now() + (input.timeoutMs ?? STARTUP_TIMEOUT_MS);
  const remaining = () => {
    const milliseconds = deadline - Date.now();
    if (milliseconds <= 0) throw new Error("Antigravity model discovery timed out.");
    return milliseconds;
  };
  const client = new AntigravityAcpClient(input.runtime, input.profile, input.cwd ?? input.profile.directory);
  try {
    await client.initialize(remaining());
    const session = await client.request(
      "session/new",
      { cwd: input.cwd ?? input.profile.directory, mcpServers: [] },
      remaining(),
    );
    const catalog = catalogFromAntigravityConfigOptions(session?.configOptions, input.fallbackDefault);
    if (!catalog) throw new Error("Antigravity did not return a model catalog for this Google account.");
    return catalog;
  } finally {
    client.close();
  }
}

export function isValidAntigravityInitializeResult(
  initialized: any,
  expectedVersion: string,
): boolean {
  if (!initialized || initialized.protocolVersion !== 1) return false;
  const name = initialized.agentInfo?.name;
  if (typeof name !== "string" || !ACCEPTED_AGENT_NAMES.has(name)) return false;
  const actualVersion = initialized.agentInfo?.version;
  if (typeof actualVersion !== "string") return false;
  const normalizedActual = actualVersion.replace(/^agy_acp_server_/u, "").trim();
  const normalizedExpected = expectedVersion.replace(/^agy_acp_server_/u, "").trim();
  if (actualVersion !== expectedVersion && normalizedActual !== normalizedExpected && !normalizedActual.startsWith(`${normalizedExpected}-`)) {
    return false;
  }
  const advertised = (value: unknown) => value === true
    || (typeof value === "object" && value !== null && !Array.isArray(value));
  if (
    initialized.agentCapabilities?.loadSession !== true ||
    !advertised(initialized.agentCapabilities?.sessionCapabilities?.resume) ||
    !advertised(initialized.agentCapabilities?.auth?.logout)
  ) {
    return false;
  }
  if (!Array.isArray(initialized.authMethods) || !initialized.authMethods.some((method: any) => method?.id === "oauth-personal")) {
    return false;
  }
  return true;
}

export async function validateAntigravityRuntime(runtime: AntigravityRuntime, expectedVersion: string): Promise<void> {
  const profileDirectory = await mkdtemp(join(tmpdir(), "laterdog-antigravity-verify-"));
  let client: AntigravityAcpClient | undefined;
  let tempDirectory: string | undefined;
  let failed = false;
  let failure: unknown;
  try {
    const profile = await prepareAntigravityProfile({
      instanceId: `verify-${randomUUID()}`,
      runtime,
      profileDirectory,
      tempDirectory: antigravityTempDir(DATA_DIR, VERIFICATION_TEMP_KEY),
    });
    tempDirectory = profile.tempDirectory;
    client = new AntigravityAcpClient(runtime, profile, profileDirectory);
    const initialized = await client.initialize();
    if (!isValidAntigravityInitializeResult(initialized, expectedVersion)) {
      throw new Error("The download did not identify as the expected Google Antigravity ACP release.");
    }
  } catch (error) {
    failed = true;
    failure = error;
  }
  let stopped = !client;
  try {
    if (client) {
      stopped = await client.closeAndWait();
      if (!stopped) throw new Error("Antigravity did not shut down after runtime verification.");
    }
  } catch (error) {
    if (!failed) {
      failed = true;
      failure = error;
    }
  }
  if (stopped) {
    await rm(profileDirectory, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 })
      .catch((error) => {
        console.warn(`antigravity: could not remove verification files ${profileDirectory}: ${error instanceof Error ? error.message : String(error)}`);
      });
    if (tempDirectory) {
      await sweepAntigravityTemp(VERIFICATION_TEMP_KEY).catch((error) => {
        console.warn(`antigravity: could not clear verification files: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }
  if (failed) throw failure;
}

export interface AntigravityAuthStart {
  phase: "waiting" | "succeeded";
  flowId: string | null;
  authorizationUrl: string | null;
  expiresAt: string | null;
}

interface AuthFlow {
  id: string;
  child: ChildProcess;
  profile: AntigravityProfile;
  completed: Promise<void>;
  pending: { redirectUri: string; state: string; mode: "oob" | "loopback" };
  expiresAt: number;
  close: () => void;
}

export class AntigravityAuthController {
  private flow: AuthFlow | null = null;

  async start(runtime: AntigravityRuntime, profile: AntigravityProfile): Promise<AntigravityAuthStart> {
    this.cancel();
    let foundUrl!: (value: ReturnType<typeof parseAntigravityAuthorizationUrl>) => void;
    let failUrl!: (error: Error) => void;
    let urlSettled = false;
    const urlPromise = new Promise<ReturnType<typeof parseAntigravityAuthorizationUrl>>((resolveUrl, reject) => {
      foundUrl = (value) => {
        if (urlSettled) return;
        urlSettled = true;
        resolveUrl(value);
      };
      failUrl = (error) => {
        if (urlSettled) return;
        urlSettled = true;
        reject(error);
      };
    });

    const child = spawnCli(
      runtime.executablePath,
      antigravityLoginArgs(profile),
      { cwd: profile.directory, env: profile.environment, stdio: ["pipe", "pipe", "pipe"] },
    );
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      try { child.stdin?.end(); } catch {}
      void killCliTree(child);
    };

    let stdoutBuffer = "";
    let stderrBuffer = "";
    let diagnosticHint: string | undefined;
    const consumeLines = (chunk: string, kind: "stdout" | "stderr") => {
      const next = takeLines((kind === "stdout" ? stdoutBuffer : stderrBuffer) + chunk);
      const rest = next.rest.length > MAX_DIAGNOSTIC_LINE_CHARS ? "" : next.rest;
      if (kind === "stdout") stdoutBuffer = rest;
      else stderrBuffer = rest;
      for (const line of next.lines) {
        const raw = authorizationUrlFromLine(line);
        if (raw !== null) {
          try { foundUrl(parseAntigravityAuthorizationUrl(raw)); }
          catch (error) { failUrl(error instanceof Error ? error : new Error(String(error))); }
          continue;
        }
        diagnosticHint ??= startupHint(line);
      }
    };

    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => consumeLines(chunk, "stdout"));
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => consumeLines(chunk, "stderr"));

    const completed = new Promise<void>((resolveDone, rejectDone) => {
      const authTimer = setTimeout(() => {
        close();
        rejectDone(new Error("Google sign-in timed out. Start again."));
      }, AUTH_TIMEOUT_MS);
      authTimer.unref?.();
      child.once("error", (error) => {
        clearTimeout(authTimer);
        failUrl(error);
        rejectDone(error);
      });
      child.once("close", (code, signal) => {
        clearTimeout(authTimer);
        consumeLines("\n", "stdout");
        consumeLines("\n", "stderr");
        if (code === 0) {
          resolveDone();
          return;
        }
        const error = new Error(
          `Antigravity sign-in exited ${code ?? signal ?? "unexpectedly"}.${diagnosticHint ? ` ${diagnosticHint}` : ""}`,
        );
        failUrl(error);
        rejectDone(error);
      });
    });

    try {
      let startupTimer: ReturnType<typeof setTimeout> | undefined;
      const startupTimeout = new Promise<never>((_resolve, reject) => {
        startupTimer = setTimeout(() => reject(new Error("Google sign-in did not start in time.")), STARTUP_TIMEOUT_MS);
        startupTimer.unref?.();
      });
      const outcome = await Promise.race([
        urlPromise.then((request) => ({ kind: "url" as const, request })),
        completed.then(() => ({ kind: "done" as const })),
        startupTimeout,
      ]).finally(() => {
        if (startupTimer) clearTimeout(startupTimer);
      });
      if (outcome.kind === "done") {
        close();
        if (!(await antigravityProfileAuthenticated(profile))) {
          throw new Error("Antigravity sign-in finished without saving a Google token.");
        }
        return { phase: "succeeded", flowId: null, authorizationUrl: null, expiresAt: null };
      }
      const flow: AuthFlow = {
        id: randomUUID(),
        child,
        profile,
        completed,
        pending: { redirectUri: outcome.request.redirectUri, state: outcome.request.state, mode: outcome.request.mode },
        expiresAt: Date.now() + AUTH_TIMEOUT_MS,
        close,
      };
      this.flow = flow;
      void completed.finally(() => {
        if (this.flow === flow) this.flow = null;
        close();
      }).catch(() => {});
      return {
        phase: "waiting",
        flowId: flow.id,
        authorizationUrl: outcome.request.authorizationUrl,
        expiresAt: new Date(flow.expiresAt).toISOString(),
      };
    } catch (error) {
      close();
      void completed.catch(() => {});
      throw error;
    }
  }

  async complete(flowId: string, callbackUrl: string): Promise<void> {
    const flow = this.flow;
    if (!flow || flow.id !== flowId || Date.now() >= flow.expiresAt) {
      throw new Error("This Google sign-in is no longer active. Start again.");
    }
    const validated = validateAntigravityCallbackInput(flow.pending, callbackUrl);
    if (flow.pending.mode === "loopback") {
      await forwardAntigravityCallback(new URL(validated));
    } else {
      flow.child.stdin!.write(`${validated}\n`);
      flow.child.stdin!.end();
    }
    await flow.completed;
    if (!(await antigravityProfileAuthenticated(flow.profile))) {
      throw new Error("Google sign-in did not save a usable Antigravity token. Start again.");
    }
  }

  cancel(): void {
    this.flow?.close();
    this.flow = null;
  }
}
