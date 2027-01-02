import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, dirname, isAbsolute, normalize } from "node:path";

import { DATA_DIR, stripWorkspaceCredentialEnv } from "../config.ts";
import { writeFileAtomic, writeFileAtomicIfChanged } from "../atomic.ts";
import { augmentedPath } from "../env-path.ts";
import { brokerSocketPath, describeSpawnFailure, execCli, killCliTree, resolveCli, spawnCli } from "../procs.ts";
import { onPool, POOL_LOST_REASON, poolChosen, restOnPool, poolLossCause, takePoolLoss, whenPoolLost } from "../laterdog/pool-opener.ts";
import { acceptedEnginePlacement, botFolderPresent, engineOpener, lendableClaudeSignIn, notePlacement, recordEngineTurn, planClaudeRemote, remoteEngineChoice, spawnPlacedEngine } from "../laterdog/engine-placement.ts";
import { claudeSignInRefresh, plainEnvironment } from "../laterdog/claude-sign-in-refresh.ts";
import { engineWaitEvent } from "../laterdog/engine-waiting.ts";
import { EngineProcess, RELAY_SELF_STOP_MS } from "../laterdog/engine-remote.ts";
import { promptChanges, toolServerChanges } from "../laterdog/engine-restart-reason.ts";
import { createTurnPhases } from "../laterdog/turn-head-start.ts";
import { callDigest } from "../laterdog/approval-digest.ts";
import { replyTiming } from "../laterdog/turn-timing.ts";
import { warmRecipes } from "../laterdog/warm-recipes.ts";
import { keepWarm } from "../laterdog/keep-warm.ts";
import { coldStart, type ColdStartReads } from "../laterdog/cold-start-glance.ts";
import { claudeResumeRefusal, claudeResumeRefusalInOutput, classifyResumeFailure, mayReplay, recoveryPromptFor } from "../resume-recovery.ts";
import { ClaudeLoginController } from "./claude-login-auth.ts";
import { IDLE_COMPACT_COMMAND, type IdleCompaction } from "../laterdog/idle-compaction.ts";

import type {
  CompactionEvent,
  DriverCreateInput,
  EffortLevel,
  ModelCatalog,
  ProviderDriver,
  ProviderInstance,
  ProviderSnapshot,
  RuntimeEvent,
  RuntimeEventListener,
  SendTurnInput,
  SteerOutcome,
  EngineWarmOutcome,
  TextGenerationOptions,
} from "../contracts.ts";
import { gateServer, resultBudget } from "../mcp-gate-config.ts";
import { modelHasFastMode } from "../../shared/fast-mode.ts";
import { canUseMcpServer } from "../../shared/tool-scope.ts";
import { assertToolScopeSupported } from "../../shared/tool-scope-support.ts";
import { newEventId, newId } from "../contracts.ts";
import type { EngineForkPoint } from "../../shared/runtime-events.ts";
import { askInputSummary, commandSummary, toolDetailPreview } from "../tool-summary.ts";
import { toolAnswer, toolInputDigest } from "../laterdog/tool-answer.ts";
import { classifyError, computeBackoff, interruptibleDelay, RETRY_MAX_ATTEMPTS } from "./retry.ts";
import { ClaudeTasks, helperStep } from "./claude-tasks.ts";
import { ClaudeNativeActivity, claudeChildMessage } from "../laterdog/claude-native-activity.ts";
import { parseVersionTriple, versionAtLeast } from "./acp/core.ts";
import {
  applyClaudeInject,
  decodeInjectId,
  mergeLocalInject,
  probeLocalInjects,
  resolveInjectId,
} from "./local-inject.ts";
import { appendNative } from "./native.ts";
import { claudeModelAnswered, claudeUsageLimit, rejectedRateLimit, type UsageLimit } from "../laterdog/usage-limit.ts";
import { couldBecomeStopNotice, enginePlaceholder } from "../laterdog/engine-placeholder.ts";
import { claudeModelChange } from "../laterdog/model-change.ts";
import { claudeLiveReading, noteLiveReading } from "../laterdog/plan-readings.ts";
import { chatEngineEnvironment } from "../laterdog/chat-environment.ts";
import { CLAUDE_REFRESH_LOCK_RETRY_DELAYS_MS, claudeRefreshGate, claudeRefreshLockFrame, claudeRefreshLockResult, claudeSignInAgainMessage, retryClaudeRefreshLock, type RefreshLockState } from "../laterdog/claude-refresh-lock.ts";
import { claudeHomeSignInStamp, claudeSignedInAtHome, freshSignInRetryText, retriesOnSameAccount, type FreshSignInCause } from "../laterdog/claude-fresh-sign-in.ts";
import { claudeSignInWords, noteSignInRetry, signInReady, signInRetriesSpent, waitForSignIn, type SignInRetries } from "../laterdog/claude-sign-in-retries.ts";
import { noteAccount, signInCause } from "../laterdog/account-journal.ts";
import { permissionCommand, permissionLaunchCwd } from "./permission-command.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { laterdogPreallowedTools } from "../laterdog/own-tools.ts";
import { enginePlans, todoWriteSteps } from "../laterdog/dog-plan.ts";
import { claudeEffortArg, claudeEffortLevels } from "../laterdog/effort-levels.ts";
import { machineClaudeMemoryExcludes } from "../laterdog/claude-memory-isolation.ts";
import { quietWorkEnvironment } from "../laterdog/work-updates.ts";
import { ENGINE_BYTES, engineIdleLimit, warmEngines } from "../laterdog/warm-engines.ts";
import { leftoverProgramsNotice } from "../laterdog/unconfirmed-stop.ts";
import { placedThreads } from "../laterdog/placed-threads.ts";
import { commsTokenByFile, commsTokenFile, MCP_TOKEN_ENV, MCP_TOKEN_FILE_ENV, tokenByFile, toolTokenFile, type TurnCommsToken, writeTurnCommsToken } from "../laterdog/comms-token-file.ts";
import { sessionIdlePolicy } from "./session-idle.ts";
import { EngineContextAsk, writeEngineLine } from "../laterdog/engine-context-ask.ts";
import { extractMcpImages } from "../mcp-tool-images.ts";
import {
  ASK_USER_QUESTION_TOOL,
  askQuestionSummary,
  parseAskQuestions,
  parseChoices,
  questionChoices,
  type AskQuestion,
} from "../../shared/ask-question.ts";
import { readEngineModels } from "../laterdog/wait-at-most.ts";
import { readCliVersion as readCliVersionOf, unreadCli } from "../laterdog/cli-version.ts";
import { claudeToolTouch } from "../laterdog/tool-touches.ts";
import { claudeContextNote, claudeSeenVolatile } from "../laterdog/volatile-sections.ts";
import { claudeHelperEnvironment } from "../laterdog/helper-model.ts";
import { helperContractArgs, helperContractWanted, helperFlagRefused, SUBAGENT_PROMPT_FLAG } from "../laterdog/helper-contract.ts";
import { disallowedWithOnePlan, hasSetPlan } from "../laterdog/one-plan.ts";
import { claudeCommandEnvironment } from "../laterdog/claude-command-environment.ts";
import { agentsServerLaunch } from "../laterdog/tool-loading.ts";
import { claudeFamilyEnvironment, claudeResumeArgs, claudeWindowEnvironment } from "../laterdog/claude-launch.ts";
import { claudeRareToolsOnDemand } from "../laterdog/defer-by-model.ts";
import { CLAUDE_PICKS_CACHE_LIFETIME, claudeCacheLifetime } from "../laterdog/cache-lifetime.ts";
import { claudeCompactionSwitchedOff } from "../laterdog/native-compaction.ts";
import { engineLossTold, helpersStoppedEvent } from "../laterdog/helpers-stopped.ts";
import { HelperLimit, helperLimitMs, helperStoppedAtLimitLine, helperStoppedNote, helperStopWaitMs, helperWouldNotStopLine, stopHelperRequest } from "../laterdog/helper-limit.ts";
import { claudeApiErrorFrame } from "../laterdog/claude-api-error.ts";
import { APPROVAL_REVIEW_MODEL } from "../laterdog/dog-writer.ts";
import { RESUME_REJECTED } from "../../shared/resume-pickup.ts";

export function claudeAuthStatus(
  cli: string,
  env: NodeJS.ProcessEnv,
  run: typeof execCli = execCli,
): Promise<{ authenticated?: boolean; account?: ProviderSnapshot["account"] }> {
  return new Promise((resolve) => {
    run(cli, ["auth", "status", "--json"], { timeout: 8000, maxBuffer: 65_536, env }, (error, stdout) => {
      if (unanswered(error, stdout)) return resolve({});
      try {
        const status: unknown = JSON.parse(stdout);
        if (!status || typeof status !== "object" || !("loggedIn" in status) || status.loggedIn !== true) {
          return resolve({ authenticated: false });
        }
        const identity = status as { email?: unknown; orgName?: unknown; authMethod?: unknown };
        const boundedText = (value: unknown, max: number): string | undefined =>
          typeof value === "string" && value.trim().length > 0 && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value)
            ? value.trim() : undefined;
        const candidateEmail = boundedText(identity.email, 254);
        const email = candidateEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidateEmail) ? candidateEmail : undefined;
        const organization = boundedText(identity.orgName, 160);
        const account = {
          ...(email ? { email } : {}),
          ...(organization ? { organization } : {}),
          ...(identity.authMethod === "api_key" ? { method: "api-key" as const } : {}),
        };
        resolve({ authenticated: true, ...(Object.keys(account).length ? { account } : {}) });
      } catch {
        resolve({ authenticated: false });
      }
    });
  });
}

const SEEN_BEFORE_FIRST_TURN = 64;
const BUSY_CODES = new Set(["EAGAIN", "ENOMEM", "EMFILE", "ENFILE"]);

function unanswered(error: unknown, stdout: string): boolean {
  if (!error || stdout.trim()) return false;
  const failure = error as { signal?: unknown; code?: unknown };
  return (typeof failure.signal === "string" && failure.signal.length > 0) || (typeof failure.code === "string" && BUSY_CODES.has(failure.code));
}

function keptAuth(snapshot: ProviderSnapshot | null): Pick<ProviderSnapshot, "authenticated" | "account"> {
  if (snapshot?.authenticated === undefined) return {};
  return { authenticated: snapshot.authenticated, ...(snapshot.account ? { account: snapshot.account } : {}) };
}

export async function claudeSignedIn(
  cli: string,
  env: NodeJS.ProcessEnv,
  run: typeof execCli = execCli,
): Promise<boolean> {
  return (await claudeAuthStatus(cli, env, run)).authenticated === true;
}

export const CLAUDE_ACCOUNT_ENV_KEYS = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_OAUTH_SCOPES",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

export function resolveClaudeConfigDir(configDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME || env.USERPROFILE || homedir();
  const configured = configDir?.trim() || env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude");
  const expanded = configured === "~" ? home : configured.startsWith("~/") ? join(home, configured.slice(2)) : configured;
  if (!isAbsolute(expanded) || /[\p{Cc}\p{Cf}]/u.test(expanded)) {
    throw new Error("claude: configDir must be an absolute path or start with ~/");
  }
  return normalize(expanded);
}

export function claudeAuthFailure(
  frame: { error?: unknown; is_api_error_message?: unknown },
  text: string,
): boolean {
  if (frame.is_api_error_message !== true && typeof frame.error !== "string") return false;
  return frame.error === "authentication_failed" || classifyError({ text }).reason === "auth";
}

export function claudeVersionTooOld(
  frame: { error?: unknown; is_api_error_message?: unknown },
  text: string,
): boolean {
  if (frame.is_api_error_message !== true && typeof frame.error !== "string") return false;
  return /\bClaude Code v?\d+(?:\.\d+)+ does not support this model\b/i.test(text);
}

function claudeEnvironment(
  model?: string | null,
  source: NodeJS.ProcessEnv = process.env,
  configDir?: string,
  instanceEnvironment: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source, PATH: augmentedPath(), NPM_CONFIG_LOGLEVEL: "error" };
  if (configDir?.trim()) {
    env.CLAUDE_CONFIG_DIR = resolveClaudeConfigDir(configDir, env);
    for (const key of CLAUDE_ACCOUNT_ENV_KEYS) {
      if (key.startsWith("CLAUDE_CODE_OAUTH_") || key.endsWith("_FILE_DESCRIPTOR") || !Object.hasOwn(instanceEnvironment, key)) {
        delete env[key];
      }
    }
  } else if (env.CLAUDE_CONFIG_DIR) {
    env.CLAUDE_CONFIG_DIR = resolveClaudeConfigDir(undefined, env);
  }
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.CLAUDE_CODE_SILENT_TURN_REMINDER;
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  stripWorkspaceCredentialEnv(env);
  const applied = applyClaudeInject(env, model);
  if (!applied.injected && !instanceEnvironment.ANTHROPIC_API_KEY) delete env.ANTHROPIC_API_KEY;
  return env;
}

function inheritsUserConfig(env: NodeJS.ProcessEnv): boolean {
  return env.LATERDOG_CLAUDE_INHERIT_USER_CONFIG === "1";
}

export function claudeInheritWarning(env: NodeJS.ProcessEnv): ProviderSnapshot["warning"] | undefined {
  if (!inheritsUserConfig(env)) return undefined;
  return {
    title: "Bots inherit this machine's Claude Code setup",
    message:
      "LATERDOG_CLAUDE_INHERIT_USER_CONFIG=1 is set on the later.dog process, so every Claude bot also loads this " +
      "computer's own MCP servers, connectors, skills, hooks and personal CLAUDE.md on every turn — often thousands " +
      "of extra tokens per model call, and tools nobody gave the bot. Unless a bot genuinely needs a server from " +
      "your user-scope Claude config, remove the variable and restart; add the server under Settings → MCP servers " +
      "or the bot project's .mcp.json instead.",
  };
}

export function readClaudeAuthSettings(
  env: NodeJS.ProcessEnv,
  instanceEnvironment: NodeJS.ProcessEnv = {},
): { env?: Record<string, string>; apiKeyHelper?: string } {
  if (CLAUDE_ACCOUNT_ENV_KEYS.some((key) => instanceEnvironment[key])) return {};
  try {
    const settings = JSON.parse(readFileSync(join(resolveClaudeConfigDir(undefined, env), "settings.json"), "utf8"));
    const authEnv: Record<string, string> = {};
    for (const key of CLAUDE_ACCOUNT_ENV_KEYS) {
      if (!key.endsWith("_FILE_DESCRIPTOR") && typeof settings?.env?.[key] === "string") {
        authEnv[key] = settings.env[key];
      }
    }
    return {
      ...(Object.keys(authEnv).length ? { env: authEnv } : {}),
      ...(typeof settings?.apiKeyHelper === "string" && settings.apiKeyHelper.trim()
        ? { apiKeyHelper: settings.apiKeyHelper } : {}),
    };
  } catch {
    return {};
  }
}

const projectFileText = (path: string) => coldStart.full.text(path);

async function projectMcpServers(cwd: string, reads: ColdStartReads): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await reads.text(join(cwd, ".mcp.json")) ?? "");
  } catch {
    return {};
  }
  const servers = (parsed as { mcpServers?: unknown } | null)?.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return {};
  const out: Record<string, unknown> = {};
  for (const [name, server] of Object.entries(servers as Record<string, unknown>)) {
    if (server && typeof server === "object" && !Array.isArray(server)) out[name] = server;
  }
  return out;
}

export function autoCompactWindow(env: NodeJS.ProcessEnv, tuned = false): string | null {
  const raw = (env.LATERDOG_CLAUDE_AUTOCOMPACT ?? "").trim().toLowerCase();
  if (raw === "off") return null;
  if (raw === "auto") return "auto";
  const parsed = raw ? Number(raw) : NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) return String(tuned ? DOG_COMPACT_WINDOW_TOKENS : STANDARD_WINDOW_TOKENS);
  return String(Math.min(1_000_000, Math.max(100_000, Math.floor(parsed))));
}

export function turnCompactWindow(standing: string | null, handoff: number | undefined): string | null {
  if (standing === null || handoff === undefined || !Number.isFinite(handoff)) return standing;
  const asked = Math.min(1_000_000, Math.max(100_000, Math.floor(handoff)));
  return standing === "auto" || asked < Number(standing) ? String(asked) : standing;
}

export function nativeCompactWindow(env: NodeJS.ProcessEnv, tuned = false): number | undefined {
  const own = (env.CLAUDE_CODE_AUTO_COMPACT_WINDOW ?? "").trim();
  if (own) return /^\d+$/.test(own) && Number(own) > 0 ? Number(own) : undefined;
  const window = autoCompactWindow(env, tuned);
  return window && /^\d+$/.test(window) ? Number(window) : undefined;
}

export const CLAUDE_TUNED_WINDOW_FLOOR: ClaudeCliVersion = [2, 1, 311];

export function claudeKeepsTunedWindow(version: ClaudeCliVersion | null, managed = false): boolean {
  return !managed && (version === null || versionAtLeast(version, CLAUDE_TUNED_WINDOW_FLOOR));
}

const STANDARD_WINDOW_TOKENS = 200_000;
export const DOG_COMPACT_WINDOW_TOKENS = 280_000;

export const CLAUDE_FLAG_FLOORS = {
  "--strict-mcp-config": [1, 0, 60],
  "--setting-sources": [1, 0, 122],
  "--autocompact": [2, 1, 122],
  "--system-prompt-snapshot": [2, 1, 267],
  "--exclude-dynamic-system-prompt-sections": [2, 1, 316],
  "--restricted": [2, 1, 257],
  "--forward-subagent-text": [2, 1, 211],
  [SUBAGENT_PROMPT_FLAG]: [2, 1, 316],
} as const satisfies Record<string, ClaudeCliVersion>;

const FLAGS_LEARNED_AFTER_LAUNCH = ["--autocompact", "--system-prompt-snapshot"] as const;

const withWhy = (refusal: string, why: string | undefined) => why ? `${refusal} ${why}` : refusal;

