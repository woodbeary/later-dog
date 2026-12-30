import type { GuestDriverRuntime } from "./guest-cli-runtime.ts";
import { createHash, randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { coldStart, type ColdStartReads } from "./cold-start-glance.ts";
import { writeFileAtomic } from "../atomic.ts";
import { killCliTree, registerTreeStopper } from "../procs.ts";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { EventEmitter } from "node:events";
import type { EngineFileRoot } from "./engine-files.ts";
import { claudeRenewer, type ClaudeRenewal } from "./engine-renewal.ts";
import { SignInNeededError } from "./sign-in-needed.ts";
import { CLAUDE_LEND_MIN_LEFT_MS, claudeSignInRefresh, plainEnvironment } from "./claude-sign-in-refresh.ts";
import { claudeSignInAgainMessage } from "./claude-refresh-lock.ts";
import { EngineProcess, RemoteSession, type EngineLink, type PushedFile, type RemoteLaunch, type StdioSpec } from "./engine-remote.ts";
import { ENGINE_WAIT_NOTICE_MS, watchEngineOpening, type EngineWait } from "./engine-waiting.ts";
import { claudeProjectSlug, claudeSessionWorkspace, physicalClaudePath } from "./claude-project.ts";
import { placedThreads, type PlacedThreads } from "./placed-threads.ts";
import { ATTACHMENTS_DIR } from "../attachments.ts";
import { CLAUDE_FAMILY_MODEL_ENV, CLAUDE_STANDARD_WINDOW_SWITCH } from "./claude-launch.ts";

export const REMOTE_ENGINE_BASE = "/home/dog/.laterdog-engine";
const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|::1)$/i;
const REMOTE_CLAUDE_ENV = new Set([
  "LANG", "LANGUAGE", "TERM", "TZ", "NO_COLOR", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "LC_COLLATE", "LC_TIME", "LC_NUMERIC", "LC_MONETARY",
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL",
  "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_SCOPES", "CLAUDE_CODE_SUBAGENT_MODEL", "CLAUDE_CODE_PROMPT_CACHE_TTL",
  "CLAUDE_CODE_SILENT_TURN_REMINDER", "CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  "CLAUDE_CODE_DISABLE_AUTO_MEMORY",
  CLAUDE_STANDARD_WINDOW_SWITCH, ...Object.values(CLAUDE_FAMILY_MODEL_ENV),
  "DISABLE_TELEMETRY", "DISABLE_ERROR_REPORTING", "DISABLE_NON_ESSENTIAL_MODEL_CALLS",
]);
const HOME_ONLY_CLAUDE_AUTH = [
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
] as const;

function remoteClaudeEnvironment(env: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] =>
    typeof entry[1] === "string" && REMOTE_CLAUDE_ENV.has(entry[0])));
}

export const REMOTE_ENGINES_FILE = "remote-engines.json";

export interface RemoteEngineChoice { botId: string; computer: boolean; fromEnvironment: boolean; required?: boolean }

const environmentBots = (env: NodeJS.ProcessEnv) => new Set((env.LATERDOG_REMOTE_ENGINE_BOTS ?? "").split(",").map((id) => id.trim()).filter(Boolean));
const botIds = (value: unknown): string[] => Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && id.length > 0) : [];

function placementSettings(dataDir: string, forWrite = false): Record<string, unknown> {
  try {
    const saved: unknown = JSON.parse(readFileSync(join(dataDir, REMOTE_ENGINES_FILE), "utf8"));
    if (saved && typeof saved === "object" && !Array.isArray(saved)) return saved as Record<string, unknown>;
    throw new Error("Invalid engine placement settings");
  } catch (error) {
    if (forWrite && (error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("The saved engine placement could not be read, so it was left unchanged.");
    return {};
  }
}

function savePlacementSettings(dataDir: string, settings: Record<string, unknown>): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileAtomic(join(dataDir, REMOTE_ENGINES_FILE), `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
}

export function remoteEngineBots(dataDir: string, env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set([...environmentBots(env), ...botIds(placementSettings(dataDir).bots)]);
}

export const CLOUD_HOME_ENGINES_STAY_OFF = "Once a cloud home runs its dogs' engines on computers they stay there, never on the home, so no dog can reach the home's sign-ins, its programs or another dog's files there.";

export class PlacementRefused extends Error {}

const cloudHome = (env: NodeJS.ProcessEnv) => env.LATERDOG_CLOUD_ROLE === "home";

export function remoteEngineDefault(dataDir: string): boolean {
  return placementSettings(dataDir).placement === "computer";
}

export function setRemoteEngineDefault(dataDir: string, computer: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!computer && cloudHome(env) && placementSettings(dataDir, true).placement === "computer") throw new PlacementRefused(CLOUD_HOME_ENGINES_STAY_OFF);
  savePlacementSettings(dataDir, { ...placementSettings(dataDir, true), placement: computer ? "computer" : "home" });
  return computer;
}

export function remoteEngineChoice(dataDir: string, botId: string, env: NodeJS.ProcessEnv = process.env): RemoteEngineChoice {
  const saved = placementSettings(dataDir, cloudHome(env));
  const fromEnvironment = environmentBots(env).has(botId);
  if (cloudHome(env) && saved.placement === "computer") return { botId, computer: true, fromEnvironment, required: true };
  const computer = fromEnvironment || botIds(saved.bots).includes(botId) || (saved.placement === "computer" && !botIds(saved.homeBots).includes(botId));
  return { botId, computer, fromEnvironment };
}

export function setRemoteEngineBot(dataDir: string, botId: string, computer: boolean, env: NodeJS.ProcessEnv = process.env): RemoteEngineChoice {
  const saved = placementSettings(dataDir, true);
  const bots = botIds(saved.bots).filter(id => id !== botId);
  const homeBots = botIds(saved.homeBots).filter(id => id !== botId);
  (computer ? bots : homeBots).push(botId);
  savePlacementSettings(dataDir, { ...saved, bots, ...(homeBots.length || saved.homeBots ? { homeBots } : {}) });
  return remoteEngineChoice(dataDir, botId, env);
}

export const ENGINE_PLACEMENT_LOG = "engine-placement.log";
const ENGINE_PLACEMENT_LOG_MAX_BYTES = 256 * 1024;

export function notePlacement(dataDir: string, line: string, now = new Date()): void {
  const text = `${now.toISOString()} ${line}`;
  console.log(text);
  const file = join(dataDir, ENGINE_PLACEMENT_LOG);
  try {
    let kept = "";
    try { if (statSync(file).size > ENGINE_PLACEMENT_LOG_MAX_BYTES) kept = readFileSync(file, "utf8").slice(-ENGINE_PLACEMENT_LOG_MAX_BYTES / 2).replace(/^[^\n]*\n/, ""); } catch {}
    if (kept) writeFileSync(file, kept, { mode: 0o600 });
    appendFileSync(file, `${text}\n`, { mode: 0o600 });
  } catch {}
}

export function recordEngineTurn(dataDir: string, driver: string, account: string, turn: { botId?: string; threadId: string; sourceMessageId?: string }, turnId: string, placement: "home" | "computer"): void {
  if (process.env.LATERDOG_CLOUD_ROLE !== "home") return;
  notePlacement(dataDir, "[engine-dispatch] " + JSON.stringify({ driver, account, botId: turn.botId, threadId: turn.threadId, messageId: turn.sourceMessageId, turnId, placement }));
}

export function acceptedEnginePlacement(process: unknown): "home" | "computer" {
  return process instanceof EngineProcess && process.placement !== "home" ? "computer" : "home";
}

export { claudeProjectSlug };

export function commandOnPath(command: string, path: string | undefined): string | null {
  if (isAbsolute(command)) return command;
  if (command.includes("/")) return null;
  for (const dir of (path ?? "").split(":")) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, command);
    try { if (statSync(candidate).isFile()) return candidate; } catch {}
  }
  return null;
}

export function engineCliPackage(resolvedCommand: string, path: string | undefined, packageName: string): { name: string; version: string } | null {
  const found = commandOnPath(resolvedCommand, path);
  if (!found) return null;
  let at: string;
  try { at = realpathSync(found); } catch { return null; }
  for (let dir = dirname(at); dir !== dirname(dir); dir = dirname(dir)) {
    const file = join(dir, "package.json");
    if (!existsSync(file)) continue;
    try {
      const pkg = JSON.parse(readFileSync(file, "utf8")) as { name?: string; version?: string };
      if (pkg.name === packageName && typeof pkg.version === "string" && /^[\w.+-]+$/.test(pkg.version)) return { name: pkg.name, version: pkg.version };
    } catch {}
    return null;
  }
  return null;
}

export async function lendableClaudeSignIn(instanceId: string, cliCommand: string, env: NodeJS.ProcessEnv, account?: string): Promise<void> {
  const outcome = await claudeSignInRefresh.ensure(instanceId, { command: cliCommand, env: plainEnvironment(env) });
  if (outcome === "signed-out") throw new SignInNeededError(instanceId, `${claudeSignInAgainMessage(account)} No prompt was sent.`);
}

export function scopedClaudeCredential(text: string, now = Date.now(), minLeftMs = CLAUDE_LEND_MIN_LEFT_MS): Buffer | null {
  try {
    const parsed = JSON.parse(text) as { claudeAiOauth?: Record<string, unknown> };
    const oauth = parsed.claudeAiOauth;
    if (!oauth || typeof oauth.accessToken !== "string" || !oauth.accessToken || typeof oauth.expiresAt !== "number" || !Number.isFinite(oauth.expiresAt) || oauth.expiresAt < now + minLeftMs) return null;
    const { accessToken, expiresAt, scopes, subscriptionType, rateLimitTier } = oauth;
    return Buffer.from(JSON.stringify({ claudeAiOauth: {
      accessToken, expiresAt,
      ...(Array.isArray(scopes) && scopes.every(scope => typeof scope === "string") ? { scopes } : {}),
      ...(typeof subscriptionType === "string" ? { subscriptionType } : {}),
      ...(typeof rateLimitTier === "string" ? { rateLimitTier } : {}),
    } }));
  } catch { return null; }
}

const within = (parent: string, child: string) => { const rel = relative(parent, child); return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)); };

export interface ClaudePlacement {
  botId: string;
  botFolder?: boolean;
  threadId: string;
  sessionId: string;
  cliCommand: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  managed: boolean;
  required?: boolean;
  textOnly?: boolean;
  dataDir: string;
  proxyPath: string;
  now?: number;
  remoteBase?: string;
  freshWhenMissing?: boolean;
}

export interface PlacedEnginePlan { threadId: string; launch: RemoteLaunch; cli: { name: string; version: string }; stagingDir: string; mkdirs: string[]; guestRuntime?: { kind: "node" } | { kind: "acp"; cli: GuestDriverRuntime }; renewal?: ClaudeRenewal | null }

export type ClaudeRemotePlan = PlacedEnginePlan;

export function planClaudeRemote(input: ClaudePlacement): { plan: ClaudeRemotePlan } | { stay: string } {
  if (input.managed) return { stay: "managed account" };
  const args = [...input.args];
  const at = (flag: string) => { const index = args.indexOf(flag); return index >= 0 && index + 1 < args.length ? index + 1 : -1; };
  const settingsIndex = at("--settings");
  const settings = settingsIndex < 0 ? null : JSON.parse(readFileSync(args[settingsIndex], "utf8")) as Record<string, unknown>;
  const settingsEnv = settings?.env && typeof settings.env === "object" && !Array.isArray(settings.env) ? settings.env as Record<string, unknown> : {};
  const remoteEnv = remoteClaudeEnvironment(input.env);
  const remoteSettingsEnv = remoteClaudeEnvironment(settingsEnv);
  const account = { ...remoteEnv, ...remoteSettingsEnv };
  for (const source of [input.env, settingsEnv]) {
    const base = source.ANTHROPIC_BASE_URL;
    if (typeof base === "string" && base) { try { if (LOOPBACK.test(new URL(base).hostname)) return { stay: "account reached through the home" }; } catch { return { stay: "unreadable account address" }; } }
    if (HOME_ONLY_CLAUDE_AUTH.some(key => source[key] && source[key] !== "0")) return { stay: "account requires the home's credential provider" };
  }
  if (settings?.apiKeyHelper) return { stay: "account requires the home's credential provider" };
  const cli = engineCliPackage(input.cliCommand, input.env.PATH ?? process.env.PATH, "@anthropic-ai/claude-code");
  if (!cli) return { stay: "Claude CLI is not an npm install" };
  const home = input.env.HOME || homedir();
  const configDir = resolve(input.env.CLAUDE_CONFIG_DIR || join(home, ".claude"));
  const logical = resolve(input.cwd);
  const workspace = claudeSessionWorkspace(logical, configDir, input.sessionId);
  if (input.required && args.includes("--resume") && !workspace.source) {
    if (!input.freshWhenMissing) return { stay: "the saved Claude session is missing from its selected account and working folder" };
    args[args.indexOf("--resume")] = "--session-id";
  }
  const cwd = workspace.source ?? workspace.physical;
  const physicalConfig = physicalClaudePath(configDir);
  if (logical === resolve(home) || logical === resolve(input.dataDir) || within(logical, configDir) || within(configDir, logical) ||
      workspace.physical === "/" || workspace.physical === physicalClaudePath(resolve(home)) || workspace.physical === physicalClaudePath(resolve(input.dataDir)) ||
      within(workspace.physical, physicalConfig) || within(physicalConfig, workspace.physical)) return { stay: "working folder cannot be mirrored" };
  let credential: Buffer | null = null;
  const credentialFile = join(configDir, ".credentials.json");
  if (!account.ANTHROPIC_API_KEY && !account.ANTHROPIC_AUTH_TOKEN && !account.CLAUDE_CODE_OAUTH_TOKEN) {
    try { credential = scopedClaudeCredential(readFileSync(credentialFile, "utf8"), input.now); } catch {}
    if (!credential) return { stay: "no current sign-in to lend" };
  }

  const remoteBase = input.remoteBase ?? REMOTE_ENGINE_BASE;
  const runId = randomUUID().replace(/-/g, "").slice(0, 16);
  const threadKey = createHash("sha256").update(`${input.botId}\0${input.threadId}`).digest("hex").slice(0, 24);
  const stagingDir = join(input.dataDir, "engine-launch", runId);
  mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  const socketPath = `${remoteBase}/run/${runId}.sock`;
  const proxy = (...rest: string[]) => ["node", input.proxyPath, ...rest];

  const mcp: Record<string, StdioSpec> = {};
  const hooks: string[] = [];
  const mcpIndex = at("--mcp-config");
  if (mcpIndex >= 0) {
    const servers = (JSON.parse(readFileSync(args[mcpIndex], "utf8")) as { mcpServers?: Record<string, Record<string, unknown>> }).mcpServers ?? {};
    const rewritten: Record<string, unknown> = {};
    for (const [name, server] of Object.entries(servers)) {
      const spec = stdioSpecFor(server);
      if (!spec) return { stay: `MCP server ${name} cannot be carried` };
      mcp[name] = spec;
      const [command, ...rest] = proxy("mcp", socketPath, name);
      rewritten[name] = { command, args: rest, ...(server.alwaysLoad === true ? { alwaysLoad: true } : {}) };
    }
    const target = join(stagingDir, "mcp.json");
    writeFileSync(target, JSON.stringify({ mcpServers: rewritten }), { mode: 0o600 });
    args[mcpIndex] = target;
  }
  if (settings) {
    if (settings.env !== undefined) settings.env = remoteSettingsEnv;
    const events = settings.hooks as Record<string, Array<{ matcher?: string; hooks?: Array<Record<string, unknown>> }>> | undefined;
    for (const entries of Object.values(events ?? {})) for (const entry of entries ?? []) for (const hook of entry.hooks ?? []) {
      if (hook.type !== "command" || typeof hook.command !== "string") continue;
      let index = hooks.indexOf(hook.command);
      if (index < 0) { index = hooks.length; hooks.push(hook.command); }
      hook.command = proxy("hook", String(index)).join(" ");
      hook.timeout = Math.max(Number(hook.timeout) || 5, 30);
    }
    const target = join(stagingDir, "settings.json");
    writeFileSync(target, JSON.stringify(settings), { mode: 0o600 });
    args[settingsIndex] = target;
  }
  for (let index = 0; index < args.length; index++) {
    const value = args[index];
    if (index === mcpIndex || index === settingsIndex || !isAbsolute(value) || within(stagingDir, value)) continue;
    try { if (!statSync(value).isFile()) continue; } catch { continue; }
    const target = join(stagingDir, `arg-${index}-${value.split("/").pop()}`);
    copyFileSync(value, target);
    args[index] = target;
  }

  const slug = claudeProjectSlug(cwd);
  const sessionDir = join(configDir, "projects", slug);
  const roots: EngineFileRoot[] = [
    { id: "workspace", path: cwd, writable: !input.textOnly, streamedTree: input.required && !input.textOnly, ...(input.textOnly ? { files: [] } : {}) },
    { id: "session", path: sessionDir, writable: true, transcript: true, files: [`${input.sessionId}.jsonl`] },
    { id: "session-extra", path: join(sessionDir, input.sessionId), writable: true },
    { id: "file-history", path: join(configDir, "file-history", input.sessionId), writable: true },
    { id: "account", path: configDir, writable: false, files: [".claude.json"] },
    { id: "launch", path: stagingDir, writable: false },
  ];
  if (credential) roots.push({ id: "credential", path: configDir, writable: false, pushOnly: true, files: [".credentials.json"] });
  const botFolder = !input.textOnly && botFolderRoot(input.dataDir, input.botId, cwd, configDir, stagingDir, input.botFolder === true);
  if (botFolder) roots.push(botFolder);
  const pushes = credential ? (): PushedFile[] => {
    let bytes: Buffer | null = null;
    try { bytes = scopedClaudeCredential(readFileSync(credentialFile, "utf8"), Date.now(), 0); } catch {}
    return bytes ? [{ root: "credential", path: ".credentials.json", bytes, mode: 0o600 }] : [];
  } : undefined;

  const cliDir = `${remoteBase}/cli/claude-code-${cli.version}`;
  Object.assign(remoteEnv, { CLAUDE_CONFIG_DIR: configDir, HOME: "/home/dog", PATH: `${cliDir}/node_modules/.bin:/home/dog/.local/bin:/home/dog/.npm-global/bin:/usr/local/bin:/usr/bin:/bin` });
  const hookEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.env)) if (value !== undefined) hookEnv[key] = value;

  const launch: RemoteLaunch = {
    cli: `${cliDir}/node_modules/.bin/claude`,
    args, cwd, env: remoteEnv, roots: input.textOnly ? roots.filter(root => ["workspace", "account", "credential", "launch"].includes(root.id)) : roots,
    outputIds: input.textOnly ? [] : ["workspace", "session", "session-extra", "file-history"],
    pushes, mcp, hooks, hookEnv, socketPath, requireCompleteCheckpoint: input.required,
    stateFile: `${remoteBase}/state/${threadKey}.json`,
    lockFile: `${remoteBase}/locks/${threadKey}.lock`,
  };
  const renewal = credential ? { command: input.cliCommand, env: hookEnv } : null;
  return { plan: { threadId: input.threadId, launch, cli, stagingDir, mkdirs: [...new Set([cwd, ...launch.roots.map(root => root.path)])], renewal } };
}

export const BOT_FOLDER_FILE_BYTES = 8 * 1024 * 1024;
export const BOT_FOLDER_TOTAL_BYTES = 64 * 1024 * 1024;

const botFolderPath = (dataDir: string, botId: string) => /^[A-Za-z0-9_-]{1,128}$/.test(botId) ? join(resolve(dataDir), "workspaces", botId) : null;

export async function botFolderPresent(dataDir: string, botId: string, reads: ColdStartReads = coldStart.full): Promise<boolean> {
  const path = botFolderPath(dataDir, botId);
  if (!path) return false;
  return reads.folder(path);
}

export function botFolderRoot(dataDir: string, botId: string, cwd: string, configDir: string, stagingDir: string, present: boolean): EngineFileRoot | null {
  const path = botFolderPath(dataDir, botId);
  if (!path || !present) return null;
  if (within(cwd, path) || within(path, configDir) || within(configDir, path) || within(path, stagingDir)) return null;
  const exclude = within(path, cwd) ? [relative(path, cwd)] : [];
  return { id: "bot", path, writable: false, readOnly: true, bounded: { fileBytes: BOT_FOLDER_FILE_BYTES, totalBytes: BOT_FOLDER_TOTAL_BYTES, exclude } };
}

function stdioSpecFor(server: Record<string, unknown>): StdioSpec | null {
  if (typeof server.command === "string" && server.command) {
    return { command: server.command, args: Array.isArray(server.args) ? server.args.map(String) : [], env: server.env && typeof server.env === "object" ? server.env as Record<string, string> : undefined };
  }
  return null;
}

export interface EngineOpener { proxyPath: string; guestProvider?: { entry: string; proxy: string }; remoteBase?: string; openBudgetMs?: number; open(botId: string, plan: ClaudeRemotePlan, signal?: AbortSignal): Promise<EngineLink> }
let opener: EngineOpener | null = null;
export function setEngineOpener(value: EngineOpener | null): void { opener = value; }
export function engineOpener(): EngineOpener | null { return opener; }

export const DEFAULT_ENGINE_OPEN_BUDGET_MS = 15 * 60_000;

export function deferredLink(open: Promise<EngineLink>, budgetMs = DEFAULT_ENGINE_OPEN_BUDGET_MS, cancel?: () => void): EngineLink {
  const link = new EventEmitter() as EngineLink;
  link.opening = true;
  let real: EngineLink | null = null;
  let closed = false;
  const queued: string[] = [];
  const fail = (why: string) => {
    if (closed) return;
    closed = true;
    clearTimeout(budget);
    cancel?.();
    link.emit("diagnostic", why);
    link.emit("close", why);
  };
  const budget = setTimeout(() => fail(`The cloud computer did not wake and get ready within ${Math.ceil(budgetMs / 60_000)} minutes.`), budgetMs);
  budget.unref?.();
  open.then((ready) => {
    if (closed) { ready.close(); return; }
    clearTimeout(budget);
    real = ready;
    link.opening = false;
    ready.on("line", (line) => link.emit("line", line));
    ready.on("diagnostic", (text) => link.emit("diagnostic", text));
    ready.on("close", (why) => { if (closed) return; closed = true; link.emit("close", why); });
    link.emit("open");
    for (const line of queued.splice(0)) if (!closed) ready.send(line);
  }, (error: unknown) => fail(error instanceof Error ? error.message : String(error)));
  link.send = (line) => { if (real) real.send(line); else if (!closed) queued.push(line); };
  link.close = () => {
    if (real) { real.close(); return; }
    if (closed) return;
    closed = true;
    clearTimeout(budget);
    cancel?.();
    link.emit("close", "closed before the computer was ready");
  };
  return link;
}

export interface PlacedEngineOptions {
  openBudgetMs?: number;
  onWaiting?: (wait: EngineWait) => void;
  waitNoticeMs?: number;
  placed?: PlacedThreads;
  onNotice?: (message: string) => void;
}

export function spawnPlacedEngine(plan: ClaudeRemotePlan, openLink: (plan: ClaudeRemotePlan, signal: AbortSignal) => Promise<EngineLink>, local: (() => ChildProcess) | undefined,
  onPlaced?: (where: "computer" | "home", why?: string, steps?: string) => void, renewer: Pick<typeof claudeRenewer, "hold"> = claudeRenewer, options: PlacedEngineOptions = {}): EngineProcess {
  let opened: Promise<EngineLink>;
  const abort = new AbortController();
  try { opened = openLink(plan, abort.signal); }
  catch (error) { opened = Promise.reject(error instanceof Error ? error : new Error(String(error))); }
  const link = deferredLink(opened, options.openBudgetMs, () => abort.abort());
  if (options.onWaiting) watchEngineOpening(link, options.onWaiting, options.waitNoticeMs ?? ENGINE_WAIT_NOTICE_MS);
  plan.launch.attachments ??= ATTACHMENTS_DIR;
  const session = new RemoteSession(link, plan.launch);
  if (options.onNotice) session.on("notice", options.onNotice);
  const placed = options.placed ?? placedThreads;
  let release: (() => void) | null = null;
  let unplace: (() => void) | null = null;
  let closed = false;
  const engine = new EngineProcess(session, local, (where, why) => {
    if (where === "computer" && !closed) {
      if (plan.renewal && !release) release = renewer.hold(plan.renewal);
      if (!why && !unplace) unplace = placed.place(plan.threadId);
    }
    if (where === "home") { unplace?.(); unplace = null; }
    onPlaced?.(where, why, session.startSteps.map(([name, ms]) => `${name} ${(ms / 1000).toFixed(1)} s`).join(", "));
  });
  registerTreeStopper(engine, (timeoutMs) => engine.stopTree(timeoutMs, killCliTree));
  engine.once("close", () => {
    closed = true;
    release?.();
    unplace?.();
    unplace = null;
    try { rmSync(plan.stagingDir, { recursive: true, force: true }); } catch {}
  });
  return engine;
}