export const GUEST_CLAUDE_TOOLS = ["Read", "Grep", "Glob", "Edit", "Write", "WebSearch"] as const;
const GUEST_FORBIDDEN_TOOLS = new Set(["Bash", "PowerShell", "WebFetch", "BashOutput", "KillShell", "KillBash", "NotebookEdit", "Task", "Agent"]);
export const GUEST_CLAUDE_PERMISSIONS = {
  blockReadsOutsideWorkingDirectories: true,
  deny: ["Bash", "PowerShell", "WebFetch", "Read(//proc/**)"],
} as const;

export type ClaudeCliVersion = readonly [number, number, number];

export const CLAUDE_CONTEXT_CONTROL_MIN_VERSION: ClaudeCliVersion = CLAUDE_FLAG_FLOORS["--system-prompt-snapshot"];

export const CLAUDE_REPLAY_FLOOR: ClaudeCliVersion = [2, 1, 282];

export function parseClaudeCliVersion(stdout: string | null | undefined): ClaudeCliVersion | null {
  return parseVersionTriple(stdout ?? "");
}

export function claudeCliSupports(version: ClaudeCliVersion | null, flag: keyof typeof CLAUDE_FLAG_FLOORS): boolean {
  return version === null || versionAtLeast(version, CLAUDE_FLAG_FLOORS[flag]);
}

export function claudeCliUpdate(version: string | null, cli: string): ProviderSnapshot["update"] | undefined {
  const parsed = parseClaudeCliVersion(version);
  if (!parsed || versionAtLeast(parsed, CLAUDE_CONTEXT_CONTROL_MIN_VERSION)) return undefined;
  const floor = CLAUDE_CONTEXT_CONTROL_MIN_VERSION.join(".");
  const missing = (Object.keys(CLAUDE_FLAG_FLOORS) as (keyof typeof CLAUDE_FLAG_FLOORS)[])
    .filter((flag) => !claudeCliSupports(parsed, flag));
  const effects = [
    ...(missing.includes("--autocompact") ? ["no compaction window picked by later.dog"] : []),
    ...(missing.includes("--setting-sources") ? ["bots still see this machine's own Claude Code setup"] : []),
    ...(missing.includes("--system-prompt-snapshot") ? ["resumed turns cannot refresh stale system prompts"] : []),
  ];
  return {
    title: "Update Claude Code for context controls",
    message:
      `Claude Code ${parsed.join(".")} predates ${floor}, so bots run without ${missing.join(", ")}: ` +
      `${effects.join("; ")}. Update it, then refresh Engines.`,
    command: cli === "claude" ? "claude update" : `${cli} update`,
  };
}

const DRIVER_KIND = "claudeAgent";
const REMEMBERED_TURNS = 400;

const NO_ANTHROPIC_KEY = "No Anthropic API key — add one in the model picker.";

export interface ClaudeConfig {
  cli: string;
  configDir?: string;
  managed?: boolean;
  managedModels?: string[];
  permissionMode: "acceptEdits" | "auto" | "bypassPermissions";
  tools?: string[];
  disallowedTools?: string[];
  requireApiKey?: boolean;
}

const CLAUDE_5_EFFORT: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max", "ultra"];
const CLAUDE_4_7_EFFORT: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
const CLAUDE_4_6_EFFORT: readonly EffortLevel[] = ["low", "medium", "high", "max"];

export const STATIC_CLAUDE_MODELS: ModelCatalog = {
  default: "claude-opus-5-6",
  options: [
    { id: "claude-fable-5-2", label: "Claude Fable 5.2", contextWindow: 1_000_000, effortLevels: CLAUDE_5_EFFORT, defaultEffort: "high" },
    { id: "claude-fable-5-1", label: "Claude Fable 5.1", contextWindow: 1_000_000, effortLevels: CLAUDE_5_EFFORT, defaultEffort: "high" },
    { id: "claude-fable-5", label: "Claude Fable 5", contextWindow: 1_000_000, effortLevels: CLAUDE_5_EFFORT, defaultEffort: "high" },
    { id: "claude-opus-5-6", label: "Claude Opus 5.6", contextWindow: 1_000_000, effortLevels: CLAUDE_5_EFFORT, defaultEffort: "medium" },
    { id: "claude-opus-5-5", label: "Claude Opus 5.5", contextWindow: 1_000_000, effortLevels: CLAUDE_5_EFFORT, defaultEffort: "medium" },
    { id: "claude-opus-5", label: "Claude Opus 5", effortLevels: CLAUDE_5_EFFORT, defaultEffort: "high" },
    { id: "claude-opus-4-8", label: "Claude Opus 4.8", effortLevels: CLAUDE_4_7_EFFORT, defaultEffort: "high" },
    { id: "claude-opus-4-7", label: "Claude Opus 4.7", effortLevels: CLAUDE_4_7_EFFORT, defaultEffort: "high" },
    { id: "claude-opus-4-6", label: "Claude Opus 4.6", effortLevels: CLAUDE_4_6_EFFORT, defaultEffort: "high" },
    { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", contextWindow: 1_000_000, effortLevels: CLAUDE_5_EFFORT, defaultEffort: "medium" },
    { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", contextWindow: 1_000_000, effortLevels: CLAUDE_5_EFFORT, defaultEffort: "medium" },
    { id: "claude-sonnet-5", label: "Claude Sonnet 5", effortLevels: CLAUDE_5_EFFORT, defaultEffort: "high" },
    { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", effortLevels: CLAUDE_4_6_EFFORT, defaultEffort: "high" },
    { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", contextWindow: 1_000_000, effortLevels: CLAUDE_5_EFFORT, defaultEffort: "medium" },
    { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", effortLevels: [] },
  ],
};

const CLAUDE_MODEL_ID = /^[a-z0-9][a-z0-9._:/-]*$/i;
const OFFICIAL_CLAUDE_ID = /^claude-[a-z0-9.-]+$/;

async function resolveClaudeTurnModel(
  model: string | null | undefined,
  env: Record<string, string | undefined>,
): Promise<string | null | undefined> {
  if (!model || decodeInjectId(model) || STATIC_CLAUDE_MODELS.options.some((option) => option.id === model)) {
    return model;
  }
  return resolveInjectId(model, await probeLocalInjects(env)) ?? model;
}

function extrasFromUnknown(value: unknown): Array<{ id: string; label: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item === "string") {
      return CLAUDE_MODEL_ID.test(item) ? [{ id: item, label: item }] : [];
    }
    if (!item || typeof item !== "object") return [];
    const row = item as { id?: unknown; model?: unknown; slug?: unknown; name?: unknown; displayName?: unknown; label?: unknown };
    const id = [row.id, row.model, row.slug].find((candidate): candidate is string => typeof candidate === "string");
    if (!id || !CLAUDE_MODEL_ID.test(id)) return [];
    const label = [row.name, row.displayName, row.label].find((candidate): candidate is string => typeof candidate === "string");
    return [{ id, label: label || id }];
  });
}

export function readClaudeModelCatalog(env: Record<string, string | undefined> = process.env) {
  let settings: Record<string, unknown> = {};
  try {
    settings = JSON.parse(readFileSync(join(resolveClaudeConfigDir(undefined, env), "settings.json"), "utf8")) as Record<string, unknown>;
  } catch {
    settings = {};
  }

  const extras = [
    ...extrasFromUnknown(settings.availableModels).map((extra) => ({ ...extra, custom: true })),
    ...extrasFromUnknown(settings.customModels).map((extra) => ({ ...extra, custom: true })),
    ...extrasFromUnknown(settings.extraModels).map((extra) => ({ ...extra, custom: !OFFICIAL_CLAUDE_ID.test(extra.id) })),
  ];
  const nestedEnv = settings.env && typeof settings.env === "object" ? (settings.env as Record<string, unknown>) : {};
  const envModel = nestedEnv.ANTHROPIC_MODEL ?? env.ANTHROPIC_MODEL;
  if (typeof envModel === "string") extras.push(...extrasFromUnknown([envModel]).map((extra) => ({ ...extra, custom: true })));

  const options = STATIC_CLAUDE_MODELS.options.map((option) => ({ ...option }));
  const seen = new Set(options.map((option) => option.id));
  for (const extra of extras) {
    if (seen.has(extra.id)) continue;
    seen.add(extra.id);
    options.push(extra.custom || extra.id === envModel
      ? { id: extra.id, label: extra.label, custom: true }
      : { id: extra.id, label: extra.label });
  }
  return { default: STATIC_CLAUDE_MODELS.default, options };
}

const PERM_PROXY_PATH = SPAWNED_PROXIES.permission;
const HOOK_HELPER_PATH = SPAWNED_PROXIES.hook;
const NODE_ENV_FLAG = { ELECTRON_RUN_AS_NODE: "1" };

function removePrivateTempDir(filePath: string | null | undefined): boolean {
  if (!filePath) return true;
  try {
    rmSync(dirname(filePath), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    return true;
  } catch {
    return false;
  }
}

function removeLaunchFiles(session: { mcpConfigPath: string | null; systemPromptPath: string | null }): void {
  if (removePrivateTempDir(session.mcpConfigPath)) session.mcpConfigPath = null;
  if (removePrivateTempDir(session.systemPromptPath)) session.systemPromptPath = null;
}

interface Ask {
  id: string;
  kind: "permission" | "question";
  tool: string;
  input: Record<string, unknown>;
  at: number;
  toolUseId?: string;
  agentId?: string;
}
type AskBehavior = "allow" | "deny" | "answer";
type AskResolutionSource = "user" | "timeout" | "system";
type StopCause = "asked" | "helper limit";

const DENY_TIMEOUT_NOTE =
  "later.dog: nobody answered this permission request in time. Skip this action and finish what you can without it.";
const QUESTION_TIMEOUT_NOTE = "later.dog: nobody answered in time. Use your best judgment and continue.";
const DUPLICATE_ASK_ID_NOTE = "later.dog: duplicate ask id — skipping this request.";

function systemEndedReply(kind: Ask["kind"]): { behavior: AskBehavior; message: string } {
  return kind === "question"
    ? { behavior: "answer", message: "later.dog: the turn is ending — wrap up." }
    : { behavior: "deny", message: "later.dog: the turn ended" };
}

function askQuestions(ask: Ask): AskQuestion[] | null {
  return ask.tool === ASK_USER_QUESTION_TOOL ? parseAskQuestions(ask.input) : null;
}

const ASKED_FIELDS = ["command", "url", "file_path", "notebook_path", "path", "action", "cwd"] as const;

function askedFields(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== "object") return undefined;
  const fields = Object.fromEntries(ASKED_FIELDS.flatMap((key) => {
    const value = (input as Record<string, unknown>)[key];
    return typeof value === "string" ? [[key, value]] : [];
  }));
  return Object.keys(fields).length ? fields : undefined;
}

function askSummary(ask: Ask): string {
  const questions = askQuestions(ask);
  if (questions) return askQuestionSummary(questions);
  return askInputSummary(ask.input) ?? ask.tool ?? "tool";
}

export interface NativeTurnResult {
  ok: boolean;
  stopReason: string | null;
  cost: number | null;
  usage?: { input: number; output: number; cachedInput?: number; cachedWrite?: number };
}

export function sumNativeTurnResults(earlier: NativeTurnResult | null, latest: NativeTurnResult): NativeTurnResult {
  if (!earlier) return latest;
  const usage = earlier.usage && latest.usage
    ? {
        input: earlier.usage.input + latest.usage.input,
        output: earlier.usage.output + latest.usage.output,
        ...(earlier.usage.cachedInput !== undefined || latest.usage.cachedInput !== undefined
          ? { cachedInput: (earlier.usage.cachedInput ?? 0) + (latest.usage.cachedInput ?? 0) }
          : {}),
        ...(earlier.usage.cachedWrite !== undefined || latest.usage.cachedWrite !== undefined
          ? { cachedWrite: (earlier.usage.cachedWrite ?? 0) + (latest.usage.cachedWrite ?? 0) }
          : {}),
      }
    : latest.usage ?? earlier.usage;
  return {
    ok: earlier.ok && latest.ok,
    stopReason: latest.stopReason ?? earlier.stopReason,
    cost: latest.cost ?? earlier.cost,
    ...(usage ? { usage } : {}),
  };
}

export const STEERED_CONTINUATION_GRACE_MS = 2_000;

export const STEERED_CONTINUATION_SILENCE_MS = 30_000;

const fakeTimerScale = (name: string) => Number(process.env[name] ?? "1") || 1;
const steerGraceScale = () => fakeTimerScale("FAKE_CLAUDE_STEER_GRACE_SCALE");
const steerSilenceScale = () => fakeTimerScale("FAKE_CLAUDE_STEER_SILENCE_SCALE");

export function hookTokenFile(threadId: string, botId?: string): string {
  const digest = createHash("sha256").update(`${botId ?? ""}\0${threadId}`).digest("hex").slice(0, 24);
  return join(DATA_DIR, "hook-tokens", `${digest}.token`);
}

const HOOK_ADDRESS_VARIABLES = ["LATERDOG_HOOK_URL", "LATERDOG_HOOK_TOKEN_FILE"] as const;

export function claudeHookEnvironment(platform: NodeJS.Platform, target: ClaudeHookTarget, helperPath: string): Record<string, string> {
  if (platform !== "win32") return {};
  return { LATERDOG_HOOK_URL: target.url, LATERDOG_HOOK_TOKEN_FILE: target.tokenFile, LATERDOG_HOOK_NODE: process.execPath, LATERDOG_HOOK_HELPER: helperPath };
}

export function localModelEndpoint(baseUrl: string | undefined): boolean {
  if (!baseUrl?.trim()) return false;
  try {
    const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "localhost" || host === "::1" || host.startsWith("127.") || host.endsWith(".local") || host.endsWith(".localhost");
  } catch {
    return false;
  }
}

export function claudeUnansweredError(frame: { is_error?: unknown; errors?: unknown; result?: unknown }): string | null {
  if (frame.is_error !== true) return null;
  const errors = Array.isArray(frame.errors)
    ? frame.errors.filter((error): error is string => typeof error === "string" && Boolean(error.trim())).map((error) => error.trim())
    : [];
  const result = typeof frame.result === "string" ? frame.result.trim() : "";
  return (errors.length ? errors.join("; ") : result || "turn failed").slice(0, 2_000);
}

export const CLAUDE_POST_COMPACT_HOOK: ClaudeCliVersion = [2, 1, 316];
export const CLAUDE_FORKS_AT_POINT: ClaudeCliVersion = [2, 1, 316];

export function claudeForksAtPoint(version: ClaudeCliVersion | null): boolean {
  return version !== null && versionAtLeast(version, CLAUDE_FORKS_AT_POINT);
}

export function claudeForkArgs(fork: EngineForkPoint, sessionId: string): string[] {
  return ["--resume", fork.session, "--fork-session", "--session-id", sessionId, "--resume-session-at", fork.at];
}

export interface ClaudeHookTarget {
  url: string;
  tokenFile: string;
}

export function claudeHookSettings(helperPath: string, options: { guardShell?: boolean; postCompact?: boolean; target?: ClaudeHookTarget } = {}): Record<string, unknown> {
  const target = options.target ? [options.target.url, options.target.tokenFile] : [];
  const command = process.platform === "win32"
    ? '"%LATERDOG_HOOK_NODE%" "%LATERDOG_HOOK_HELPER%"'
    : [process.execPath, helperPath, ...target].map(path => `'${path.replace(/'/g, "'\\''")}'`).join(" ");
  const entry = [{ matcher: "", hooks: [{ type: "command", command, timeout: 5 }] }];
  const settings: Record<string, unknown> = { PostToolUse: entry, PreCompact: entry, SessionStart: entry, Stop: entry };
  if (options.postCompact) settings.PostCompact = entry;
  if (options.guardShell) settings.PreToolUse = entry;
  return settings;
}

export function permissionSocketPath(threadId: string, botId?: string) {
  const key = botId ? `${botId}\0${threadId}` : threadId;
  const prefix = threadId.replace(/[^\w-]/g, "").slice(0, 4);
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 4);
  return brokerSocketPath(DATA_DIR, `${prefix}${digest}`);
}

const UNIX_SOCKET_PATH_BYTES = process.platform === "darwin" ? 103 : 107;

export function fitsUnixSocketPath(path: string): boolean {
  return Buffer.byteLength(path) <= UNIX_SOCKET_PATH_BYTES;
}

export function brokerSocketCandidates(threadId: string, botId?: string): string[] {
  const base = permissionSocketPath(threadId, botId);
  if (process.platform !== "win32") {
    const scope = createHash("sha256")
      .update(`${DATA_DIR}\0${process.pid}\0${botId ?? ""}\0${threadId}`)
      .digest("hex")
      .slice(0, 16);
    const candidates = [base, join(tmpdir(), `laterdog-perm-${scope}.sock`)];
    const fitting = candidates.filter(fitsUnixSocketPath);
    return fitting.length === candidates.length ? candidates : [...fitting, `/tmp/ld-${scope}.sock`];
  }
  return [
    base,
    `${base}-${randomBytes(3).toString("hex")}`,
    `${base}-${randomBytes(3).toString("hex")}`,
  ];
}

export async function createPermissionBroker(opts: {
  socketPaths: string[];
  onAsk: (ask: Ask) => void;
  onResolve: (resolved: Ask & { behavior: AskBehavior; source: AskResolutionSource }) => void;
  isActive?: () => boolean;
  timeoutMs?: number;
}) {
  const timeoutMs = opts.timeoutMs ?? 15 * 60_000;
  const pending = new Map<
    string,
    { ask: Ask; finish: (behavior: AskBehavior, message: string | undefined, source: AskResolutionSource, always?: boolean) => void }
  >();
  let closed = false;
  let boundPath = opts.socketPaths[0] ?? "";
  const connectionHandler = (conn: import("node:net").Socket) => {
    conn.on("error", () => {});
    conn.setEncoding("utf8");
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.t !== "ask") continue;
        const askId = String(msg.id ?? newId());
        const kind = msg.kind === "question" ? ("question" as const) : ("permission" as const);
        if (closed) {
          try {
            conn.write(JSON.stringify({ t: "answer", id: askId, ...systemEndedReply(kind) }) + "\n");
          } catch {}
          continue;
        }
        if (opts.isActive && !opts.isActive()) {
          try {
            conn.write(JSON.stringify({ t: "answer", id: askId, ...systemEndedReply(kind) }) + "\n");
          } catch {}
          continue;
        }
        if (pending.has(askId)) {
          console.error(`permission broker on ${boundPath}: duplicate ask id ${JSON.stringify(askId)} — denying`);
          try {
            conn.write(JSON.stringify({ t: "answer", id: askId, behavior: "deny", message: DUPLICATE_ASK_ID_NOTE }) + "\n");
          } catch {}
          continue;
        }
        const ask: Ask = { id: askId, kind, tool: msg.tool ?? "tool", input: msg.input ?? {}, at: Date.now(), toolUseId: typeof msg.tool_use_id === "string" ? msg.tool_use_id : undefined, agentId: typeof msg.agent_id === "string" ? msg.agent_id : undefined };
        const finish = (behavior: AskBehavior, message: string | undefined, source: AskResolutionSource, always?: boolean) => {
          if (!pending.delete(askId)) return;
          clearTimeout(timer);
          try {
            conn.write(
              JSON.stringify({ t: "answer", id: askId, behavior, message, source, ...(always ? { always: true } : {}) }) + "\n",
            );
          } catch {}
          opts.onResolve({ ...ask, behavior, source });
        };
        const timer = setTimeout(
          () =>
            kind === "question"
              ? finish("answer", QUESTION_TIMEOUT_NOTE, "timeout")
              : finish("deny", DENY_TIMEOUT_NOTE, "timeout"),
          timeoutMs,
        );
        timer.unref?.();
        pending.set(askId, { ask, finish });
        opts.onAsk(ask);
      }
    });
  };
  let server: ReturnType<typeof createNetServer> | null = null;
  for (const [index, candidate] of opts.socketPaths.entries()) {
    const attempt = createNetServer(connectionHandler);
    try {
      unlinkSync(candidate);
    } catch {}
    let outcome = await new Promise<"listening" | (Error & { code?: string })>((resolve) => {
      attempt.once("listening", () => resolve("listening"));
      attempt.once("error", (error) => resolve(error as Error & { code?: string }));
      attempt.listen(candidate);
    });
    if (outcome === "listening" && process.platform !== "win32") {
      try {
        chmodSync(candidate, 0o600);
      } catch (error) {
        try {
          attempt.close();
        } catch {}
        try {
          unlinkSync(candidate);
        } catch {}
        outcome = error as Error & { code?: string };
      }
    }
    if (outcome === "listening") {
      if (index > 0) {
        console.error(`permission broker: ${opts.socketPaths[0]} is still held — bound fallback ${candidate}`);
      }
      boundPath = candidate;
      server = attempt;
      attempt.on("error", (error) => {
        console.error(`permission broker error on ${candidate}: ${error.message}`);
      });
      break;
    }
    try {
      attempt.close();
    } catch {}
    if (index === opts.socketPaths.length - 1) {
      console.error(`permission broker unavailable on ${candidate}: ${outcome.message}`);
      break;
    }
  }
  if (!server) throw new Error("claude: permission broker could not bind a local socket");
  const drain = () => {
    for (const p of Array.from(pending.values())) {
      const { behavior, message } = systemEndedReply(p.ask.kind);
      p.finish(behavior, message, "system");
    }
  };
  return {
    answer(askId: string, behavior: AskBehavior, message?: string, always?: boolean): boolean {
      const p = pending.get(askId);
      if (!p) return false;
      if (p.ask.kind === "question" ? behavior !== "answer" : behavior === "answer") return false;
      p.finish(behavior, message, "user", always && behavior === "allow");
      return true;
    },
    pause() {
      drain();
    },
    close() {
      closed = true;
      drain();
      try {
        server?.close();
      } catch {}
      try {
        unlinkSync(boundPath);
      } catch {}
    },
    socketPath: boundPath,
  };
}

function decodeToolList(value: unknown, field: "tools" | "disallowedTools"): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`claude: ${field} must be an array of non-empty strings`);
  const decoded: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new Error(`claude: ${field} must be an array of non-empty strings`);
    }
    const normalized = entry.trim();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    decoded.push(normalized);
  }
  return decoded;
}

function decodeConfig(raw: unknown): ClaudeConfig {
  const o = (raw ?? {}) as Record<string, unknown>;
  const mode = o.permissionMode;
  if (mode !== undefined && mode !== "acceptEdits" && mode !== "auto" && mode !== "bypassPermissions") {
    throw new Error(`claude: invalid permissionMode ${JSON.stringify(mode)}`);
  }
  const tools = decodeToolList(o.tools, "tools");
  const disallowedTools = decodeToolList(o.disallowedTools, "disallowedTools");
  if (o.configDir !== undefined && typeof o.configDir !== "string") throw new Error("claude: configDir must be a string");
  const configDir = typeof o.configDir === "string" ? o.configDir.trim() : undefined;
  if (configDir) resolveClaudeConfigDir(configDir);
  if (o.managedModels !== undefined && (o.managed !== true || !Array.isArray(o.managedModels) || !o.managedModels.length || o.managedModels.some(model => typeof model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(model)))) throw new Error("Invalid hosted Claude models.");
  return {
    cli: typeof o.cli === "string" ? o.cli : "claude",
    ...(configDir ? { configDir } : {}),
    ...(o.managed === true ? { managed: true } : {}),
    ...(o.managedModels ? { managedModels: o.managedModels as string[] } : {}),
    permissionMode: (mode as ClaudeConfig["permissionMode"]) ?? "acceptEdits",
    ...(tools !== undefined ? { tools } : {}),
    ...(disallowedTools !== undefined ? { disallowedTools } : {}),
    ...(o.requireApiKey === true ? { requireApiKey: true } : {}),
  };
}

function firstText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b?.type === "text" && b.text)
      .map((b) => b.text)
      .join("");
  }
  return "";
}

export function turnCostFromRunningTotal(total: number | null, previous: number | null): number | null {
  if (total === null) return null;
  if (previous === null || total < previous) return total;
  return Number((total - previous).toFixed(10));
}

export function claudeCompactionEvent(o: any): CompactionEvent | null {
  if (!o || o.type !== "system" || o.parent_tool_use_id) return null;
  if (o.subtype === "compact_boundary") {
    const meta = o.compact_metadata ?? {};
    const tokens = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined);
    const preTokens = tokens(meta.pre_tokens);
    const postTokens = tokens(meta.post_tokens);
    return {
      type: "session.compacted",
      ok: true,
      ...(meta.trigger === "auto" || meta.trigger === "manual" ? { trigger: meta.trigger } : {}),
      ...(preTokens !== undefined ? { preTokens } : {}),
      ...(postTokens !== undefined ? { postTokens } : {}),
    };
  }
  if (o.subtype !== "status") return null;
  if (o.status === "compacting") return { type: "session.compacting" };
  if (o.status !== null) return null;
  if (o.compact_result === "success") return { type: "session.compacted", ok: true };
  if (o.compact_result === "failed") {
    const error = typeof o.compact_error === "string" ? o.compact_error.trim() : "";
    return { type: "session.compacted", ok: false, ...(error ? { error } : {}) };
  }
  if (typeof o.permissionMode === "string") return null;
  return { type: "session.compacted", ok: true, skipped: true };
}

export interface ClaudeCostSnapshot {
  total: number;
  models: Record<string, [number, number, number, number]>;
}

export function claudeReportedContextWindow(modelUsage: unknown, model: string | undefined): number | undefined {
  if (!modelUsage || typeof modelUsage !== "object" || Array.isArray(modelUsage)) return undefined;
  const rows = modelUsage as Record<string, { contextWindow?: unknown } | null>;
  const keys = Object.keys(rows);
  const key = model ? keys.find((key) => key === model) ?? keys.find((key) => key.startsWith(`${model}-`)) : keys.length === 1 ? keys[0] : undefined;
  const window = key ? rows[key]?.contextWindow : undefined;
  return typeof window === "number" && Number.isFinite(window) && window > 0 ? window : undefined;
}

export function claudeCostSnapshot(total: unknown, modelUsage: unknown): ClaudeCostSnapshot | null {
  if (typeof total !== "number" || !Number.isFinite(total)) return null;
  const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  const models: ClaudeCostSnapshot["models"] = {};
  if (modelUsage && typeof modelUsage === "object" && !Array.isArray(modelUsage)) {
    for (const [model, raw] of Object.entries(modelUsage as Record<string, unknown>)) {
      if (!raw || typeof raw !== "object") continue;
      const u = raw as Record<string, unknown>;
      models[model] = [count(u.inputTokens), count(u.cacheReadInputTokens), count(u.cacheCreationInputTokens), count(u.outputTokens)];
    }
  }
  return { total, models };
}

export function restoredCostBase(
  earlier: readonly ClaudeCostSnapshot[],
  current: ClaudeCostSnapshot,
  usage: { input: number; cacheRead: number; cacheWrite: number; output: number },
): number {
  const turn = [usage.input, usage.cacheRead, usage.cacheWrite, usage.output];
  const nothing: ClaudeCostSnapshot = { total: 0, models: {} };
  let exact: number | null = null;
  let inside = 0;
  for (const state of [nothing, ...earlier]) {
    const within = Object.entries(state.models).every(([model, counts]) =>
      counts.every((n, i) => n <= (current.models[model]?.[i] ?? 0)));
    if (!within) continue;
    inside = state.total;
    const growth = Object.entries(current.models).map(([model, counts]) =>
      counts.map((n, i) => n - (state.models[model]?.[i] ?? 0)));
    const isTurn = (counts: number[]) => counts.every((n, i) => n === turn[i]);
    const summed = turn.map((_, i) => growth.reduce((sum, counts) => sum + counts[i]!, 0));
    if (growth.some(isTurn) || isTurn(summed)) exact = state.total;
  }
  return exact ?? inside;
}

const COST_HISTORY_FILE = join(DATA_DIR, "claude-cost-history.json");
const COST_HISTORY_SESSIONS = 100;
const COST_HISTORY_STATES = 8;

function isCostSnapshot(value: unknown): value is ClaudeCostSnapshot {
  if (!value || typeof value !== "object") return false;
  const { total, models } = value as { total?: unknown; models?: unknown };
  return typeof total === "number" && !!models && typeof models === "object" &&
    Object.values(models).every((counts) => Array.isArray(counts) && counts.length === 4 && counts.every((n) => typeof n === "number"));
}

function readCostHistory(): Record<string, ClaudeCostSnapshot[]> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(COST_HISTORY_FILE, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).map(([id, states]) => [id, Array.isArray(states) ? states.filter(isCostSnapshot) : []]));
  } catch {
    return {};
  }
}

function recordCostState(sessionId: string, state: ClaudeCostSnapshot): void {
  const history = readCostHistory();
  const states = [...(history[sessionId] ?? []), state].slice(-COST_HISTORY_STATES);
  delete history[sessionId];
  history[sessionId] = states;
  const ids = Object.keys(history);
  for (const id of ids.slice(0, Math.max(0, ids.length - COST_HISTORY_SESSIONS))) delete history[id];
  try {
    writeFileAtomic(COST_HISTORY_FILE, JSON.stringify(history), { mode: 0o600, durable: false });
  } catch {}
}

type ClaudeImage = NonNullable<SendTurnInput["images"]>[number];
type ClaudeUserContent =
  | { type: "image"; source: { type: "base64"; media_type: ClaudeImage["mime"]; data: string } }
  | { type: "text"; text: string };
type ClaudeUserMessage = {
  type: "user";
  uuid?: string;
  message: { role: "user"; content: string | ClaudeUserContent[] };
};

function withVolatileNote(text: string, note: string): string {
  if (!note) return text;
  return text ? `${note}\n\n${text}` : note;
}

function claudeUserMessage(
  text: string,
  images: readonly ClaudeImage[] | undefined,
): ClaudeUserMessage {
  if (!images?.length) return { type: "user", message: { role: "user", content: text } };
  const content: ClaudeUserContent[] = images.map((image) => ({
    type: "image",
    source: {
      type: "base64",
      media_type: image.mime,
      data: readFileSync(image.path).toString("base64"),
    },
  }));
  if (text) content.push({ type: "text", text });
  return { type: "user", message: { role: "user", content } };
}

function diagnosticClaudeUserMessage(message: ClaudeUserMessage): ClaudeUserMessage {
  if (!Array.isArray(message.message.content)) return message;
  return {
    ...message,
    message: {
      ...message.message,
      content: message.message.content.map((block) =>
        block.type === "image"
          ? {
              ...block,
              source: {
                ...block.source,
                data: `[image data: ${block.source.data.length} base64 chars]`,
              },
            }
          : block,
      ),
    },
  };
}

interface WaitingMessage {
  read?: () => void;
  text: string;
  images?: readonly ClaudeImage[];
}

export const ClaudeDriver: ProviderDriver<ClaudeConfig> = {
  driverKind: DRIVER_KIND,
  metadata: { displayName: "Claude", supportsMultipleInstances: true },
  install: {
    command: {
      darwin: "npm install -g @anthropic-ai/claude-code",
      linux: "npm install -g @anthropic-ai/claude-code",
      win32: "npm install -g @anthropic-ai/claude-code",
    },
    needsNode: true,
    docsUrl: "https://claude.com/claude-code",
    signInCommand: "claude",
  },
  models: STATIC_CLAUDE_MODELS,
  decodeConfig,
  defaultConfig: () => decodeConfig({}),

  async create(input: DriverCreateInput<ClaudeConfig>): Promise<ProviderInstance> {
    const { instanceId, config } = input;
    const environment = (model?: string | null) =>
      claudeEnvironment(config.managed ? undefined : model, { ...process.env, ...input.environment }, config.configDir, input.environment);
    const catalogEnv = environment();
    if (inheritsUserConfig(catalogEnv)) {
      console.error(`claude (${instanceId}): LATERDOG_CLAUDE_INHERIT_USER_CONFIG=1 — bots inherit this machine's Claude Code MCP servers, skills, hooks and CLAUDE.md on every turn; remove it unless a bot needs a user-scope server`);
    }
    let models = config.managedModels ? { default: config.managedModels[0], options: config.managedModels.map(id => ({ id, label: id })) } : STATIC_CLAUDE_MODELS;
    const refreshModels = async () => {
      if (config.managed) return;
      try {
        const resolved = await mergeLocalInject(readClaudeModelCatalog(catalogEnv), catalogEnv);
        if (resolved.options.length) models = resolved;
      } catch {}
    };
    await readEngineModels(refreshModels);

    let cliVersion: ClaudeCliVersion | null = null;
    let cliVersionChecked = false;
    let cliHasAutocompact: boolean | null = null;
    let cliHelpVersion: string | null = null;
    const readCliVersion = async (env: NodeJS.ProcessEnv): Promise<string | null> => {
      const read = await readCliVersionOf(config.cli, env);
      return "version" in read ? read.version : null;
    };
    let helpRead: { version: string; done: Promise<void> } | null = null;
    const readCliHelp = (version: string, env: NodeJS.ProcessEnv): Promise<void> => {
      if (helpRead?.version === version) return helpRead.done;
      const read = {
        version,
        done: new Promise<string | null>((resolve) => {
          execCli(config.cli, ["--help"], { timeout: 8000, env }, (err, stdout) => resolve(err ? null : stdout));
        }).catch(() => null).then((help) => {
          cliHasAutocompact = help === null ? null : /^\s*--autocompact\b/m.test(help);
          cliHelpVersion = version;
          if (helpRead === read) helpRead = null;
        }),
      };
      helpRead = read;
      return read.done;
    };
    const learnCliFlags = async (env: NodeJS.ProcessEnv): Promise<void> => {
      if (!cliVersionChecked) {
        const version = await readCliVersion(env);
        if (version) {
          cliVersion = parseClaudeCliVersion(version);
          cliVersionChecked = true;
          if (version !== cliHelpVersion) void readCliHelp(version, env);
        }
      }
      if (helpRead) await helpRead.done;
    };
    const listeners = new Set<RuntimeEventListener>();
    const active = new Map<string, { stop: (cause?: StopCause) => void; turnId: string; broker?: Awaited<ReturnType<typeof createPermissionBroker>> }>();
    const workFolders = new Map<string, string>();

    interface Session {
      child: ReturnType<typeof spawnCli>;
      restedAt?: number;
      broker?: Awaited<ReturnType<typeof createPermissionBroker>>;
      mcpConfigPath: string | null;
      systemPromptPath: string | null;
      argsKey: string;
      argsParts: Record<string, string>;
      volatile: string | null;
      sessionId: string | null;
      sawInit: boolean;
      lastChainUuid?: string;
      passedHelperFlag: boolean;
      resumeRefused?: string;
      nativePermissionMode: string | null;
      replaysUserMessages: boolean;
      idleCompaction?: { resolve: (outcome: IdleCompaction) => void; compacted?: Extract<CompactionEvent, { type: "session.compacted" }> } | null;
      turn: {
        turnId: string;
        input: SendTurnInput;
        dispatchRecorded?: boolean;
        retryAbort: AbortController;
        settled: boolean;
        sawStreamDelta: boolean;
        heldWords?: string;
        contextTokens?: number;
        usageModel?: string;
        awaitingInit?: boolean;
        authFailed?: boolean;
        failureShown?: boolean;
        refreshLock?: RefreshLockState;
        freshSignIn?: FreshSignInCause;
        freshSignInText?: string;
        freshSignInStamp?: number | null;
        signInRetry?: FreshSignInCause;
        signInRetries?: SignInRetries;
        startedWork?: boolean;
        updateRequired?: boolean;
        usageLimited?: boolean;
        rateLimit?: UsageLimit;
        stopRequested?: boolean;
        pendingSteers: Map<string, WaitingMessage>;
        deferred: NativeTurnResult | null;
        heldForHelpers?: boolean;
        continuationGrace: ReturnType<typeof setTimeout> | null;
        armGrace?: () => void;
        continuationSilence: ReturnType<typeof setTimeout> | null;
      } | null;
      helperTurnId: string;
      seenBeforeFirstTurn: Array<() => void> | null;
      helpers: ClaudeTasks;
      nativeActivity: ClaudeNativeActivity;
      contextAsk: EngineContextAsk;
      helperLimit: HelperLimit;
      helperLimitReached?: boolean;
      repliedSinceResult: boolean;
      closing: boolean;
      stopAsked?: boolean;
      stderr: string;
      costTotal: number | null | undefined;
      finishClose?: () => Promise<void>;
      closed: Promise<void>;
    }
    const sessions = new Map<string, Session>();
    const adapterOwner = {};
    const starting = new Map<string, AbortController>();
    const warming = new Map<string, Promise<EngineWarmOutcome>>();
    const lastTurns = new Map<string, { input: SendTurnInput; sessionId: string | null }>();
    const rememberTurn = (threadId: string, input: SendTurnInput, sessionId: string | null) => {
      lastTurns.delete(threadId);
      lastTurns.set(threadId, { input, sessionId });
      warmRecipes.save(threadId, input, sessionId);
      for (const oldest of lastTurns.keys()) {
        if (lastTurns.size <= REMEMBERED_TURNS) break;
        lastTurns.delete(oldest);
      }
    };
    const ownershipKey = (threadId: string) => JSON.stringify([DATA_DIR, "claude", threadId]);
    const leaving = (session: Session) => session.closing === true && !session.turn;
    const drainSession = async (threadId: string, session: Session) => {
      if (sessions.get(threadId) !== session || session.turn || (!session.closing && session.helpers.running())) throw new Error("The previous engine is no longer idle.");
      closeSession(threadId, "engine handoff");
      if (!await killCliTree(session.child, 2_000)) throw new Error("The previous engine stop was not confirmed.");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          session.closed,
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("The previous engine did not finish closing.")), 5_000); }),
        ]);
        warmEngines.release(ownershipKey(threadId), session);
        if (sessions.get(threadId) === session) sessions.delete(threadId);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    const deliveredVolatile = new Map<string, { sessionId: string | null; volatile: string | null }>();
    const rememberVolatile = (threadId: string, s: Session) => {
      deliveredVolatile.set(threadId, { sessionId: s.sessionId, volatile: s.volatile });
    };
    const SESSION_IDLE_MS = engineIdleLimit("CLAUDE");
    const startPhases = createTurnPhases({ log: (line) => console.log(line), name: "claude turn start" });
    const DISPOSE_STOP_MS = 2_000;

    const stopSession = (session: Session) => {
      void killCliTree(session.child).then((stopped) => {
        if (stopped) void session.finishClose?.();
      });
    };
    const closeSession = (threadId: string, why: string) => {
      const s = sessions.get(threadId);
      if (!s || s.closing) return;
      s.closing = true;
      warmEngines.forget(s);
      const broker = s.broker;
      s.broker = undefined;
      broker?.close();
      appendNative(threadId, { dir: "out", source: "claude.session", msg: { close: why } });
      notePlacement(DATA_DIR, `[engine] ${threadId.slice(0, 8)} closes: ${why}`);
      s.contextAsk.close();
      try {
        s.child.stdin.end();
      } catch {}
      const kill = setTimeout(() => {
        stopSession(s);
      }, 5_000);
      kill.unref?.();
    };
    const armIdle = (threadId: string, restedAt = Date.now(), others = true) => {
      const s = sessions.get(threadId);
      if (!s || s.helpers.running()) return;
      const pooled = onPool(threadId);
      const kept = pooled || placedThreads.has(threadId) ? keepWarm.idleMs(threadId, sessionIdlePolicy("CLAUDE").idleMs, Date.now(), restedAt) : null;
      s.restedAt = restedAt;
      warmEngines.rest(s, {
        pid: s.child.pid,
        onHome: !(s.child instanceof EngineProcess),
        idleMs: kept ?? SESSION_IDLE_MS,
        close: (why) => { if (sessions.get(threadId) === s) closeSession(threadId, why); },
      });
      if (!pooled || kept === null) return;
      restOnPool(threadId, true);
      notePlacement(DATA_DIR, `[engine] ${threadId.slice(0, 8)} rests on the pool until ${new Date(Date.now() + kept).toISOString()}`);
      if (!others) return;
      for (const [other, o] of sessions) {
        if (other !== threadId && o.restedAt !== undefined && !o.turn && !o.idleCompaction && !o.closing && onPool(other)) armIdle(other, o.restedAt, false);
      }
    };
    const wakeEngine = (threadId: string, s: Session) => {
      s.restedAt = undefined;
      warmEngines.wake(s);
      restOnPool(threadId, false);
    };
    const writeUser = (s: Session, threadId: string, promptMsg: ClaudeUserMessage): Promise<boolean> => {
      if (!s.child.stdin.writable || s.child.stdin.destroyed) return Promise.resolve(false);
      if (s.turn) s.turn.heldForHelpers = false;
      return new Promise((resolve) => {
        try {
          s.child.stdin.write(JSON.stringify(promptMsg) + "\n", (error) => {
            if (error) return resolve(false);
            appendNative(threadId, {
              dir: "out",
              source: "claude.sdk.message",
              msg: diagnosticClaudeUserMessage(promptMsg),
            });
            resolve(true);
          });
        } catch {
          resolve(false);
        }
      });
    };

    let nativeSequence = 0;
    const emit = (event: RuntimeEvent) => {
      const ordered = { ...event, nativeSequence: ++nativeSequence };
      for (const l of Array.from(listeners)) l(ordered);
    };
    const base = (threadId: string, turnId: string) => ({
      eventId: newEventId(),
      provider: DRIVER_KIND,
      threadId,
      turnId,
      createdAt: new Date().toISOString(),
    });
    const retryState = new Map<string, { attempt: number; cancelled: boolean; rebuilt?: boolean; signInRetried?: FreshSignInCause; signInRetries?: SignInRetries }>();
    const carried = new Map<string, WaitingMessage[]>();

    const rareLaunches = new Map<string, boolean>();
    const sendTurn = async (turn: SendTurnInput, logicalTurnId?: string) => {
      if (!turn.botId && remoteEngineChoice(DATA_DIR, "").required) throw new Error("This cloud engine needs its dog to select the computer.");
      const controller = new AbortController();
      starting.get(turn.threadId)?.abort();
      starting.set(turn.threadId, controller);
      try {
        if (turn.toolFence && turn.integrations?.hooks?.guardShell !== true) await turn.toolFence;
        await warming.get(turn.threadId);
        return await warmEngines.launch(ownershipKey(turn.threadId), adapterOwner, controller.signal,
          (check) => sendOwnedTurn(turn, logicalTurnId, check));
      } catch (error) {
        if (logicalTurnId && controller.signal.aborted) {
          if (active.get(turn.threadId)?.turnId === logicalTurnId) active.delete(turn.threadId);
          emit({ ...base(turn.threadId, logicalTurnId), type: "turn.completed", ok: false, stopReason: "interrupted", cost: null });
          return { turnId: logicalTurnId };
        }
        throw error;
      } finally {
        if (starting.get(turn.threadId) === controller) starting.delete(turn.threadId);
      }
    };
    const warm = (threadId: string): Promise<EngineWarmOutcome> => {
      const already = warming.get(threadId);
      if (already) return already;
      if (active.has(threadId) || starting.has(threadId)) return Promise.resolve("busy");
      const live = sessions.get(threadId);
      if (live && !live.closing && live.child.exitCode === null) {
        if (!live.turn && !live.idleCompaction && !live.helpers.running()) armIdle(threadId);
        return Promise.resolve("warm");
      }
      const last = lastTurns.get(threadId) ?? warmRecipes.read(threadId);
      if (!last?.sessionId) return Promise.resolve("unknown");
      const input: SendTurnInput = { ...last.input, text: "", images: undefined, resumeCursor: last.sessionId, sessionReset: false,
        fork: undefined, recoveryText: undefined, recoveryIsReplay: undefined };
      const controller = new AbortController();
      const run = warmEngines.launch(ownershipKey(threadId), adapterOwner, controller.signal, (check) => sendOwnedTurn(input, undefined, check, true))
        .then((): EngineWarmOutcome => "started", (error: unknown): EngineWarmOutcome => {
          notePlacement(DATA_DIR, `[engine] ${threadId.slice(0, 8)} could not start ahead: ${error instanceof Error ? error.message : String(error)}`);
          return "failed";
        })
        .finally(() => { if (warming.get(threadId) === run) warming.delete(threadId); });
      warming.set(threadId, run);
      return run;
    };
    const sendOwnedTurn = async (turn: SendTurnInput, logicalTurnId: string | undefined, checkStart: () => void, ahead = false) => {
      startPhases.begin(turn.threadId);
      turn = { ...turn, toolScope: assertToolScopeSupported(DRIVER_KIND, turn.toolScope) };
      if (config.managedModels && (!turn.model || !config.managedModels.includes(turn.model))) throw new Error("This model is not assigned to this workspace.");
      if (config.requireApiKey && !input.environment.ANTHROPIC_API_KEY) throw new Error(NO_ANTHROPIC_KEY);
      if (config.managed && (!turn.model || turn.model.includes("::") || !config.configDir ||
          !input.environment.ANTHROPIC_API_KEY || !input.environment.ANTHROPIC_BASE_URL)) {
        throw new Error("Company model access is unavailable. Reconnect your organization; personal billing will not be used.");
      }
      const { threadId, botId } = turn;
      const relaunch = logicalTurnId !== undefined;
      if (!relaunch && !ahead) {
        const stopped = sessions.get(threadId);
        if (stopped?.turn?.stopRequested && active.get(threadId)?.turnId === stopped.turn.turnId &&
            await killCliTree(stopped.child)) await stopped.closed;
        if (active.has(threadId)) throw new Error("a turn is already running on this thread");
      }
      const permissionMode = turn.approvalMode === undefined
        ? config.permissionMode
        : turn.approvalMode === "full" ? "bypassPermissions"
          : turn.approvalMode === "auto" ? (turn.ownerAnswers ? "default" : "auto")
            : turn.approvalMode === "edits" ? "acceptEdits" : "default";
      const controlsHost = turn.integrations?.localComputer?.scope === "local-computer";
      if (controlsHost && permissionMode === "bypassPermissions" && turn.approvalMode !== "full") {
        throw new Error("local computer control requires the interactive approval broker");
      }
      let promptMsg = claudeUserMessage(turn.text, turn.images);
      const turnId = logicalTurnId ?? newId();
      const retryAbort = new AbortController();
      const retry = retryState.get(threadId) ?? { attempt: 0, cancelled: false };
      if (!relaunch) {
        retry.cancelled = false;
        retry.rebuilt = false;
        retry.signInRetried = undefined;
        retry.signInRetries = undefined;
      }
      const signInRetry = relaunch ? retry.signInRetried : undefined;
      const retriedTurn = signInRetry ? { signInRetry, signInRetries: retry.signInRetries, refreshLock: { failed: false, retries: CLAUDE_REFRESH_LOCK_RETRY_DELAYS_MS.length } } : {};
      retryState.set(threadId, retry);
      const retryScale = Number(process.env.FAKE_CLAUDE_RETRY_SCALE ?? "1");
      const sessionId = !turn.sessionReset && typeof turn.resumeCursor === "string" ? turn.resumeCursor : null;
      const newSessionId = sessionId ? null : newId();

      const args = [
        "-p",
        "--output-format", "stream-json",
        "--input-format", "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-mode", permissionMode,
      ];
      if (turn.guestConfined && permissionMode !== "default") {
        throw new Error("A guest's turn on this Cloud runs only in Ask.");
      }
      if (turn.guestConfined) args.push("--restricted", "--tools", GUEST_CLAUDE_TOOLS.join(","));
      else if (config.tools !== undefined) args.push("--tools", config.tools.join(","));
      const turnEnvironment = environment();
      startPhases.mark(turn.threadId, "setup");
      await learnCliFlags(turnEnvironment);
      startPhases.mark(turn.threadId, "cli flags");
      let forking = turn.fork && claudeForksAtPoint(cliVersion) ? turn.fork : undefined;
      const replayInsteadOfFork = () => {
        turn = { ...turn, fork: undefined, text: turn.recoveryText?.trim() ? turn.recoveryText : turn.text, recoveryText: undefined };
        promptMsg = claudeUserMessage(turn.text, turn.images);
        forking = undefined;
      };
      if (turn.fork && !forking) replayInsteadOfFork();
      if (turn.guestConfined && !claudeCliSupports(cliVersion, "--restricted")) {
        throw new Error(withWhy("This Claude Code is too old to run this turn without a shell. Update Claude Code.", turn.confinedWhy));
      }
      const replaysUserMessages = cliVersion === null || versionAtLeast(cliVersion, CLAUDE_REPLAY_FLOOR);
      if (replaysUserMessages) args.push("--replay-user-messages");
      if (cliVersion && claudeCliSupports(cliVersion, "--forward-subagent-text")) args.push("--forward-subagent-text");
      const isolated = !inheritsUserConfig(turnEnvironment);
      if (turn.toolScope !== undefined && (!isolated || turn.mcpFromUserConfig || cliVersion === null || !claudeCliSupports(cliVersion, "--strict-mcp-config"))) {
        throw new Error("Claude cannot confirm a restricted MCP configuration for this account. Disable inherited Claude MCP servers and use a current, identifiable Claude CLI before using tool selection.");
      }
      if (isolated) {
        if (!turn.mcpFromUserConfig && claudeCliSupports(cliVersion, "--strict-mcp-config")) args.push("--strict-mcp-config");
        if (claudeCliSupports(cliVersion, "--setting-sources")) args.push("--setting-sources", "project");
      }
      const compactWindow = turnCompactWindow(autoCompactWindow(turnEnvironment, claudeKeepsTunedWindow(cliVersion, config.managed)), turn.compactWindow);
      if (compactWindow && cliHasAutocompact === true) {
        args.push("--autocompact", compactWindow);
      }
      if (cliVersionChecked && claudeCliSupports(cliVersion, "--system-prompt-snapshot")) {
        args.push("--system-prompt-snapshot", "off");
      }
      if (cliVersionChecked && claudeCliSupports(cliVersion, "--exclude-dynamic-system-prompt-sections")) {
        args.push("--exclude-dynamic-system-prompt-sections");
      }
      const turnModel = config.managed ? turn.model : await resolveClaudeTurnModel(turn.model, turnEnvironment);
      startPhases.mark(turn.threadId, "model");
      const injected = config.managed ? { model: turnModel ?? null, injected: false } : applyClaudeInject({ ...turnEnvironment }, turnModel);
      if (injected.model) args.push("--model", injected.model);
      if (turn.effort) args.push("--effort", claudeEffortArg(turn.effort));

      let systemPromptPath: string | null = null;

      const mcpServers: Record<string, unknown> = {};
      let turnCommsToken: TurnCommsToken | null = null;
      const toolTokens: Array<TurnCommsToken | null> = [];
      const allowed: string[] = [];
      if (turn.integrations?.composio) {
        mcpServers.composio = { ...turn.integrations.composio };
        allowed.push("mcp__composio");
      }
      if (turn.integrations?.localComputer) {
        const local = turn.integrations.localComputer;
        const byFile = tokenByFile({ command: local.command, args: local.args, env: local.env }, toolTokenFile(DATA_DIR, threadId, botId, "computer"), MCP_TOKEN_ENV, MCP_TOKEN_FILE_ENV);
        mcpServers.computer = byFile.server;
        toolTokens.push(byFile.token);
        if (!controlsHost) allowed.push("mcp__computer");
      }
      if (turn.integrations?.agents) {
        const rareOnDemand = claudeRareToolsOnDemand({
          model: injected.model, injected: injected.injected, managed: Boolean(config.managed), env: turnEnvironment,
        });
        rareLaunches.set(threadId, rareOnDemand);
        const byFile = commsTokenByFile(agentsServerLaunch(turn.integrations.agents, rareOnDemand), commsTokenFile(DATA_DIR, threadId, botId));
        mcpServers.agents = byFile.server;
        turnCommsToken = byFile.token;
        allowed.push("mcp__agents");
      }
      if (turn.integrations?.browser) {
        const byFile = tokenByFile({ ...turn.integrations.browser }, toolTokenFile(DATA_DIR, threadId, botId, "browser"), MCP_TOKEN_ENV, MCP_TOKEN_FILE_ENV);
        mcpServers.browser = byFile.server;
        toolTokens.push(byFile.token);
        allowed.push("mcp__browser");
      }
      const botOwned = new Set<string>();
      for (const [name, server] of Object.entries(turn.integrations?.custom ?? {})) {
        if (Object.hasOwn(mcpServers, name)) continue;
        mcpServers[name] = { ...server };
        botOwned.add(name);
      }
      if (isolated && turn.cwd && !turn.guestConfined) {
        for (const [name, server] of Object.entries(await projectMcpServers(turn.cwd, coldStart.forStart(botId, threadId)))) {
          if (Object.hasOwn(mcpServers, name)) continue;
          mcpServers[name] = server;
          botOwned.add(name);
        }
      }
      const budget = resultBudget(turnEnvironment);
      for (const name of turn.toolScope === undefined ? botOwned : Object.keys(mcpServers)) {
        if (!canUseMcpServer(turn.toolScope, name)) { delete mcpServers[name]; continue; }
        const gated = gateServer({ name, server: mcpServers[name], threadId, budget: botOwned.has(name) ? budget : 0, nodeEnv: NODE_ENV_FLAG, toolScope: turn.toolScope });
        if (gated) mcpServers[name] = { ...gated, ...((mcpServers[name] as { alwaysLoad?: unknown })?.alwaysLoad === true ? { alwaysLoad: true } : {}) };
      }
      allowed.splice(0, allowed.length, ...allowed.filter((name) => Object.hasOwn(mcpServers, name.slice("mcp__".length))));
      allowed.push(...laterdogPreallowedTools(turn.integrations?.custom ?? {}, mcpServers));
      let broker: Awaited<ReturnType<typeof createPermissionBroker>> | undefined;
      const socketPath = permissionSocketPath(threadId, botId);
      args.push("--permission-prompt-tool", "mcp__dog__approve");
      const permissionEnv = { ...NODE_ENV_FLAG, ...(turn.toolScope !== undefined ? { LATERDOG_PERMISSION_TOOL_SCOPE: JSON.stringify(turn.toolScope) } : {}) };
      mcpServers.dog = { command: process.execPath, args: [PERM_PROXY_PATH, socketPath], env: permissionEnv, alwaysLoad: true };
      allowed.push("mcp__dog");
      if (turn.guestConfined) allowed.splice(0, allowed.length, ...allowed.filter((name) => name === "mcp__dog" || name === "mcp__agents"));
      const disallowed = disallowedWithOnePlan(config.disallowedTools, !turn.guestConfined && hasSetPlan(mcpServers, turn.toolScope));
      if (disallowed.length) args.push("--disallowedTools", disallowed.join(","));
      let mcpConfigPath: string | null = null;
      if (Object.keys(mcpServers).length) {
        mcpConfigPath = join(mkdtempSync(join(tmpdir(), "laterdog-mcp-")), "mcp.json");
        args.push("--mcp-config", mcpConfigPath);
        args.push("--allowedTools", allowed.join(","));
      }

      const env = environment(turnModel);
      const authSettings = isolated && !injected.injected
        ? readClaudeAuthSettings(env, input.environment) : {};
      const hooks = turn.integrations?.hooks;
      const hookTokenPath = hooks ? hookTokenFile(threadId, botId) : null;
      if (hooks && hookTokenPath) {
        mkdirSync(dirname(hookTokenPath), { recursive: true, mode: 0o700 });
        writeFileAtomicIfChanged(hookTokenPath, hooks.token, { mode: 0o600, durable: false });
        Object.assign(env, claudeHookEnvironment(process.platform, { url: hooks.url, tokenFile: hookTokenPath }, HOOK_HELPER_PATH));
        if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
      }
      for (const name of HOOK_ADDRESS_VARIABLES) if (!(hooks && process.platform === "win32")) delete env[name];
      const settings: Record<string, unknown> = { ...authSettings };
      if (isolated) settings.claudeMdExcludes = machineClaudeMemoryExcludes(env);
      const summaryHook = Boolean(hooks && hookTokenPath && cliVersion && versionAtLeast(cliVersion, CLAUDE_POST_COMPACT_HOOK));
      if (hooks && hookTokenPath) settings.hooks = claudeHookSettings(HOOK_HELPER_PATH, { guardShell: hooks.guardShell === true,
        postCompact: summaryHook,
        target: { url: hooks.url, tokenFile: hookTokenPath } });
      if (turn.guestConfined) settings.permissions = GUEST_CLAUDE_PERMISSIONS;
      const fast = turn.fast === true && modelHasFastMode(turn.model ?? "");
      if (fast) settings.fastMode = true;
      if (turn.reviewerGrant && permissionMode === "auto") settings.autoMode = turn.reviewerGrant;
      const authSettingsPath = mcpConfigPath && Object.keys(settings).length
        ? join(dirname(mcpConfigPath), "auth-settings.json") : null;
      if (authSettingsPath) args.push("--settings", authSettingsPath);
      const cacheLifetime = claudeCacheLifetime(env, Boolean(cliVersion && versionAtLeast(cliVersion, CLAUDE_PICKS_CACHE_LIFETIME)),
        injected.injected ? {} : readClaudeAuthSettings(env, input.environment));
      if (cacheLifetime) env.CLAUDE_CODE_PROMPT_CACHE_TTL = cacheLifetime;
      Object.assign(env, quietWorkEnvironment(turn.quietWork), chatEngineEnvironment(threadId, env));
      Object.assign(env, claudeHelperEnvironment(turnModel, turn.helperModel, { custom: Boolean(config.managed) || injected.injected }));
      Object.assign(env, claudeFamilyEnvironment({ version: cliVersion, newestFirst: STATIC_CLAUDE_MODELS.options.map((option) => option.id), custom: Boolean(config.managed) || injected.injected, env: { ...env, ...authSettings.env } }));
      Object.assign(env, claudeWindowEnvironment({ model: injected.model, injected: injected.injected, env: { ...env, ...authSettings.env } }));
      const cwd = turn.cwd ?? homedir();
      workFolders.set(threadId, cwd);
      const commandCwd = permissionLaunchCwd(cwd);
      const unkeyedFlags = new Set<string>(["--mcp-config", "--settings", ...FLAGS_LEARNED_AFTER_LAUNCH]);
      const keyArgs = args.filter((a, i) => a !== "--forward-subagent-text" && !unkeyedFlags.has(a) && !unkeyedFlags.has(args[i - 1] ?? ""));
      const placement = botId ? remoteEngineChoice(DATA_DIR, botId) : undefined;
      const required = placement?.required === true;
      if (forking && required) replayInsteadOfFork();
      const chosenRemote = placement?.computer && (required || (!turn.guestConfined && !forking));
      const argsParts = Object.fromEntries(Object.entries({
        args: keyArgs,
        system: turn.systemStable ?? turn.system ?? null,
        mcpServers,
        cwd,
        model: injected.model ?? null,
        base: env.ANTHROPIC_BASE_URL ?? null,
        configDir: env.CLAUDE_CONFIG_DIR ?? null,
        hooks: Boolean(hooks),
        fast,
        quiet: Boolean(turn.quietWork),
        helpers: env.CLAUDE_CODE_SUBAGENT_MODEL ?? null,
        reviewerGrant: permissionMode === "auto" ? turn.reviewerGrant ?? null : null,
        placement: required ? "required-computer" : chosenRemote ? "computer" : "home",
        auth: createHash("sha256").update(JSON.stringify({
          settings: authSettings,
          env: Object.fromEntries(CLAUDE_ACCOUNT_ENV_KEYS.map((key) => [key, env[key]])),
        })).digest("hex"),
      }).map(([key, value]) => [key, JSON.stringify(value)]));
      const argsKey = JSON.stringify(argsParts);

      const cleanupUnownedLaunch = () => {
        broker?.close();
        broker = undefined;
        if (mcpConfigPath) {
          try {
            rmSync(dirname(mcpConfigPath), { recursive: true, force: true });
          } catch {}
          mcpConfigPath = null;
        }
        if (systemPromptPath) {
          removePrivateTempDir(systemPromptPath);
          systemPromptPath = null;
        }
        try { checkStart(); retryState.delete(threadId); } catch {}
      };

      try {
        startPhases.mark(threadId, "launch files");
        await claudeRefreshGate.enter(env);
        startPhases.mark(threadId, "sign-in gate");
        checkStart();
        const live = sessions.get(threadId);
        if (!turn.sessionReset && live && !live.turn && !live.idleCompaction && !live.closing && live.child.exitCode === null && live.argsKey === argsKey && (!sessionId || sessionId === live.sessionId)) {
          if (ahead) {
            cleanupUnownedLaunch();
            armIdle(threadId);
            return { turnId };
          }
          rememberTurn(threadId, turn, live.sessionId);
          wakeEngine(threadId, live);
          live.helpers.beginTurn();
          live.helperTurnId = turnId;
          live.turn = { turnId, input: turn, retryAbort, settled: false, sawStreamDelta: false, awaitingInit: true, pendingSteers: new Map(), deferred: null, continuationGrace: null, continuationSilence: null, ...retriedTurn };
          const seenBeforeFirstTurn = live.seenBeforeFirstTurn;
          live.seenBeforeFirstTurn = null;
          for (const tell of seenBeforeFirstTurn ?? []) tell();
          active.set(threadId, { stop: (cause: StopCause = "asked") => {
            if (cause === "asked") live.stopAsked = true;
            if (live.turn) live.turn.stopRequested = true;
            closeSession(threadId, "interrupted");
            retry.cancelled = true;
            retryAbort.abort();
            stopSession(live);
          }, turnId, broker: live.broker });
          emit({ ...base(threadId, turnId), type: "turn.started" });
          live.nativeActivity.beginTurn();
          const { note, seen } = claudeContextNote(turn, live.volatile);
          const message = note ? claudeUserMessage(withVolatileNote(turn.text, note), turn.images) : promptMsg;
          live.volatile = seen;
          rememberVolatile(threadId, live);
          const running = live.turn;
          writeTurnCommsToken([turnCommsToken, ...toolTokens]);
          if (!(await writeUser(live, threadId, message))) {
            if (!running?.stopRequested) closeSession(threadId, "stdin write failed");
          } else replyTiming.promptSent(threadId, { warm: true, effort: turn.effort });
          startPhases.end(threadId, "prompt sent to warm engine");
          if (mcpConfigPath) {
            try {
              rmSync(dirname(mcpConfigPath), { recursive: true, force: true });
            } catch {}
          }
          return { turnId };
        }
        if (live) {
          const changed = Object.keys(argsParts).filter((key) => live.argsParts[key] !== argsParts[key]);
          if (!leaving(live) && (live.turn || live.idleCompaction || live.helpers.running())) throw new Error("The previous engine is still working.");
          appendNative(threadId, { dir: "out", source: "claude.session", msg: turn.sessionReset ? { close: "context reset" } : { changed } });
          const servers = changed.includes("mcpServers") ? toolServerChanges(live.argsParts.mcpServers, argsParts.mcpServers) : "";
          const groups = changed.includes("system") ? promptChanges(live.argsParts.system, argsParts.system) : "";
          replyTiming.restarted(threadId, turn.sessionReset ? "context reset" : `changed ${changed.join(", ")}`);
          notePlacement(DATA_DIR, `[engine] ${threadId.slice(0, 8)} restarts: ${turn.sessionReset ? "context reset" : `changed ${changed.join(", ")}${groups ? ` (instructions: ${groups})` : ""}${servers ? ` (tools: ${servers})` : ""}`}`);
          await warmEngines.retire(ownershipKey(threadId), live);
          checkStart();
        }
        writeTurnCommsToken([turnCommsToken, ...toolTokens]);
        startPhases.mark(threadId, "engine checked");
      } catch (error) {
        cleanupUnownedLaunch();
        throw error;
      }

      try {
        checkStart();
        const launchSystem = turn.systemStable ?? turn.system;
        const helperContract = helperContractWanted(config.cli, cliVersion && claudeCliSupports(cliVersion, SUBAGENT_PROMPT_FLAG) ? cliVersion.join(".") : null);
        if (launchSystem || helperContract) systemPromptPath = join(mkdtempSync(join(tmpdir(), "laterdog-system-")), "prompt.txt");
        if (launchSystem && systemPromptPath) {
          writeFileSync(systemPromptPath, launchSystem, { mode: 0o600 });
          args.push("--append-system-prompt-file", systemPromptPath);
        }
        if (helperContract && systemPromptPath) args.push(...helperContractArgs(dirname(systemPromptPath)));
        if (socketPath) {
          const askTools = new Map<string, string | undefined>();
          broker = await createPermissionBroker({
            socketPaths: brokerSocketCandidates(threadId, botId),
            isActive: () => Boolean(sessions.get(threadId)?.turn),
            onAsk: (ask) => {
              const eventTurnId = sessions.get(threadId)?.turn?.turnId ?? turnId;
              askTools.set(ask.id, typeof ask.tool === "string" ? ask.tool : undefined);
              const nativeMode = sessions.get(threadId)?.nativePermissionMode ?? null;
              const nativeReview =
                permissionMode === "auto" && nativeMode !== null
                  ? nativeMode === "auto" ? "active" : "inactive"
                  : undefined;
              const questions = askQuestions(ask);
              emit({
                ...base(threadId, eventTurnId),
                nativeActorId: sessions.get(threadId)?.nativeActivity.actorForRequest(ask),
                type: "request.opened",
                requestId: ask.id,
                requestType: ask.kind,
                tool: ask.tool,
                summary: askSummary(ask),
                input: askedFields(ask.input),
                callDigest: ask.kind === "permission" ? callDigest(ask.tool, ask.input) : undefined,
                wholeInput: ask.kind === "permission" && ask.tool === "WebSearch" && ask.input && typeof ask.input === "object" && !Array.isArray(ask.input) ? ask.input : undefined,
                command: ask.kind === "permission" && ask.tool === "Bash"
                  ? permissionCommand(ask.input.command, commandCwd()) : undefined,
                requiresExplicitApproval: ask.kind === "permission" && ask.tool === "Bash" && ask.input.dangerouslyDisableSandbox === true || undefined,
                nativeReview,
                approvalScope:
                  typeof ask.tool === "string" && controlsHost && ask.tool.startsWith("mcp__computer")
                    ? "local-computer"
                    : undefined,
                questions: questions ?? undefined,
                choices: questions ? questionChoices(questions) : parseChoices(ask.input?.choices),
              });
            },
            onResolve: (resolved) => {
              const eventTurnId = sessions.get(threadId)?.turn?.turnId ?? turnId;
              emit({
                ...base(threadId, eventTurnId),
                nativeActorId: sessions.get(threadId)?.nativeActivity.actorForRequest(resolved),
                type: "request.resolved",
                requestId: resolved.id,
                behavior: resolved.behavior,
                source: resolved.source,
                approvalScope:
                  controlsHost && typeof askTools.get(resolved.id) === "string" && askTools.get(resolved.id)!.startsWith("mcp__computer") ? "local-computer" : undefined,
              });
              askTools.delete(resolved.id);
            },
          });
          if (broker.socketPath !== socketPath && mcpConfigPath) {
            mcpServers.dog = { command: process.execPath, args: [PERM_PROXY_PATH, broker.socketPath], env: permissionEnv, alwaysLoad: true };
          }
        }

        if (mcpConfigPath) {
          writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers }), { mode: 0o600 });
        }
        if (authSettingsPath) {
          writeFileSync(authSettingsPath, JSON.stringify(settings), { mode: 0o600 });
        }
        if (forking) args.push(...claudeForkArgs(forking, newSessionId!));
        else if (sessionId) args.push(...claudeResumeArgs(sessionId, cliVersion));
        else args.push("--session-id", newSessionId!);
      } catch (error) {
        cleanupUnownedLaunch();
        throw error;
      }

      if (relaunch && retry.cancelled) {
        cleanupUnownedLaunch();
        if (active.get(threadId)?.turnId === turnId) active.delete(threadId);
        emit({ ...base(threadId, turnId), type: "turn.completed", ok: false, stopReason: "interrupted", cost: null });
        return { turnId };
      }

      let child: ReturnType<typeof spawnCli>;
      try {
        checkStart();
        startPhases.mark(threadId, "tools and permissions");
        await warmEngines.vacated(ownershipKey(threadId), RELAY_SELF_STOP_MS + 4_000);
        startPhases.mark(threadId, "earlier engine left");
        const local = () => {
          warmEngines.makeRoom(ENGINE_BYTES);
          return spawnCli(config.cli, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
        };
        const opener = engineOpener();
        let remote: ReturnType<typeof planClaudeRemote> | null = null;
        if (required && !opener) throw new Error("Claude could not start on this dog's computer. The computers service is unavailable. No prompt was sent.");
        if (chosenRemote && !opener) notePlacement(DATA_DIR, `[engine] ${botId!.slice(0, 8)} ${threadId.slice(0, 8)} stays on the home: no cloud computer opener in this server`);
        if (opener && chosenRemote) {
          const cliCommand = resolveCli(config.cli, args, env).command;
          if (!config.managed) {
            try { await lendableClaudeSignIn(instanceId, cliCommand, env, input.displayName); }
            catch (error) { if (required) throw error; }
            checkStart();
            startPhases.mark(threadId, "sign-in lent");
          }
          try {
            const botFolder = await botFolderPresent(DATA_DIR, botId!, coldStart.forStart(botId, threadId));
            remote = planClaudeRemote({ botId: botId!, botFolder, threadId, sessionId: (sessionId ?? newSessionId)!, cliCommand,
              args, cwd, env, managed: Boolean(config.managed), required, dataDir: DATA_DIR, proxyPath: opener.proxyPath, remoteBase: opener.remoteBase, freshWhenMissing: poolChosen(DATA_DIR, botId!) });
          } catch (error) { remote = { stay: `launch could not be mirrored: ${(error as Error).message}` }; }
          if (required && "stay" in remote) throw new Error(`Claude could not start on this dog's computer. ${remote.stay}. No prompt was sent.`);
          if ("stay" in remote) notePlacement(DATA_DIR, `[engine] ${botId!.slice(0, 8)} ${threadId.slice(0, 8)} stays on the home: ${remote.stay}`);
        }
        startPhases.end(threadId, "engine opening");
        child = remote && "plan" in remote
          ? spawnPlacedEngine(remote.plan, (plan, signal) => opener!.open(botId!, plan, signal), required ? undefined : local, (where, why, steps) =>
            notePlacement(DATA_DIR, `[engine] ${botId!.slice(0, 8)} ${threadId.slice(0, 8)} runs on the ${where === "computer" ? "dog's cloud computer" : "home"}${why ? ` (${why})` : ""}${steps ? `; start: ${steps}` : ""}`), undefined,
            { openBudgetMs: opener!.openBudgetMs, onNotice: (message) => notePlacement(DATA_DIR, `[engine] ${botId!.slice(0, 8)} ${threadId.slice(0, 8)} ${message}`), ...(ahead ? {} : { onWaiting: (wait) => emit({ ...base(threadId, turnId), ...engineWaitEvent(wait) }) }) }) as unknown as ReturnType<typeof spawnCli>
          : local();
        coldStart.started(botId);
      } catch (error) {
        cleanupUnownedLaunch();
        throw error;
      }
      let markClosed!: () => void;
      const helperMaxMs = helperLimitMs(input.environment.LATERDOG_HELPERS_MAX_MS ?? process.env.LATERDOG_HELPERS_MAX_MS);
      const session: Session = {
        closed: new Promise<void>((resolve) => { markClosed = resolve; }),
        child,
        broker,
        mcpConfigPath,
        systemPromptPath,
        argsKey,
        argsParts,
        volatile: claudeSeenVolatile(turn),
        sessionId: sessionId ?? newSessionId,
        sawInit: false,
        passedHelperFlag: args.includes(SUBAGENT_PROMPT_FLAG),
        nativePermissionMode: null,
        replaysUserMessages,
        turn: ahead ? null : { turnId, input: turn, retryAbort, settled: false, sawStreamDelta: false, pendingSteers: new Map(), deferred: null, continuationGrace: null, continuationSilence: null, ...retriedTurn },
        helperTurnId: turnId,
        helpers: new ClaudeTasks((helper) => emit({ ...base(threadId, session.turn?.turnId ?? session.helperTurnId), type: "helper.updated", helper })),
        seenBeforeFirstTurn: ahead ? [] : null,
        nativeActivity: new ClaudeNativeActivity((observation) => {
          const tell = () => emit({ ...base(threadId, session.turn?.turnId ?? session.helperTurnId), type: "native.observed", observation });
          const waiting = session.seenBeforeFirstTurn;
          if (!waiting) return tell();
          if (waiting.length < SEEN_BEFORE_FIRST_TURN) waiting.push(tell);
        }, { version: cliVersion?.join("."), sessionId: sessionId ?? newSessionId ?? undefined }),
        contextAsk: new EngineContextAsk((line) => writeEngineLine(child.stdin, line)),
        helperLimit: new HelperLimit({
          maxMs: helperMaxMs,
          waitMs: helperStopWaitMs(input.environment.LATERDOG_HELPER_STOP_WAIT_MS ?? process.env.LATERDOG_HELPER_STOP_WAIT_MS),
          helpers: () => session.helpers.limited(),
          askToStop: (taskId) => { void writeEngineLine(child.stdin, stopHelperRequest(taskId)); },
          stopped: (label, taskId) => {
            const stops = session.helpers.noteLimitStop(taskId);
            emit({ ...base(threadId, currentTurnId()), type: "runtime.notice", message: helperStoppedAtLimitLine(label, helperMaxMs) });
            if (sessions.get(threadId) === session) void steer(threadId, helperStoppedNote(label, helperMaxMs, stops));
          },
          wouldNotStop: (label) => {
            session.helperLimitReached = true;
            emit({ ...base(threadId, currentTurnId()), type: "runtime.error", message: helperWouldNotStopLine(label, helperMaxMs), written: true });
            const runningTurn = active.get(threadId);
            if (runningTurn) runningTurn.stop("helper limit");
            else { closeSession(threadId, "helper time limit"); stopSession(session); }
          },
        }),
        repliedSinceResult: false,
        closing: false,
        stderr: "",
        costTotal: undefined,
      };
      sessions.set(threadId, session);
      if (!ahead) rememberTurn(threadId, turn, session.sessionId);
      warmEngines.own(ownershipKey(threadId), session, {
        adapter: adapterOwner,
        idle: () => leaving(session) || (!session.turn && !session.idleCompaction && !session.helpers.running()),
        drain: () => drainSession(threadId, session),
        abandon: () => {
          notePlacement(DATA_DIR, `[engine] ${threadId.slice(0, 8)} starts a new engine: the old one's stop was not confirmed twice`);
          try { session.child.kill("SIGKILL"); } catch {}
          if (sessions.get(threadId) === session) sessions.delete(threadId);
        },
      });

      const settle = (
        ok: boolean,
        stopReason: string | null,
        total: number | null = null,
        usage?: { input: number; output: number; cachedInput?: number; cachedWrite?: number },
      ) => {
        const t = session.turn;
        if (!t || t.settled) return;
        t.settled = true;
        session.helperLimit.close();
        if (session.helpers.running()) {
          session.nativeActivity.stopAll();
          closeSession(threadId, "helpers stopped at turn end");
          stopSession(session);
        }
        if (t.continuationGrace) {
          clearTimeout(t.continuationGrace);
          t.continuationGrace = null;
        }
        if (t.continuationSilence) {
          clearTimeout(t.continuationSilence);
          t.continuationSilence = null;
        }
        session.broker?.pause();
        if (session.mcpConfigPath) {
          try {
            rmSync(dirname(session.mcpConfigPath), { recursive: true, force: true });
          } catch {}
          session.mcpConfigPath = null;
        }
        if (session.systemPromptPath) {
          if (removePrivateTempDir(session.systemPromptPath)) session.systemPromptPath = null;
        }
        active.delete(threadId);
        session.turn = null;
        retryState.delete(threadId);
        carried.delete(threadId);
        if (stopReason === "update_required") closeSession(threadId, "update required");
        const cost = turnCostFromRunningTotal(total, session.costTotal ?? null);
        if (total !== null) session.costTotal = total;
        if (t.signInRetry) {
          const outcome = ok ? "ok" : stopReason === "interrupted" ? "stopped" : t.authFailed ? "failed-again" : "failed-other";
          noteAccount("retried-same", instanceId, { cause: t.signInRetry, outcome, stopReason: stopReason ?? null }, { threadId, botId });
        }
        const forkPoint = ok && session.sessionId && session.lastChainUuid ? { session: session.sessionId, at: session.lastChainUuid } : undefined;
        emit({ ...base(threadId, t.turnId), type: "turn.completed", ok, stopReason, cost, ...(usage ? { usage } : {}), ...(forkPoint ? { forkPoint } : {}) });
        if (session.child.exitCode === null && !session.closing) armIdle(threadId);
      };
      const settleResult = (result: NativeTurnResult) => settle(result.ok, result.stopReason, result.cost, result.usage);
      const currentTurnId = () => session.turn?.turnId ?? session.helperTurnId;
      const continueAfterHelpers = (note = "Your background helpers have finished. Review their reported results, complete the original request, and reply. Do not repeat work that is already complete."): boolean => {
        const held = session.turn;
        if (!held?.deferred || held.settled || held.stopRequested || session.helpers.backgroundRunning()) return false;
        if (session.helpers.continuationLimitReached()) {
          emit({ ...base(threadId, held.turnId), type: "runtime.error", message: "Your dog reached the limit for consecutive helper rounds. Check its reported results before continuing." });
          settle(false, "helper_continuation_limit");
          return true;
        }
        if (!session.helpers.takeContinuation()) return false;
        void writeUser(session, threadId, claudeUserMessage(note, undefined)).then((written) => {
          if (!written && session.turn === held && !held.settled) {
            emit({ ...base(threadId, held.turnId), type: "runtime.error", message: "Your helpers finished, but their results could not be delivered to the dog." });
            settle(false, "helper_continuation_failed");
          }
        });
        return true;
      };
      const recoverRefreshLock = (frame: { is_error?: unknown; result?: unknown }): boolean => {
        const held = session.turn;
        if (!held || held.settled || !(held.refreshLock?.failed || claudeRefreshLockResult(frame))) return false;
        const state = held.refreshLock ??= { failed: false, retries: 0 };
        if (held.stopRequested || session.closing) return false;
        const waiting = () => session.turn === held && !held.settled && !held.stopRequested && !session.closing;
        if (retryClaudeRefreshLock(state, {
          delayScale: retryScale,
          signal: held.retryAbort.signal,
          stillWaiting: waiting,
          resend: () => writeUser(session, threadId, claudeUserMessage(held.input.text, held.input.images)),
          resendFailed: () => settle(false, "stdin_write_failed"),
        })) return true;
        const spent = signInRetriesSpent(held.signInRetries, "refresh-lock-busy", claudeHomeSignInStamp(instanceId, env), Date.now());
        if (retriesOnSameAccount({ cause: "refresh-lock-busy", spent, signedInAtHome: () => false })) {
          held.freshSignIn = "refresh-lock-busy";
          return false;
        }
        held.authFailed = true;
        emit({ ...base(threadId, held.turnId), type: "runtime.error", message: claudeSignInAgainMessage(input.displayName), setup: true, cause: "refresh-lock-busy" });
        return false;
      };
      const relaunchWithFreshSignIn = (failed: boolean): boolean => {
        const held = session.turn;
        if (!held?.freshSignIn || held.settled || held.stopRequested || session.closing) return false;
        if (!failed) {
          held.freshSignIn = undefined;
          return false;
        }
        appendNative(threadId, { dir: "out", source: "claude.session", msg: { hold: `result: ${held.freshSignIn}; starting a fresh engine on the same account` } });
        void killCliTree(session.child);
        return true;
      };
      const noteCostState = (total: unknown, modelUsage: unknown, usage: Parameters<typeof restoredCostBase>[2]) => {
        const state = claudeCostSnapshot(total, modelUsage);
        if (!state) return;
        if (session.costTotal === undefined) {
          session.costTotal = session.sessionId
            ? restoredCostBase(readCostHistory()[session.sessionId] ?? [], state, usage)
            : null;
        }
        if (session.sessionId) recordCostState(session.sessionId, state);
      };

      const startTimeline = () => session.child instanceof EngineProcess ? session.child.startTimeline : null;
      const handleLine = (line: string) => {
        if (session.closing) return;
        let o: any;
        try {
          o = JSON.parse(line);
        } catch {
          return;
        }
        if (o?.type === "keep_alive" || session.contextAsk.receive(o)) return;
        appendNative(threadId, { dir: "in", source: "claude.sdk.message", msg: o?.type === "user" && o.isReplay === true && o.message ? diagnosticClaudeUserMessage(o) : o });
        if (claudeChildMessage(o) || !claudeRefreshLockFrame(o, firstText(o.message?.content))) session.nativeActivity.receive(o);
        if (claudeChildMessage(o) && (o.type === "assistant" || o.type === "user" || o.type === "stream_event")) {
          if (o.type === "assistant") {
            for (const b of Array.isArray(o.message?.content) ? o.message.content : []) {
              if (b.type !== "tool_use") continue;
              if (o.parent_tool_use_id) session.helpers.noteStep(o.parent_tool_use_id, helperStep(b.name, b.input));
              enginePlans.callers.note(b.id, "helper");
            }
          }
          return;
        }
        if (session.turn && !session.turn.dispatchRecorded && (o.type === "assistant" || o.type === "stream_event" || o.type === "result")) {
          session.turn.dispatchRecorded = true;
          recordEngineTurn(DATA_DIR, DRIVER_KIND, instanceId, session.turn.input, session.turn.turnId, acceptedEnginePlacement(session.child));
        }
        if ((o.type === "assistant" || o.type === "user") && typeof o.uuid === "string" && o.uuid) session.lastChainUuid = o.uuid;
        if (session.turn?.continuationSilence && !(o.type === "system" && o.subtype === "init") && !(o.type === "user" && o.isReplay === true)) {
          clearTimeout(session.turn.continuationSilence);
          session.turn.continuationSilence = null;
        }
        switch (o.type) {
          case "system":
            if (session.helpers.receive(o)) {
              if (session.helpers.running()) wakeEngine(threadId, session);
              session.helperLimit.check();
              break;
            }
            if (o.subtype === "init") {
              const tools: unknown[] = Array.isArray(o.tools) ? o.tools : [];
              if (session.turn?.input.guestConfined && (o.permissionMode !== "default" || tools.some((tool) => typeof tool === "string" && GUEST_FORBIDDEN_TOOLS.has(tool)))) {
                emit({ ...base(threadId, currentTurnId()), type: "runtime.error", message: withWhy("This Claude Code kept its shell, so it can't run this turn. Update Claude Code.", session.turn?.input.confinedWhy) });
                session.closing = true;
                stopSession(session);
                break;
              }
              if (required && o.session_id !== session.sessionId) {
                emit({ ...base(threadId, currentTurnId()), type: "runtime.error", message: "Claude opened a different native session on its computer. The chat was stopped." });
                settle(false, "session_mismatch");
                session.closing = true;
                stopSession(session);
                break;
              }
              session.sawInit = true;
              startTimeline()?.mark("ready");
              replyTiming.mark(threadId, "engineReady");
              if (session.turn) session.turn.awaitingInit = false;
              if (session.turn && typeof o.model === "string") session.turn.usageModel = o.model;
              session.nativePermissionMode = typeof o.permissionMode === "string" ? o.permissionMode : null;
              if (typeof o.session_id === "string") {
                session.sessionId = o.session_id;
                rememberVolatile(threadId, session);
              }
              const held = session.turn;
              if (held?.continuationGrace) {
                clearTimeout(held.continuationGrace);
                held.continuationGrace = null;
                if (held.continuationSilence) clearTimeout(held.continuationSilence);
                held.continuationSilence = setTimeout(() => {
                  if (session.turn !== held || held.settled || !held.deferred) return;
                  if (held.stopRequested || session.closing) return;
                  held.continuationSilence = null;
                  emit({
                    ...base(threadId, held.turnId),
                    type: "runtime.error",
                    message: "Claude began a steered message but went silent; the turn was closed.",
                  });
                  settleResult(held.deferred);
                }, STEERED_CONTINUATION_SILENCE_MS * steerSilenceScale());
                held.continuationSilence.unref?.();
              }
              emit({ ...base(threadId, currentTurnId()), type: "session.started", sessionId: o.session_id, model: o.model, ...(retry.rebuilt ? { rebuilt: true } : {}) });
            } else if (o.subtype === "thinking_tokens") {
              emit({ ...base(threadId, currentTurnId()), type: "item.updated", itemType: "reasoning", tokens: o.estimated_tokens });
            } else if (o.subtype === "model_refusal_fallback") {
              const change = claudeModelChange(o);
              if (change) emit({ ...base(threadId, currentTurnId()), type: "model.changed", ...change });
            } else {
              const compaction = claudeCompactionEvent(o);
              if (compaction?.type === "session.compacted" && compaction.ok && !compaction.skipped) {
                session.volatile = null;
                rememberVolatile(threadId, session);
              }
              const idle = !session.turn ? session.idleCompaction : undefined;
              if (idle && compaction?.type === "session.compacted") {
                idle.compacted = { ...idle.compacted, ...compaction, preTokens: compaction.preTokens ?? idle.compacted?.preTokens, postTokens: compaction.postTokens ?? idle.compacted?.postTokens };
                if (compaction.trigger) compaction.trigger = "auto";
              }
              if (compaction) emit({ ...base(threadId, currentTurnId()), ...compaction, ...(compaction.type === "session.compacting" && summaryHook ? { summaryHook } : {}) });
            }
            break;
          case "stream_event": {
            if (o.parent_tool_use_id) break;
            replyTiming.mark(threadId, "modelAnswered");
            const ev = o.event ?? {};
            if (ev.type === "message_start") startTimeline()?.mark("model answered");
            if (ev.type !== "content_block_delta") break;
            const d = ev.delta ?? {};
            if (d.type === "text_delta" && typeof d.text === "string" && d.text) {
              const firstWords = startTimeline()?.firstWords();
              if (firstWords) notePlacement(DATA_DIR, `[engine] ${botId?.slice(0, 8) ?? "-"} ${threadId.slice(0, 8)} ${firstWords}`);
              const words = (session.turn?.sawStreamDelta ? "" : session.turn?.heldWords ?? "") + d.text;
              if (session.turn && !session.turn.sawStreamDelta && couldBecomeStopNotice(words)) {
                session.turn.heldWords = words;
                break;
              }
              if (session.turn) {
                session.turn.sawStreamDelta = true;
                session.turn.heldWords = undefined;
              }
              emit({ ...base(threadId, currentTurnId()), type: "content.delta", streamKind: "assistant_text", delta: words });
            } else if (d.type === "thinking_delta" && typeof d.thinking === "string" && d.thinking) {
              emit({ ...base(threadId, currentTurnId()), type: "content.delta", streamKind: "reasoning_text", delta: d.thinking });
            }
            break;
          }
          case "assistant": {
            const msg = o.message ?? {};
            const text = firstText(msg.content);
            if (claudeRefreshLockFrame(o, text)) {
              if (session.turn) (session.turn.refreshLock ??= { failed: false, retries: 0 }).failed = true;
              break;
            }
            if (claudeAuthFailure(o, text)) {
              const cause = signInCause(text);
              const held = session.turn;
              const stamp = () => claudeHomeSignInStamp(instanceId, env);
              if (held && retriesOnSameAccount({ cause, spent: signInRetriesSpent(held.signInRetries, cause, stamp(), Date.now()), signedInAtHome: () => claudeSignedInAtHome(instanceId, env), heldAtHome: () => stamp() !== null })) {
                held.freshSignIn = cause;
                held.freshSignInText = text;
                held.freshSignInStamp = stamp();
                break;
              }
              if (held) held.authFailed = true;
              emit({ ...base(threadId, currentTurnId()), type: "runtime.error", message: claudeSignInWords(cause, text, input.displayName), setup: true, cause });
              break;
            }
            if (claudeVersionTooOld(o, text)) {
              if (session.turn) session.turn.updateRequired = true;
              emit({ ...base(threadId, currentTurnId()), type: "runtime.error", message: text, setup: true, claudeUpdate: true });
              break;
            }
            const limit = claudeUsageLimit(o, text, Date.now(), session.turn?.rateLimit);
            if (limit) {
              if (session.turn) session.turn.usageLimited = true;
              emit({
                ...base(threadId, currentTurnId()),
                type: "runtime.error",
                message: text.trim() || "This Claude account reached its usage limit.",
                terminal: true,
                quota: limit,
              });
              break;
            }
            if (!o.parent_tool_use_id && claudeModelAnswered(o)) {
              replyTiming.mark(threadId, "modelAnswered");
              if (session.turn) {
                session.turn.usageLimited = false;
                delete session.turn.rateLimit;
              }
            }
            if (!o.parent_tool_use_id && text.trim() && claudeApiErrorFrame(o)) {
              if (session.turn) session.turn.failureShown = true;
              emit({ ...base(threadId, currentTurnId()), type: "runtime.error", message: text.trim() });
              break;
            }
            if (session.turn && !o.parent_tool_use_id && text) session.turn.heldWords = undefined;
            if (text.trim() && !o.parent_tool_use_id && !enginePlaceholder(msg, text)) session.repliedSinceResult = true;
            if (text.trim() && !enginePlaceholder(msg, text)) {
              const synthetic = o.is_api_error_message === true || typeof o.error === "string" ? { synthetic: true } : {};
              if (!session.turn?.sawStreamDelta) {
                emit({ ...base(threadId, currentTurnId()), ...synthetic, type: "content.delta", streamKind: "assistant_text", delta: text });
              }
              if (session.turn) session.turn.sawStreamDelta = false;
              emit({ ...base(threadId, currentTurnId()), ...synthetic, type: "item.completed", itemType: "assistant_text", text });
            }
            for (const b of Array.isArray(msg.content) ? msg.content : []) {
              if (b.type === "tool_use" && o.parent_tool_use_id) session.helpers.noteStep(o.parent_tool_use_id, helperStep(b.name, b.input));
              if (b.type === "tool_use") enginePlans.callers.note(b.id, o.parent_tool_use_id ? "helper" : "dog");
              if (b.type === "tool_use" && !o.parent_tool_use_id && session.turn) session.turn.startedWork = true;
              const engineSteps = b.type === "tool_use" && b.name === "TodoWrite" && !o.parent_tool_use_id ? todoWriteSteps(b.input) : null;
              if (engineSteps) enginePlans.report(threadId, engineSteps);
              if (b.type === "tool_use") {
                emit({
                  ...base(threadId, currentTurnId()),
                  type: "item.started",
                  itemType: "tool",
                  itemId: b.id,
                  title: b.name,
                  summary: commandSummary(b.input),
                  input: toolDetailPreview(b.input),
                  inputDigest: toolInputDigest(b.input, b.name),
                  touches: claudeToolTouch(b.name, b.input),
                });
              }
            }
            if (msg.usage) {
              const contextTokens = (msg.usage.input_tokens || 0) + (msg.usage.cache_read_input_tokens || 0) + (msg.usage.cache_creation_input_tokens || 0);
              if (session.turn) {
                session.turn.contextTokens = contextTokens;
                if (typeof msg.model === "string") session.turn.usageModel = msg.model;
              }
              emit({
                ...base(threadId, currentTurnId()),
                type: "thread.token-usage.updated",
                input: (msg.usage.input_tokens || 0) + (msg.usage.cache_read_input_tokens || 0),
                output: msg.usage.output_tokens || 0,
                ...(typeof msg.usage.cache_read_input_tokens === "number"
                  ? { cachedInput: msg.usage.cache_read_input_tokens }
                  : {}),
                ...(typeof msg.usage.cache_creation_input_tokens === "number"
                  ? { cachedWrite: msg.usage.cache_creation_input_tokens }
                  : {}),
                contextTokens,
              });
            }
            break;
          }
          case "rate_limit_event": {
            noteLiveReading(instanceId, claudeLiveReading(o.rate_limit_info));
            const rejected = rejectedRateLimit(o.rate_limit_info);
            if (rejected && session.turn) session.turn.rateLimit = rejected;
            break;
          }
          case "user": {
            if (o.isReplay === true) {
              const steers = session.turn?.pendingSteers;
              if (typeof o.uuid === "string" && steers?.has(o.uuid)) {
                const sent = steers.get(o.uuid);
                steers.delete(o.uuid);
                sent?.read?.();
              }
              break;
            }
            for (const b of Array.isArray(o.message?.content) ? o.message.content : []) {
              if (b.type === "tool_result") {
                emit({ ...base(threadId, currentTurnId()), type: "item.completed", itemType: "tool", itemId: b.tool_use_id, ok: !b.is_error, ...toolAnswer(b.content) });
                for (const img of extractMcpImages(b.content)) {
                  emit({ ...base(threadId, currentTurnId()), type: "item.completed", itemType: "assistant_image", itemId: b.tool_use_id, data: img.data });
                }
              }
            }
            break;
          }
          case "result": {
            const idle = !session.turn ? session.idleCompaction : undefined;
            if (idle) {
              session.idleCompaction = null;
              const total = typeof o.total_cost_usd === "number" ? o.total_cost_usd : null;
              const costUsd = turnCostFromRunningTotal(total, session.costTotal ?? null);
              if (total !== null) session.costTotal = total;
              const done = idle.compacted;
              idle.resolve(o.is_error === true || done?.ok === false
                ? { kind: "failed", why: done?.error ?? (typeof o.result === "string" && o.result.trim() ? o.result.trim().slice(0, 300) : "the engine could not compact the chat") }
                : !done || done.skipped ? { kind: "skipped", why: "the engine found nothing to compact" }
                  : { kind: "compacted", preTokens: done.preTokens, postTokens: done.postTokens, costUsd,
                    ...(o.usage ? { usage: { input: (o.usage.input_tokens || 0) + (o.usage.cache_read_input_tokens || 0) + (o.usage.cache_creation_input_tokens || 0), output: o.usage.output_tokens || 0,
                      ...(typeof o.usage.cache_read_input_tokens === "number" ? { cachedInput: o.usage.cache_read_input_tokens } : {}) } } : {}) });
              break;
            }
            const replied = session.repliedSinceResult;
            session.repliedSinceResult = false;
            if (o.origin?.kind === "task-notification") {
              if (!replied || !session.turn?.deferred) {
                continueAfterHelpers();
                break;
              }
              session.helpers.markReported();
            }
            const refusal = (sessionId || turn.fork) && session.turn && !session.turn.settled && !session.turn.sawStreamDelta ? claudeResumeRefusal(o) : null;
            if (refusal) {
              session.resumeRefused = refusal;
              appendNative(threadId, { dir: "out", source: "claude.session", msg: { hold: `result: the saved session was refused (${refusal}); rebuilding when the engine exits` } });
              break;
            }
            if (recoverRefreshLock(o)) break;
            if (relaunchWithFreshSignIn(o.is_error === true)) break;
            noteCostState(o.total_cost_usd, o.modelUsage, {
              input: o.usage?.input_tokens || 0,
              cacheRead: o.usage?.cache_read_input_tokens || 0,
              cacheWrite: o.usage?.cache_creation_input_tokens || 0,
              output: o.usage?.output_tokens || 0,
            });
            const native: NativeTurnResult = {
              ok: o.is_error !== true,
              stopReason: session.turn?.authFailed
                ? "auth_required"
                : session.turn?.updateRequired
                  ? "update_required"
                  : session.turn?.usageLimited
                    ? "usage_limit"
                    : o.stop_reason ?? o.terminal_reason ?? (o.is_error === true ? "error_result" : null),
              cost: o.total_cost_usd ?? null,
              ...(o.usage
                ? {
                    usage: {
                      input: (o.usage.input_tokens || 0) + (o.usage.cache_read_input_tokens || 0) + (o.usage.cache_creation_input_tokens || 0),
                      output: o.usage.output_tokens || 0,
                      ...(typeof o.usage.cache_read_input_tokens === "number"
                        ? { cachedInput: o.usage.cache_read_input_tokens }
                        : {}),
                      ...(typeof o.usage.cache_creation_input_tokens === "number"
                        ? { cachedWrite: o.usage.cache_creation_input_tokens }
                        : {}),
                    },
                  }
                : {}),
            };
            const t = session.turn;
            const unhandled = claudeUnansweredError(o);
            if (unhandled && t && !t.settled && !t.authFailed && !t.usageLimited && !t.updateRequired && !t.failureShown) {
              emit({ ...base(threadId, currentTurnId()), type: "runtime.error", message: unhandled });
            }
            const contextWindow = claudeReportedContextWindow(o.modelUsage, t?.usageModel ?? injected.model ?? undefined);
            if (native.usage && contextWindow && t?.contextTokens) {
              emit({ ...base(threadId, currentTurnId()), type: "thread.token-usage.updated", ...native.usage, contextTokens: t.contextTokens, contextWindow });
            }
            const queuedTurns = typeof o.queued_turn_count === "number" ? o.queued_turn_count : 0;
            if (t && !t.settled && session.helpers.backgroundRunning() && native.ok && !t.usageLimited && !t.authFailed && !t.updateRequired) {
              t.deferred = sumNativeTurnResults(t.deferred, native);
              t.heldForHelpers = true;
              if (t.continuationGrace) clearTimeout(t.continuationGrace);
              t.continuationGrace = null;
              break;
            }
            if (t && !t.settled && (queuedTurns > 0 || t.pendingSteers.size > 0)) {
              if (!session.replaysUserMessages) {
                const sent = [...t.pendingSteers.values()];
                t.pendingSteers.clear();
                for (const { read } of sent) read?.();
              }
              t.deferred = sumNativeTurnResults(t.deferred, native);
              t.armGrace = () => {
                if (t.continuationGrace) clearTimeout(t.continuationGrace);
                t.continuationGrace = setTimeout(() => {
                  if (session.turn !== t || t.settled) return;
                  if (t.stopRequested || session.closing) return;
                  t.continuationGrace = null;
                  if (t.deferred) settleResult(t.deferred);
                }, STEERED_CONTINUATION_GRACE_MS * steerGraceScale());
                t.continuationGrace.unref?.();
              };
              t.armGrace();
              appendNative(threadId, { dir: "out", source: "claude.session", msg: { hold: `result: a steered message is still queued (queued_turn_count ${o.queued_turn_count ?? "absent"})` } });
              break;
            }
            if (t && native.ok && !t.usageLimited && !t.authFailed && !t.updateRequired) {
              const earlier = t.deferred;
              t.deferred = sumNativeTurnResults(earlier, native);
              if (continueAfterHelpers()) break;
              t.deferred = earlier;
            }
            settleResult(sumNativeTurnResults(t?.deferred ?? null, native));
            break;
          }
        }
      };

      let buf = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line.trim()) handleLine(line);
        }
      });

      child.stderr.on("data", (c) => {
        session.stderr += c;
        if (session.stderr.length > 8192) session.stderr = session.stderr.slice(-8192);
      });

      child.on("error", (e) => {
        emit({ ...base(threadId, currentTurnId()), type: "runtime.error", ...describeSpawnFailure(e, config.cli) });
        settle(false, "spawn_error");
      });

      let closeFinalized = false;
      const finalizeClose = async (code: number | null) => {
        if (closeFinalized) return;
        const confirmed = await killCliTree(child, 0);
        if (closeFinalized) return;
        closeFinalized = true;
        if (confirmed) warmEngines.release(ownershipKey(threadId), session);
        if (!confirmed) emit({ ...base(threadId, currentTurnId()), type: "runtime.notice", message: leftoverProgramsNotice("Claude Code"), leftRunning: { engine: "Claude Code", group: child.pid } });
        session.helperLimit.close();
        const lostWhy = botId ? poolLossCause(botId, threadId) : null;
        const helpersStopped = helpersStoppedEvent(session.helpers.stopAll(), session.stopAsked === true && lostWhy === null, lostWhy === null ? undefined : whenPoolLost(lostWhy));
        const lossTold = engineLossTold(helpersStopped, lostWhy);
        session.nativeActivity.stopAll();
        if (helpersStopped && !session.helperLimitReached) emit({ ...base(threadId, currentTurnId()), ...helpersStopped });
        if (session.turn?.stopRequested && !session.turn.settled) {
          settle(false, "interrupted");
        } else if (session.turn?.freshSignIn && !session.turn.settled && !(retryState.get(threadId)?.cancelled)) {
          const { turnId, input: turn, retryAbort, freshSignIn: cause, freshSignInText, freshSignInStamp } = session.turn;
          const startedWork = session.turn.sawStreamDelta || session.turn.startedWork === true || session.turn.deferred !== null;
          if (session.replaysUserMessages) carried.set(threadId, [...session.turn.pendingSteers.values()]);
          const retry = retryState.get(threadId) ?? { attempt: 0, cancelled: false };
          session.broker?.close();
          session.broker = undefined;
          if (session.mcpConfigPath) {
            try {
              rmSync(dirname(session.mcpConfigPath), { recursive: true, force: true });
            } catch {}
            session.mcpConfigPath = null;
          }
          if (session.systemPromptPath) {
            removePrivateTempDir(session.systemPromptPath);
            session.systemPromptPath = null;
          }
          sessions.delete(threadId);
          session.turn = null;
          retry.signInRetried = cause;
          retryState.set(threadId, retry);
          active.set(threadId, { stop: () => { retry.cancelled = true; retryAbort.abort(); }, turnId });
          void (async () => {
            const stamp = () => claudeHomeSignInStamp(instanceId, env);
            try {
              const back = await waitForSignIn({
                ready: () => signInReady({ cause, before: retry.signInRetries, refused: freshSignInStamp ?? null, stamp: stamp(), signedInAtHome: claudeSignedInAtHome(instanceId, env), now: Date.now() }),
                renew: () => claudeSignInRefresh.ensure(instanceId, { command: resolveCli(config.cli, [], env).command, env: plainEnvironment(env) }),
                signal: retryAbort.signal,
                delayScale: retryScale,
              });
              if (retry.cancelled || !back) {
                if (active.get(threadId)?.turnId === turnId) active.delete(threadId);
                retryState.delete(threadId);
                carried.delete(threadId);
                if (!retry.cancelled) {
                  noteAccount("retried-same", instanceId, { cause, outcome: "no-new-sign-in" }, { threadId, botId });
                  emit({ ...base(threadId, turnId), type: "runtime.error", message: claudeSignInWords(cause, freshSignInText ?? claudeSignInAgainMessage(input.displayName), input.displayName), setup: true, cause });
                }
                emit({ ...base(threadId, turnId), type: "turn.completed", ok: false, stopReason: retry.cancelled ? "interrupted" : "auth_required", cost: null });
                return;
              }
              retry.signInRetries = noteSignInRetry(retry.signInRetries, stamp(), Date.now());
              const cursor = session.sessionId ?? sessionId ?? undefined;
              const text = freshSignInRetryText(turn.text, startedWork);
              await sendTurn({ ...turn, fork: undefined, sessionReset: false, resumeCursor: cursor, text, ...(text === turn.text ? {} : { images: undefined }) }, turnId);
              carried.delete(threadId);
            } catch (e) {
              if (active.get(threadId)?.turnId === turnId) active.delete(threadId);
              retryState.delete(threadId);
              carried.delete(threadId);
              noteAccount("retried-same", instanceId, { cause, outcome: "could-not-start" }, { threadId, botId });
              emit({ ...base(threadId, turnId), type: "runtime.error", message: e instanceof Error ? e.message : String(e) });
              emit({ ...base(threadId, turnId), type: "turn.completed", ok: false, stopReason: "exit_before_result", cost: null });
            }
          })();
          return;
        } else if (session.turn?.deferred && !session.turn.settled) {
          const held = session.turn.deferred;
          if (session.turn.input.botId) takePoolLoss(session.turn.input.botId, threadId);
          if (session.turn.continuationGrace) {
            settleResult(held);
          } else {
            if (!lossTold) emit({
              ...base(threadId, currentTurnId()),
              type: "runtime.error",
              message: `claude exited ${code} before result${session.stderr ? `: ${session.stderr.trim().slice(-300)}` : ""}`,
            });
            settleResult({ ...held, ok: false, stopReason: "exit_before_result" });
          }
        } else if (session.turn?.usageLimited && !session.turn.settled) {
          retryState.delete(threadId);
          settle(false, "usage_limit");
        } else if (session.turn && !session.turn.settled) {
          const { turnId, input: turn, retryAbort } = session.turn;
          const retry = retryState.get(threadId) ?? { attempt: 0, cancelled: false };
          const message = `claude exited ${code} before result${session.stderr ? `: ${session.stderr.trim().slice(-300)}` : ""}`;
          const verdict = classifyError({ exitCode: code, stderr: message });
          const endedBeforeTurn = session.turn.awaitingInit === true;
          const refusedResume = Boolean(session.resumeRefused) || (Boolean(sessionId || turn.fork) && !session.turn.sawStreamDelta && claudeResumeRefusalInOutput(session.stderr) !== null);
          const refusedHelperFlag = !session.sawInit && helperFlagRefused(config.cli, cliVersion?.join(".") ?? null, session.stderr, session.passedHelperFlag);
          const lostPool = Boolean(turn.botId) && takePoolLoss(turn.botId!, threadId) && retry.attempt < RETRY_MAX_ATTEMPTS - 1;
          if (
            !refusedResume &&
            (!required || refusedHelperFlag || lostPool) &&
            !retry.cancelled &&
            (endedBeforeTurn || refusedHelperFlag || lostPool || (
              code !== 0 &&
              verdict.transient &&
              !session.turn.sawStreamDelta &&
              retry.attempt < RETRY_MAX_ATTEMPTS - 1
            ))
          ) {
            const failedBroker = session.broker;
            session.broker = undefined;
            failedBroker?.pause();
            failedBroker?.close();
            if (session.mcpConfigPath) {
              try {
                rmSync(dirname(session.mcpConfigPath), { recursive: true, force: true });
              } catch {}
              session.mcpConfigPath = null;
            }
            if (session.systemPromptPath) {
              removePrivateTempDir(session.systemPromptPath);
              session.systemPromptPath = null;
            }
            sessions.delete(threadId);
            session.turn = null;
            let delayMs = 0;
            if (!endedBeforeTurn && !refusedHelperFlag) {
              retry.attempt++;
              delayMs = lostPool ? 0 : computeBackoff(retry.attempt - 1);
              emit({
                ...base(threadId, turnId),
                type: "turn.retrying",
                attempt: retry.attempt,
                delayMs,
                reason: lostPool ? POOL_LOST_REASON : verdict.reason,
              });
            }
            void (async () => {
              const wait = interruptibleDelay(delayMs * retryScale, retryAbort.signal);
              await wait.promise;
              if (retry.cancelled) {
                active.delete(threadId);
                retryState.delete(threadId);
                emit({
                  ...base(threadId, turnId),
                  type: "turn.completed",
                  ok: false,
                  stopReason: "interrupted",
                  cost: null,
                });
                return;
              }
              retryState.set(threadId, retry);
              active.set(threadId, { stop: () => { retry.cancelled = true; retryAbort.abort(); }, turnId });
              try {
                const cursor = session.sessionId ?? sessionId ?? undefined;
                await sendTurn(refusedHelperFlag || (turn.fork && !session.sawInit) ? turn : { ...turn, fork: undefined, sessionReset: false, resumeCursor: cursor }, turnId);
              } catch (e) {
                if (active.get(threadId)?.turnId === turnId) active.delete(threadId);
                retryState.delete(threadId);
                emit({
                  ...base(threadId, turnId),
                  type: "runtime.error",
                  message: e instanceof Error ? e.message : String(e),
                });
                emit({
                  ...base(threadId, turnId),
                  type: "turn.completed",
                  ok: false,
                  stopReason: "exit_before_result",
                  cost: null,
                });
              }
            })();
            return;
          }
          const resumeFailure = classifyResumeFailure({
            attempted: Boolean(sessionId || turn.fork),
            rejected: refusedResume || !session.sawInit,
            promptSubmitted: session.sawInit && !refusedResume,
            producedOutput: session.turn.sawStreamDelta,
          });
          if ((!required || refusedResume) && mayReplay(resumeFailure) && !retry.cancelled) {
            const recovery = recoveryPromptFor({
              recoveryText: turn.recoveryText,
              currentText: turn.text,
              failure: resumeFailure,
            });
            session.broker?.close();
            session.broker = undefined;
            if (session.mcpConfigPath) {
              try {
                rmSync(dirname(session.mcpConfigPath), { recursive: true, force: true });
              } catch {}
              session.mcpConfigPath = null;
            }
            if (session.systemPromptPath) {
              removePrivateTempDir(session.systemPromptPath);
              session.systemPromptPath = null;
            }
            sessions.delete(threadId);
            session.turn = null;
            retry.rebuilt = recovery.replayed;
            retryState.set(threadId, retry);
            active.set(threadId, { stop: () => { retry.cancelled = true; retryAbort.abort(); }, turnId });
            emit({
              ...base(threadId, turnId),
              type: "turn.retrying",
              attempt: retry.attempt + 1,
              delayMs: 0,
              reason: RESUME_REJECTED,
            });
            void (async () => {
              try {
                await sendTurn({ ...turn, fork: undefined, resumeCursor: undefined, recoveryText: undefined, text: recovery.text }, turnId);
              } catch (e) {
                if (active.get(threadId)?.turnId === turnId) active.delete(threadId);
                retryState.delete(threadId);
                emit({
                  ...base(threadId, turnId),
                  type: "runtime.error",
                  message: e instanceof Error ? e.message : String(e),
                });
                emit({ ...base(threadId, turnId), type: "turn.completed", ok: false, stopReason: "exit_before_result", cost: null });
              }
            })();
            return;
          }
          retryState.delete(threadId);
          emit({
            ...base(threadId, currentTurnId()),
            type: "runtime.error",
            message,
          });
          settle(false, "exit_before_result");
        }
        warmEngines.forget(session);
        session.broker?.close();
        if (session.mcpConfigPath) {
          try {
            rmSync(dirname(session.mcpConfigPath), { recursive: true, force: true });
          } catch {}
        }
        removePrivateTempDir(session.systemPromptPath);
        if (confirmed && sessions.get(threadId) === session) sessions.delete(threadId);
      };
      child.on("close", (code) => {
        if (!session.closing) notePlacement(DATA_DIR, `[engine] ${threadId.slice(0, 8)} ended by itself (code ${code})`);
        session.finishClose = () => finalizeClose(code);
        void session.finishClose().finally(markClosed);
      });

      if (ahead) {
        retryState.delete(threadId);
        notePlacement(DATA_DIR, `[engine] ${threadId.slice(0, 8)} started ahead of a message`);
        armIdle(threadId);
        return { turnId };
      }
      const stop = (cause: StopCause = "asked") => {
        if (cause === "asked") session.stopAsked = true;
        if (session.turn) session.turn.stopRequested = true;
        closeSession(threadId, "interrupted");
        retry.cancelled = true;
        retryAbort.abort();
        stopSession(session);
      };
      active.set(threadId, { stop, turnId, broker });
      emit({ ...base(threadId, turnId), type: "turn.started" });
      session.nativeActivity.beginTurn();

      const remembered = sessionId ? deliveredVolatile.get(threadId) : undefined;
      const launchNote = turn.systemStable === undefined ? "" : claudeContextNote(turn, remembered?.sessionId === sessionId ? remembered.volatile : null).note;
      const launchMsg = launchNote ? claudeUserMessage(withVolatileNote(turn.text, launchNote), turn.images) : promptMsg;
      const launched = writeUser(session, threadId, launchMsg);
      const unread = carried.get(threadId) ?? [];
      carried.delete(threadId);
      for (const sent of unread) void steer(threadId, sent.text, sent.images, sent.read);
      if (!(await launched)) {
        if (!session.turn?.stopRequested) settle(false, "stdin_write_failed");
        closeSession(threadId, "stdin write failed");
      } else {
        replyTiming.promptSent(threadId, { warm: false, effort: turn.effort });
        rememberVolatile(threadId, session);
      }

      return { turnId };
    };

    const steer = async (threadId: string, text: string, images?: readonly ClaudeImage[], onRead?: () => void): Promise<SteerOutcome> => {
      const s = sessions.get(threadId);
      if (!s || !s.turn || s.turn.settled || s.closing || s.child.exitCode !== null) return "refused";
      const turn = s.turn;
      const id = randomUUID();
      turn.pendingSteers.set(id, { read: onRead, text, images });
      if (!(await writeUser(s, threadId, { ...claudeUserMessage(text, images), uuid: id }))) {
        turn.pendingSteers.delete(id);
        return "refused";
      }
      if (!turn.settled && turn.continuationGrace) turn.armGrace?.();
      return "steered";
    };

    const login = new ClaudeLoginController({ cli: config.cli, environment, onAuthenticated: async () => { await refreshModels(); } });

    let lastAnswered: ProviderSnapshot | null = null;
    const snapshot = async (): Promise<ProviderSnapshot> => {
      const env = environment();
      const read = await readCliVersionOf(config.cli, env);
      if (!("version" in read)) return "starting" in read && lastAnswered ? lastAnswered : unreadCli(config.cli, read);
      const version = read.version;
      cliVersion = parseClaudeCliVersion(version);
      cliVersionChecked = true;
      if (version !== cliHelpVersion) await readCliHelp(version, env);
      const update = claudeCliUpdate(version, config.cli);
      const warning = claudeInheritWarning(env);
      if (config.requireApiKey) {
        if (!input.environment.ANTHROPIC_API_KEY) return { state: "unavailable", version, reason: NO_ANTHROPIC_KEY };
        return { state: "available", version, authenticated: true, account: { method: "api-key" }, ...(update ? { update } : {}), ...(warning ? { warning } : {}), billing: "metered" };
      }
      const auth = await claudeAuthStatus(config.cli, env);
      const known = auth.authenticated === undefined ? keptAuth(lastAnswered) : auth;
      const answer: ProviderSnapshot = { state: "available", version, ...known, ...(update ? { update } : {}), ...(warning ? { warning } : {}), billing: "subscription" };
      if (auth.authenticated !== undefined) lastAnswered = answer;
      return answer;
    };

    const quickModel = config.managedModels?.[0] ?? APPROVAL_REVIEW_MODEL;
    const lentReviewSignIn = async (model: string, botId?: string) => {
      if (config.managed || config.requireApiKey || remoteEngineChoice(DATA_DIR, botId ?? "").required !== true) return;
      const env = environment(model);
      await lendableClaudeSignIn(instanceId, resolveCli(config.cli, [], env).command, env, input.displayName);
    };
    const generateReview = (prompt: string, model: string, signal?: AbortSignal, onUsage?: TextGenerationOptions["onUsage"], botId?: string): Promise<string> =>
      lentReviewSignIn(model, botId).then(() => new Promise((resolve, reject) => {
        if (config.requireApiKey && !input.environment.ANTHROPIC_API_KEY) {
          reject(new Error(NO_ANTHROPIC_KEY));
          return;
        }
        const oneShotEnvironment = environment(model);
        const compactWindow = cliHasAutocompact === true ? autoCompactWindow(oneShotEnvironment, claudeKeepsTunedWindow(cliVersion, config.managed)) : null;
        if (signal?.aborted) { reject(new Error("Claude review aborted")); return; }
        const args = ["-p", "--model", model, "--output-format", onUsage ? "json" : "text", ...(compactWindow ? ["--autocompact", compactWindow] : [])];
        const required = remoteEngineChoice(DATA_DIR, botId ?? "").required === true;
        let child: ReturnType<typeof spawnCli>;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const startDeadline = () => {
          timer = setTimeout(() => {
            void killCliTree(child);
            finish(new Error("Claude review timed out"));
          }, 60_000);
          timer.unref?.();
        };
        if (required) {
          if (!botId) throw new Error("Claude text generation requires the dog that owns this work.");
          const opener = engineOpener();
          if (!opener) throw new Error("Claude text generation could not start on this dog's computer. The computers service is unavailable.");
          const sessionId = newId();
          const directory = join(DATA_DIR, "engine-helper-work");
          const auth = readClaudeAuthSettings(oneShotEnvironment, input.environment);
          mkdirSync(directory, { recursive: true, mode: 0o700 });
          const files = mkdtempSync(join(directory, "request-"));
          try {
            args.push("--no-session-persistence", "--tools", "", "--strict-mcp-config");
            if (Object.keys(auth).length) {
              const file = join(files, "settings.json");
              writeFileSync(file, JSON.stringify(auth), { mode: 0o600 });
              args.push("--settings", file);
            }
            const result = planClaudeRemote({ botId, threadId: sessionId, sessionId, cliCommand: resolveCli(config.cli, args, oneShotEnvironment).command,
              args, cwd: join(directory, "empty"), env: oneShotEnvironment, managed: Boolean(config.managed), dataDir: DATA_DIR,
              required: true, textOnly: true, proxyPath: opener.proxyPath, remoteBase: opener.remoteBase });
            if ("stay" in result) throw new Error(`Claude text generation could not start on this dog's computer. ${result.stay}.`);
            child = spawnPlacedEngine(result.plan, (plan, cancel) => opener.open(botId, plan, cancel), undefined, (where, why) => {
              if (where === "computer" && !why) startDeadline();
              notePlacement(DATA_DIR, `[engine] Claude text generation for ${botId} on ${where}${why ? `: ${why}` : ""}`);
            }, undefined, { openBudgetMs: opener.openBudgetMs }) as unknown as ReturnType<typeof spawnCli>;
          } finally { rmSync(files, { recursive: true, force: true }); }
        } else {
          child = spawnCli(config.cli, args, { stdio: ["pipe", "pipe", "pipe"], env: oneShotEnvironment });
          startDeadline();
        }
        let stdout = "";
        let stderr = "";
        let settled = false;
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          if (error) reject(error);
          else resolve(stdout.trim());
        };
        const onAbort = () => {
          killCliTree(child);
          finish(new Error("Claude review aborted"));
        };
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
          if (stdout.length > 1_000_000) {
            killCliTree(child);
            finish(new Error("Claude review output exceeded 1 MB"));
          }
        });
        child.stderr.on("data", (chunk: string) => {
          stderr = (stderr + chunk).slice(-8_192);
        });
        child.on("error", (error) => finish(error));
        child.on("close", (code) => {
          if (settled) return;
          if (code !== 0 && !stdout.trim()) { finish(new Error(stderr.trim() || `Claude review exited ${code}`)); return; }
          if (onUsage) {
            try {
              const result = JSON.parse(stdout);
              if (!result || result.type !== "result") throw new Error("Claude text generation returned no result");
              const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
              const cachedInput = count(result.usage?.cache_read_input_tokens);
              const inputs = [count(result.usage?.input_tokens), cachedInput, count(result.usage?.cache_creation_input_tokens)]
                .filter((value): value is number => value !== undefined);
              const models = result.modelUsage && typeof result.modelUsage === "object" && !Array.isArray(result.modelUsage)
                ? Object.keys(result.modelUsage) : [];
              onUsage({
                model: models.length === 1 ? models[0]! : models.find(candidate => candidate === model || candidate.startsWith(`${model}-`)) ?? model,
                input: inputs.length ? inputs.reduce((sum, value) => sum + value, 0) : undefined,
                output: count(result.usage?.output_tokens),
                cachedInput,
                costUsd: count(result.total_cost_usd),
              });
              if (result.is_error === true) throw new Error(typeof result.result === "string" && result.result.trim() ? result.result : stderr.trim() || "Claude text generation failed");
              if (typeof result.result !== "string") throw new Error("Claude text generation returned no text");
              stdout = result.result;
            } catch (error) {
              finish(error instanceof Error ? error : new Error(String(error)));
              return;
            }
          }
          if (code === 0) finish();
          else finish(new Error(stderr.trim() || `Claude review exited ${code}`));
        });
        if (signal?.aborted) onAbort();
        else {
          signal?.addEventListener("abort", onAbort, { once: true });
          child.stdin.end(prompt);
        }
      }));
    const keepSignedIn = config.managed || config.requireApiKey ? () => {} : claudeSignInRefresh.watch(instanceId, () => {
      const env = environment();
      return { command: resolveCli(config.cli, [], env).command, env: plainEnvironment(env) };
    });

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      displayName: input.displayName,
      enabled: input.enabled,
      get models() {
        return models;
      },
      refreshModels,
      snapshot,
      startAuthentication: () => login.start(),
      getAuthentication: (flowId) => login.get(flowId),
      completeAuthentication: (flowId, code) => login.complete(flowId, code),
      cancelAuthentication: () => login.cancel(),
      signOut: () => login.signOut(),
      adapter: {
        provider: DRIVER_KIND,
        capabilities: {
          sessionModelSwitch: "in-session",
          guestTurns: "confined",
          agentsMcp: true,
        customMcp: true,
          computerMcp: true,
          composioMcp: true,
          browserMcp: true,
          images: true,
          nativeImageInput: true,
          get effortLevels() {
            return claudeEffortLevels(cliVersionChecked ? cliVersion : null);
          },
          fastMode: true,
          queueing: true,
          steerImages: true,
          get strictResume() {
            return cliVersionChecked && cliVersion !== null && claudeCliSupports(cliVersion, "--system-prompt-snapshot");
          },
          localComputerMcp: true,
          hooks: true,
          toolFence: true,
          backgroundWork: true,
        },
        sendTurn,
        commandEnvironment: (cwd) => {
          const env = environment();
          return claudeCommandEnvironment({ env, cwd, inheritsUserConfig: inheritsUserConfig(env), tools: config.tools, disallowedTools: config.disallowedTools });
        },
        warm,
        steer,
        interruptTurn: async (threadId) => {
          starting.get(threadId)?.abort();
          active.get(threadId)?.stop();
        },
        respondToRequest: async (threadId, requestId, decision) => {
          const broker = sessions.get(threadId)?.broker ?? active.get(threadId)?.broker;
          if (!broker) return "unavailable";
          const behavior = decision.behavior === "answer" ? "answer" : decision.behavior;
          if (!broker.answer(requestId, behavior, decision.message, decision.always)) return "unavailable";
          return behavior === "allow" ? "allowed-once" : behavior === "answer" ? "answered" : "rejected";
        },
        hasSession: (threadId) => active.has(threadId),
        waitsOnHelpers: (threadId) => {
          const live = sessions.get(threadId);
          return Boolean(live?.turn && !live.turn.settled && live.turn.heldForHelpers && live.helpers.backgroundRunning());
        },
        contextUsage: async (threadId) => {
          const live = sessions.get(threadId);
          return live && !live.closing ? live.contextAsk.ask() : { kind: "none" };
        },
        rareToolsOnDemand: (threadId) => rareLaunches.get(threadId),
        compactIdle: async (threadId, signal) => {
          const live = sessions.get(threadId);
          if (!live) return { kind: "skipped", why: "the chat has no warm engine" };
          if (live.turn || live.idleCompaction || live.closing || live.child.exitCode !== null || live.helpers.running() || active.has(threadId) || starting.has(threadId)) {
            return { kind: "skipped", why: "the engine is busy" };
          }
          signal.throwIfAborted();
          wakeEngine(threadId, live);
          live.helperTurnId = newId();
          const finished = new Promise<IdleCompaction>((resolve) => { live.idleCompaction = { resolve }; });
          const stop = () => {
            live.idleCompaction?.resolve({ kind: "failed", why: "stopped" });
            live.idleCompaction = null;
            closeSession(threadId, "idle compaction stopped");
          };
          signal.addEventListener("abort", stop, { once: true });
          try {
            if (!await writeUser(live, threadId, claudeUserMessage(IDLE_COMPACT_COMMAND, undefined))) {
              live.idleCompaction = null;
              return { kind: "failed", why: "the engine did not take the request" };
            }
            return await Promise.race([finished, live.closed.then((): IdleCompaction => ({ kind: "failed", why: "the engine closed" }))]);
          } finally {
            signal.removeEventListener("abort", stop);
            if (live.idleCompaction) live.idleCompaction = null;
            if (sessions.get(threadId) === live && !live.closing && live.child.exitCode === null) armIdle(threadId);
          }
        },
        compactionSigns: async (threadId, taskFolder) => {
          const env = environment();
          const read = (path: string): unknown => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; } };
          const inherited = inheritsUserConfig(env) ? read(join(resolveClaudeConfigDir(undefined, env), "settings.json")) : undefined;
          const folder = taskFolder ?? (threadId ? workFolders.get(threadId) : undefined);
          const projectText = folder ? await projectFileText(join(folder, ".claude", "settings.json")) : null;
          const project = projectText === null ? undefined : (() => { try { return JSON.parse(projectText) as unknown; } catch { return undefined; } })();
          return {
            switchedOff: claudeCompactionSwitchedOff(env, inherited) || claudeCompactionSwitchedOff({}, project),
            customEndpoint: !config.managed && localModelEndpoint(env.ANTHROPIC_BASE_URL),
          };
        },
        forksAtPoint: async () => {
          await learnCliFlags(environment());
          return claudeForksAtPoint(cliVersion);
        },
        nativeCompactAt: async () => {
          const env = environment();
          await learnCliFlags(env);
          return nativeCompactWindow(env, claudeKeepsTunedWindow(cliVersion, config.managed));
        },
        stopAll: async () => {
          for (const controller of starting.values()) controller.abort();
          for (const { stop } of active.values()) stop();
          for (const threadId of Array.from(sessions.keys())) closeSession(threadId, "stopAll");
        },
        onEvent: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      generateText: async (prompt, options) => {
        await claudeRefreshGate.enter(environment());
        await learnCliFlags(environment());
        return generateReview(prompt, options?.model ?? quickModel, options?.signal, options?.onUsage, options?.botId);
      },
      reviewPermission: async (prompt, signal) => {
        await claudeRefreshGate.enter(environment());
        await learnCliFlags(environment());
        return generateReview(prompt, quickModel, signal);
      },
      dispose: async () => {
        keepSignedIn();
        for (const controller of starting.values()) controller.abort();
        try {
          await login.dispose();
        } finally {
          const stopping = Array.from(sessions.values(), (session) => killCliTree(session.child, DISPOSE_STOP_MS));
          for (const { stop } of active.values()) stop();
          for (const threadId of Array.from(sessions.keys())) closeSession(threadId, "dispose");
          for (const session of sessions.values()) removeLaunchFiles(session);
          listeners.clear();
          await Promise.all(stopping);
        }
      },
    };
  },
};
