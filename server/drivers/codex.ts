import { CodexHelpers } from "./codex-helpers.ts";
import { CodexNativeActivity, type CodexActorTarget, type CodexToolServerFailure } from "../laterdog/codex-native-activity.ts";
import { enginePlans } from "../laterdog/dog-plan.ts";
import { codexToolSurfaceArgs } from "./codex-tool-surface.ts";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { toolArgsDigest } from "../laterdog/repeated-tool-call.ts";
import { callDigest, commandParamsDigest, fileChangeDigest } from "../laterdog/approval-digest.ts";
import { join } from "node:path";
import { homedir } from "node:os";
import { codexConfigMcpServerNames, mountedMcpServerName } from "./codex-mcp-names.ts";

import { codexIdleCompactionEnabled, DATA_DIR, DEFAULT_MCP_CALL_TIMEOUT_MINUTES, loadConfig, stripWorkspaceCredentialEnv } from "../config.ts";
import { hostedWorkspaceConfigured } from "../enterprise.ts";
import { cloudHomeConfigured } from "../cloud-home.ts";
import { serverVersion } from "../environment.ts";
import { ChatGptPlanAuthController } from "./chatgpt-plan-auth.ts";
import { describeSpawnFailure, execCli, killCliTree, spawnCli } from "../procs.ts";
import { BUILT_IN_MCP_SERVER, isHarnessOwnedMcpEnvName } from "../mcp-registry.ts";

import type {
  DriverCreateInput,
  McpServerSpec,
  ProviderDriver,
  ProviderInstance,
  ProviderSnapshot,
  RuntimeEvent,
  RuntimeEventListener,
  SendTurnInput,
  SteerOutcome,
  TurnImageInput,
} from "../contracts.ts";
import { newEventId, newId } from "../contracts.ts";
import { decodeCodexSelection, OFFICIAL_CODEX_PROVIDER, readCodexModelCatalog, STATIC_CODEX_MODELS } from "./codex-catalog.ts";
import { codexLocalProviderArgs } from "./local-inject.ts";
import { readCliVersion, unreadCli } from "../laterdog/cli-version.ts";
import { augmentedPath, splitCliString } from "../env-path.ts";
import { classifyError, computeBackoff, interruptibleDelay, RETRY_MAX_ATTEMPTS } from "./retry.ts";
import { appendNative } from "./native.ts";
import { permissionCommand, permissionLaunchCwd } from "./permission-command.ts";
import { commandSummary, toolDetailPreview } from "../tool-summary.ts";
import { toolAnswer, toolInputDigest } from "../laterdog/tool-answer.ts";
import { codexDeveloperInstructions, forgetDeliveredContext, syncCodexInstructions } from "./codex-instructions.ts";
import { withContextNote } from "./prompt-split.ts";
import type { ApprovalMode } from "../../shared/approval-mode.ts";
import { CodexDeviceAuthController } from "./codex-device-auth.ts";
import { codexAccountEmail, codexHome } from "./codex-identity.ts";
import { redeemCodexReset } from "../laterdog/usage-reset.ts";
import { codexUsageLimit, type CodexRateLimits } from "../laterdog/usage-limit.ts";
import { withContainerAccess } from "../laterdog/codex-container-sandbox.ts";
import { leftoverProgramsNotice } from "../laterdog/unconfirmed-stop.ts";
import { chatgptPlanSignIn, cloudChatGptHome } from "../laterdog/cloud-chatgpt.ts";
import { keyRejected, noteKeyAccepted, noteKeyRejected } from "../key-rejections.ts";
import { classifyResumeFailure, mayReplay, recoveryPromptFor } from "../resume-recovery.ts";
import { extractMcpImages } from "../mcp-tool-images.ts";
import { parseProtocolAskQuestions, questionAnswersById, questionChoices } from "../../shared/ask-question.ts";
import { codexVersionBehind, readLatestCodexRelease } from "./codex-release.ts";
import { canUseMcpServer } from "../../shared/tool-scope.ts";
import { assertToolScopeSupported } from "../../shared/tool-scope-support.ts";
import { gateServer, mcpStdioServer } from "../mcp-gate-config.ts";
import { CALL_TOOL, DESCRIBE_TOOL, SEARCH_TOOL, directoryCallTarget } from "../mcp-directory.ts";
import { readEngineModels } from "../laterdog/wait-at-most.ts";
import { SteerReads } from "./steer-reads.ts";
import { prepareCodexShellGuard } from "../laterdog/codex-shell-guard.ts";
import { codexPendingDispatch, type codexCheckpoint } from "../laterdog/codex-checkpoint.ts";
import { codexHooksReachHome, verifiedCodexGuard } from "../laterdog/codex-computer-guard.ts";
import { codexNotPlaced, planCodexRemote } from "../laterdog/codex-placement.ts";
import { recoverCodexRollout } from "../laterdog/codex-recover.ts";
import { DEFAULT_ENGINE_OPEN_BUDGET_MS, acceptedEnginePlacement, engineOpener, notePlacement, recordEngineTurn, remoteEngineChoice, spawnPlacedEngine } from "../laterdog/engine-placement.ts";
import { codexExternalAuthChannel, redactCodexExternalAuthFrame } from "../laterdog/codex-external-auth.ts";
import { codexListedModel, codexModelListed, codexModelListLine, codexModelUnlisted } from "../laterdog/codex-model-catalog.ts";
import { renewCodex } from "../laterdog/account-keeper.ts";
import { chatEngineEnvironment } from "../laterdog/chat-environment.ts";
import { commsTokenByFile, commsTokenFile, MCP_TOKEN_ENV, MCP_TOKEN_FILE_ENV, tokenByFile, toolTokenFile, type TurnCommsToken, writeTurnCommsToken } from "../laterdog/comms-token-file.ts";
import { keepWarm } from "../laterdog/keep-warm.ts";
import { engineIdleLimit, warmEngines } from "../laterdog/warm-engines.ts";
import { sessionIdlePolicy } from "./session-idle.ts";
import { codexToolTouch } from "../laterdog/tool-touches.ts";
import { codexCompactionEvent } from "../laterdog/native-compaction.ts";
import { startCodexIdleCompaction, type CodexIdleRun } from "../laterdog/codex-idle-compaction.ts";
import type { IdleCompaction } from "../laterdog/idle-compaction.ts";
import { helpersStoppedEvent } from "../laterdog/helpers-stopped.ts";
import { createTurnPhases } from "../laterdog/turn-head-start.ts";
import { replyTiming } from "../laterdog/turn-timing.ts";

export { decodeCodexSelection, readCodexModelCatalog, STATIC_CODEX_MODELS } from "./codex-catalog.ts";

const DRIVER_KIND = "codex";

export function codexUserError(value: string, chatgptPlan: boolean): string {
  if (chatgptPlan && value.includes("subscription_sharing_usage_limit_exceeded")) {
    return "subscription_sharing_usage_limit_exceeded: Your ChatGPT plan usage limit was reached. Manage usage in ChatGPT Settings, or explicitly choose another provider.";
  }
  if (value.includes("provider_not_configured")) {
    return chatgptPlan
      ? "provider_not_configured: ChatGPT has not enabled this model for the selected account. Refresh models or reconnect ChatGPT plan in Settings. API billing will not be used."
      : "provider_not_configured: This Codex account cannot use the selected route. For the new ChatGPT plan models, choose ChatGPT plan in the model picker and Continue with ChatGPT, then select a model from that account.";
  }
  return value.slice(0, 400);
}

const CODEX_SIGN_IN_REFUSED = /workspace routing discovery unauthorized|access token could not be refreshed|authentication session could not be refreshed|ChatGPT login is required|auth data is not available|please (?:log out and )?sign in again/i;

export function codexSignInRefused(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { message, codexErrorInfo: info } = error as { message?: unknown; codexErrorInfo?: unknown };
  if (info === "unauthorized") return true;
  if (info && typeof info === "object" &&
    Object.values(info).some((variant) => (variant as { httpStatusCode?: unknown } | null)?.httpStatusCode === 401)) return true;
  return typeof message === "string" && CODEX_SIGN_IN_REFUSED.test(message);
}

export const CODEX_SIGN_IN_EXPIRED = "Codex's ChatGPT sign-in has expired. Sign in again in Settings → General → Accounts.";

export const CODEX_CLOUD_SIGN_IN_AGAIN = "ChatGPT needs signing in again.";

export function codexSignInExpired(raw: string, cloudHome = cloudHomeConfigured()): string {
  return cloudHome ? CODEX_CLOUD_SIGN_IN_AGAIN : `${CODEX_SIGN_IN_EXPIRED} Codex said: ${raw.slice(0, 300)}`;
}

export class CodexRpcError extends Error {
  code: unknown;

  constructor(error: { code?: unknown; message?: string }) {
    super(error.message ?? JSON.stringify(error));
    this.code = error.code;
  }
}

class CodexComputerSessionLost extends Error {
  constructor() { super("The computer's engine could not find this chat's saved session."); }
}

const MODEL_STREAMS = new Set(["item/agentMessage/delta", "item/reasoning/textDelta", "item/reasoning/summaryTextDelta"]);
const NOT_FROM_MODEL = new Set(["userMessage", "contextCompaction"]);

export function codexModelOutput(method: string, params: { item?: { type?: unknown } }): boolean {
  if (MODEL_STREAMS.has(method)) return true;
  const type = params.item?.type;
  return (method === "item/started" || method === "item/completed") && typeof type === "string" && !NOT_FROM_MODEL.has(type);
}

export function codexForkEndsAt(forked: unknown, lastTurnId: string): forked is { thread: { id: string; turns: Array<{ id: string }> }; model?: unknown } {
  const thread = (forked as { thread?: { id?: unknown; turns?: unknown } } | null)?.thread;
  if (!thread || typeof thread.id !== "string" || !thread.id || !Array.isArray(thread.turns) || thread.turns.length === 0) return false;
  const last = thread.turns.at(-1) as { id?: unknown } | undefined;
  return last?.id === lastTurnId;
}

export function missingNativeCodexThread(error: unknown, cursor: string): boolean {
  if (!(error instanceof CodexRpcError) || error.code !== -32600) return false;
  const message = error.message.trim();
  return [`no rollout found for thread id ${cursor}`, `no rollout found for conversation id ${cursor}`, `thread not found: ${cursor}`]
    .includes(message);
}

export function codexUpdateCommand(cli: string, platform: NodeJS.Platform = process.platform): string {
  if (cli === "codex") return "codex update";
  const trimmed = cli.trim();
  const tokens = trimmed.includes(" ") && existsSync(trimmed)
    ? [trimmed]
    : splitCliString(trimmed);
  const quote = platform === "win32"
    ? (token: string) => `'${token.replaceAll("'", "''")}'`
    : (token: string) => `'${token.replaceAll("'", `'\\''`)}'`;
  const command = (tokens.length > 0 ? tokens : [trimmed]).map(quote).join(" ");
  return platform === "win32" ? `& ${command} update` : `${command} update`;
}

async function codexReleaseUpdate(version: string, cli: string): Promise<ProviderSnapshot["update"] | undefined> {
  const latest = await readLatestCodexRelease();
  if (!latest || !codexVersionBehind(version, latest)) return undefined;
  return {
    title: `Update Codex to ${latest}`,
    message: `A newer stable Codex CLI is available (installed: ${version}). Update it, then refresh models. Model availability also depends on your signed-in account.`,
    command: codexUpdateCommand(cli),
  };
}

export interface CodexConfig {
  cli: string;
  fullAuto: boolean;
  authMode?: "chatgpt-plan";
  managed?: { url: string; models: string[] };
}

function decodeConfig(raw: unknown): CodexConfig {
  const o = (raw ?? {}) as Record<string, unknown>;
  if (o.authMode !== undefined && o.authMode !== "chatgpt-plan") throw new Error("Unknown Codex sign-in mode.");
  if (o.authMode && o.managed) throw new Error("ChatGPT plan and Company billing cannot be combined.");
  return {
    cli: typeof o.cli === "string" ? o.cli : "codex",
    fullAuto: o.fullAuto === true,
    ...(o.authMode === "chatgpt-plan" ? { authMode: "chatgpt-plan" as const } : {}),
    ...(o.managed && typeof o.managed === "object" ? { managed: decodeManagedCodex(o.managed) } : {}),
  };
}

export function chatgptPlanCodexArgs(): string[] {
  return [
    "-c", 'model_provider="openai_chatgpt_plan"',
    "-c", 'model_providers.openai_chatgpt_plan.name="ChatGPT plan"',
    "-c", 'model_providers.openai_chatgpt_plan.base_url="https://api.openai.com/v1"',
    "-c", 'model_providers.openai_chatgpt_plan.env_key="LATERDOG_CHATGPT_TOKEN"',
    "-c", 'model_providers.openai_chatgpt_plan.wire_api="responses"',
    "-c", "model_providers.openai_chatgpt_plan.requires_openai_auth=false",
    "-c", "model_providers.openai_chatgpt_plan.supports_websockets=false",
    "-c", 'cli_auth_credentials_store="ephemeral"',
    "-c", "features.tool_search=false",
    "-c", "shell_environment_policy.ignore_default_excludes=false",
  ];
}

function decodeManagedCodex(raw: object): NonNullable<CodexConfig["managed"]> {
  const value = raw as { url?: unknown; models?: unknown };
  if (typeof value.url !== "string" || !Array.isArray(value.models) || !value.models.length || value.models.some(model => typeof model !== "string" || !/^[\w][\w./+-]*$/.test(model))) {
    throw new Error("Invalid Company Codex configuration.");
  }
  const url = new URL(value.url);
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) throw new Error("Invalid Company Codex endpoint.");
  return { url: url.href.replace(/\/$/, ""), models: value.models as string[] };
}

export function managedCodexArgs(config: NonNullable<CodexConfig["managed"]>): string[] {
  return [
    "-c", 'model_provider="laterdog_company"',
    "-c", 'model_providers.laterdog_company.name="Company"',
    "-c", `model_providers.laterdog_company.base_url=${JSON.stringify(config.url)}`,
    "-c", 'model_providers.laterdog_company.env_key="LATERDOG_COMPANY_API_KEY"',
    "-c", 'model_providers.laterdog_company.wire_api="responses"',
    "-c", "model_providers.laterdog_company.requires_openai_auth=false",
    "-c", 'cli_auth_credentials_store="ephemeral"',
    "-c", "shell_environment_policy.ignore_default_excludes=false",
  ];
}

const PRIVATE_ENV_FAMILIES = ["LATERDOG_GATE_CONFIG_", "LATERDOG_REMOTE_MCP_CONFIG_", "LATERDOG_MCP_HEADER_"];
const PROXY_LITERAL_ENV = ["NODE_USE_ENV_PROXY", "NO_PROXY", "no_proxy"];
const SHELL_ESSENTIALS = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TERM", "LANG", "TZ"]);

const DENY_TIMEOUT_NOTE =
  "later.dog: nobody answered this permission request in time. Skip this action and finish what you can without it.";

const skippedSseServers = new Set<string>();
const renamedMcpServers = new Set<string>();
function noteRenamedMcpServer(name: string, mountName: string): void {
  if (renamedMcpServers.has(name)) return;
  renamedMcpServers.add(name);
  console.error(`codex: MCP server ${JSON.stringify(name)} is also declared in Codex's own config.toml — mounted as ${JSON.stringify(mountName)} for this bot so the two do not merge`);
}

function noteSkippedSseServer(name: string): void {
  if (skippedSseServers.has(name)) return;
  skippedSseServers.add(name);
  console.error(`codex: MCP server ${JSON.stringify(name)} uses the SSE transport, which codex does not speak — it is available to Claude bots only`);
}

function tomlInlineTable(entries: Record<string, string>): string {
  return `{ ${Object.entries(entries).map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`).join(", ")} }`;
}

interface CodexApprovalParams {
  thread: Record<string, unknown>;
  turn: Record<string, unknown>;
  fallback?: Omit<CodexApprovalParams, "fallback">;
}

function grantedPermissions(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).filter(([, value]) => value !== null && value !== undefined),
  );
}

function additionalPermissionSummary(permissions: unknown, reason: unknown): string {
  const requested = grantedPermissions(permissions);
  const exact = JSON.stringify(requested);
  const prefix = typeof reason === "string" && reason.trim() ? `${reason.trim()} — ` : "";
  return `${prefix}Requested permissions: ${exact}`;
}

type McpApprovalForm = {
  tool: string;
  summary: string;
  allowResult: { action: "accept"; content: Record<string, string> };
};

const plainRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

const containsControlCharacter = (value: string): boolean => {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

function boundedLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const label = value.trim();
  return label && label.length <= 160 && !containsControlCharacter(label) ? label : null;
}

function ordinaryApprovalValue(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (/session|always|permanent|forever|persistent/.test(normalized)) return false;
  return normalized === "once" || /^(?:accept|approve|allow)(?:ed|[-_]?once)?$/.test(normalized);
}

function mcpAppApprovalForm(params: unknown): McpApprovalForm | null {
  const request = plainRecord(params);
  if (!request || request.mode !== "form") return null;
  const metadata = plainRecord(request._meta);
  const target = plainRecord(metadata?.target);
  const toolParams = plainRecord(metadata?.tool_params);
  const message = boundedLabel(request.message) ?? "App access requested";
  const appName = [
    metadata?.app_name,
    metadata?.appName,
    metadata?.app,
    target?.app,
    target?.name,
    toolParams?.app_name,
    toolParams?.app,
    metadata?.connector_name,
    metadata?.connectorName,
  ].map(boundedLabel).find(Boolean) ?? message.match(/^Allow ChatGPT to use (.+?)\?$/i)?.[1]?.trim();
  if (!appName) return null;

  const schema = plainRecord(request.requestedSchema);
  const properties = plainRecord(schema?.properties);
  const required = schema?.required;
  if (
    !properties ||
    !Array.isArray(required) ||
    required.length === 0 ||
    required.length > 8 ||
    !required.every((key) => typeof key === "string" && key.length > 0 && key.length <= 100)
  ) return null;

  const content: Record<string, string> = {};
  for (const key of required as string[]) {
    const field = plainRecord(properties[key]);
    if (!field) return null;
    const enumValues = Array.isArray(field.enum)
      ? field.enum.filter((value): value is string => typeof value === "string")
      : [];
    const oneOfValues = Array.isArray(field.oneOf)
      ? field.oneOf
          .map((option) => boundedLabel(plainRecord(option)?.const))
          .filter((value): value is string => Boolean(value))
      : [];
    const chosen = [...oneOfValues, ...enumValues].find(ordinaryApprovalValue);
    if (!chosen) return null;
    content[key] = chosen;
  }

  const tool = boundedLabel(appName) ?? boundedLabel(request.serverName) ?? "app_access";
  return { tool, summary: message, allowResult: { action: "accept", content } };
}

export const GUEST_CONFINED_CODEX_ARGS = [
  "-c", "features.shell_tool=false", "-c", "features.unified_exec=false", "-c", "features.view_image=false", "-c", 'web_search="disabled"',
] as const;

export function codexShellDisabled(config: unknown): boolean {
  const features = plainRecord(plainRecord(config)?.features);
  return features?.shell_tool === false && features?.unified_exec === false && features?.view_image === false;
}

function extendShellExclusions(policy: Record<string, unknown>, patterns: readonly string[]): Record<string, unknown> {
  const unconfirmed = () => new Error("Codex could not confirm its shell environment exclusions. No prompt was sent.");
  const exclude = policy.exclude ?? undefined;
  const filters = policy.filters ?? undefined;
  if (exclude !== undefined && (!Array.isArray(exclude) || exclude.some(name => typeof name !== "string"))) throw unconfirmed();
  if (filters === undefined) {
    return { "shell_environment_policy.exclude": [...new Set([...(exclude ?? []) as string[], ...patterns])] };
  }
  const table = plainRecord(filters);
  if (!table || Object.values(table).some(action => action !== "exclude" && action !== "include")) throw unconfirmed();
  if (exclude !== undefined || (policy.include_only ?? undefined) !== undefined) throw unconfirmed();
  const ours = new Set(patterns.map(pattern => pattern.toLowerCase()));
  return { "shell_environment_policy.filters": Object.fromEntries([
    ...Object.entries(table).filter(([pattern]) => !ours.has(pattern.toLowerCase())),
    ...patterns.map(pattern => [pattern, "exclude"]),
  ]) };
}

function namedApprovalParams(mode: Exclude<ApprovalMode, "custom">, ownerAnswers = false): CodexApprovalParams {
  if (mode === "full") {
    return {
      thread: {
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandbox: "danger-full-access",
      },
      turn: {
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandboxPolicy: { type: "dangerFullAccess" },
      },
    };
  }
  const approvalsReviewer = mode === "auto" && !ownerAnswers ? "auto_review" : "user";
  return {
    thread: {
      approvalPolicy: "on-request",
      approvalsReviewer,
      sandbox: "workspace-write",
    },
    turn: {
      approvalPolicy: "on-request",
      approvalsReviewer,
      sandboxPolicy: { type: "workspaceWrite" },
    },
  };
}

function withResolvedSandbox(params: CodexApprovalParams, session: unknown): CodexApprovalParams {
  const requested = plainRecord(params.turn.sandboxPolicy);
  if (!requested) return params;
  const sandbox = plainRecord(plainRecord(session)?.sandbox);
  if (!sandbox || typeof sandbox.type !== "string") {
    throw new Error("Codex did not return its resolved sandbox policy. Update Codex, then retry; the turn was not started because its permissions could not be verified.");
  }
  if (sandbox.type !== requested.type) {
    throw new Error("Codex did not apply the requested sandbox mode; cannot safely start the turn.");
  }
  return { ...params, turn: { ...params.turn, sandboxPolicy: sandbox } };
}

function effectiveApprovalPolicy(value: unknown): unknown {
  if (value === "untrusted" || value === "on-request" || value === "never") return value;
  const granular = plainRecord(plainRecord(value)?.granular);
  if (
    granular &&
    typeof granular.mcp_elicitations === "boolean" &&
    typeof granular.rules === "boolean" &&
    typeof granular.sandbox_approval === "boolean" &&
    (granular.request_permissions === undefined || typeof granular.request_permissions === "boolean") &&
    (granular.skill_approval === undefined || typeof granular.skill_approval === "boolean")
  ) {
    return {
      granular: {
        mcp_elicitations: granular.mcp_elicitations,
        rules: granular.rules,
        sandbox_approval: granular.sandbox_approval,
        ...(typeof granular.request_permissions === "boolean"
          ? { request_permissions: granular.request_permissions }
          : {}),
        ...(typeof granular.skill_approval === "boolean"
          ? { skill_approval: granular.skill_approval }
          : {}),
      },
    };
  }
  return "on-request";
}

function effectiveApprovalsReviewer(value: unknown): string {
  return value === "auto_review" || value === "guardian_subagent" ? value : "user";
}

function legacyCustomApprovalParams(config: Record<string, unknown>): CodexApprovalParams {
  const approvalPolicy = effectiveApprovalPolicy(config.approval_policy);
  const approvalsReviewer = effectiveApprovalsReviewer(config.approvals_reviewer);
  const sandbox = config.sandbox_mode === "workspace-write" ||
    config.sandbox_mode === "danger-full-access" ||
    config.sandbox_mode === "read-only"
    ? config.sandbox_mode
    : "read-only";
  let sandboxPolicy: Record<string, unknown>;
  if (sandbox === "danger-full-access") sandboxPolicy = { type: "dangerFullAccess" };
  else if (sandbox === "read-only") sandboxPolicy = { type: "readOnly" };
  else {
    const workspace = config.sandbox_workspace_write && typeof config.sandbox_workspace_write === "object"
      ? config.sandbox_workspace_write as Record<string, unknown>
      : {};
    sandboxPolicy = {
      type: "workspaceWrite",
      ...(Array.isArray(workspace.writable_roots) ? { writableRoots: workspace.writable_roots } : {}),
      ...(typeof workspace.network_access === "boolean" ? { networkAccess: workspace.network_access } : {}),
      ...(typeof workspace.exclude_slash_tmp === "boolean" ? { excludeSlashTmp: workspace.exclude_slash_tmp } : {}),
      ...(typeof workspace.exclude_tmpdir_env_var === "boolean"
        ? { excludeTmpdirEnvVar: workspace.exclude_tmpdir_env_var }
        : {}),
    };
  }
  return {
    thread: { approvalPolicy, approvalsReviewer, sandbox },
    turn: { approvalPolicy, approvalsReviewer, sandboxPolicy },
  };
}

function configuredPermissionProfile(config: Record<string, unknown>): string | null {
  if (typeof config.default_permissions !== "string") return null;
  const profile = config.default_permissions.trim();
  if (!profile || profile.length > 240 || containsControlCharacter(profile)) return null;
  return profile;
}

function customApprovalParams(raw: unknown): CodexApprovalParams {
  const config = raw && typeof raw === "object" && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  const fallback = legacyCustomApprovalParams(config);
  const permissions = configuredPermissionProfile(config);
  const approvalPolicy = effectiveApprovalPolicy(config.approval_policy);
  const approvalsReviewer = effectiveApprovalsReviewer(config.approvals_reviewer);
  return permissions
    ? {
        thread: { permissions, approvalPolicy, approvalsReviewer },
        turn: { permissions, approvalPolicy, approvalsReviewer },
        fallback,
      }
    : fallback;
}

function permissionProfileUnsupported(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /(?:experimental api|invalid params|unknown field|unknown.*permissions|permissions.*(?:unsupported|sandbox)|cannot.*permissions)/i.test(message);
}

function codexNativeLogMessage(message: unknown): unknown {
  const redacted = redactCodexExternalAuthFrame(message);
  if (redacted !== message) return redacted;
  if (!message || typeof message !== "object" || Array.isArray(message)) return message;
  const record = message as Record<string, unknown>;
  const params = record.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) return message;
  if (record.method === "thread/start" || record.method === "thread/resume") {
    return { ...record, params: { ...params, developerInstructions: "[developer instructions omitted]" } };
  }
  if (record.method === "thread/inject_items") {
    return { ...record, params: { ...params, items: "[developer instruction update omitted]" } };
  }
  if (record.method !== "turn/start") return message;
  const input = (params as Record<string, unknown>).input;
  if (!Array.isArray(input)) return message;
  return {
    ...record,
    params: {
      ...params,
      input: input.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return item;
        const entry = item as Record<string, unknown>;
        return entry.type === "localImage"
          ? { ...entry, path: "[private attachment path omitted]" }
          : item;
      }),
    },
  };
}

export function codexNativeIncomingLogMessage(
  message: any,
  sensitiveResponseIds: ReadonlySet<number>,
): unknown {
  const redacted = redactCodexExternalAuthFrame(message);
  if (redacted !== message) return redacted;
  if (message?.id !== undefined && sensitiveResponseIds.has(message.id)) {
    return {
      jsonrpc: message.jsonrpc,
      id: message.id,
      ...(message.error !== undefined
        ? { error: "[config/read error omitted]" }
        : { result: "[effective config omitted]" }),
    };
  }
  if (message?.method === "item/completed" && message.params?.item?.type === "imageGeneration") {
    return {
      ...message,
      params: {
        ...message.params,
        item: {
          ...message.params.item,
          result: `[generated image omitted · ${String(message.params.item.result ?? "").length} base64 chars]`,
          savedPath: undefined,
        },
      },
    };
  }
  return message;
}

const PER_TURN_FIELDS = ["threadId", "sourceMessageId", "text", "images", "effort", "resumeCursor", "sessionReset", "startupRecovery", "recoveryText",
  "recoveryIsReplay", "fork", "transcript", "systemVolatile", "systemVolatileSections", "mentionTurn", "toolFence"] as const;

export function codexTokensByFile(turn: SendTurnInput): { turn: SendTurnInput; tokens: Array<TurnCommsToken | null> } {
  const integrations = turn.integrations;
  if (!integrations) return { turn, tokens: [] };
  const next = { ...integrations };
  const tokens: Array<TurnCommsToken | null> = [];
  if (integrations.agents) {
    const byFile = commsTokenByFile(integrations.agents, commsTokenFile(DATA_DIR, turn.threadId, turn.botId));
    next.agents = byFile.server;
    tokens.push(byFile.token);
  }
  if (integrations.localComputer) {
    const byFile = tokenByFile(integrations.localComputer, toolTokenFile(DATA_DIR, turn.threadId, turn.botId, "computer"), MCP_TOKEN_ENV, MCP_TOKEN_FILE_ENV);
    next.localComputer = byFile.server;
    tokens.push(byFile.token);
  }
  if (integrations.browser) {
    const byFile = tokenByFile(integrations.browser, toolTokenFile(DATA_DIR, turn.threadId, turn.botId, "browser"), MCP_TOKEN_ENV, MCP_TOKEN_FILE_ENV);
    next.browser = byFile.server;
    tokens.push(byFile.token);
  }
  return { turn: { ...turn, integrations: next }, tokens };
}

export function codexWarmKey(turn: SendTurnInput, env: Record<string, string | undefined>, placement: unknown): string {
  const steady: Record<string, unknown> = { ...turn };
  for (const field of PER_TURN_FIELDS) delete steady[field];
  if (typeof turn.systemStable === "string" && typeof turn.systemVolatile === "string") delete steady.system;
  else delete steady.systemStable;
  if (turn.integrations?.hooks) steady.integrations = { ...turn.integrations, hooks: { url: turn.integrations.hooks.url, guardShell: turn.integrations.hooks.guardShell === true } };
  const environment = Object.entries(env).filter(([, value]) => value !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return createHash("sha256").update(JSON.stringify({ steady, environment, placement: placement ?? null })).digest("hex");
}

function mountMcpServer(
  appServerArgs: string[],
  env: Record<string, string | undefined>,
  name: string,
  server: McpServerSpec,
  preApproved = true,
  literalEnv: Record<string, string> = {},
  written: Set<string> = new Set(),
): void {
  const prefix = `mcp_servers.${name}`;
  if ("url" in server) {
    appServerArgs.push("-c", `${prefix}.url=${JSON.stringify(server.url)}`);
    const stem = `LATERDOG_MCP_HEADER_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
    const variables: Record<string, string> = {};
    Object.entries(server.headers).forEach(([header, value], index) => {
      const bearer = header.toLowerCase() === "authorization" ? /^Bearer\s+(\S+)$/i.exec(value) : null;
      if (bearer) {
        env[`${stem}_BEARER`] = bearer[1];
        written.add(`${stem}_BEARER`);
        appServerArgs.push("-c", `${prefix}.bearer_token_env_var=${JSON.stringify(`${stem}_BEARER`)}`);
        return;
      }
      const variable = `${stem}_${index}`;
      env[variable] = value;
      written.add(variable);
      variables[header] = variable;
    });
    if (Object.keys(variables).length) {
      appServerArgs.push("-c", `${prefix}.env_http_headers=${tomlInlineTable(variables)}`);
    }
  } else {
    Object.assign(env, server.env);
    for (const name of Object.keys(server.env)) written.add(name);
    appServerArgs.push(
      "-c", `${prefix}.command=${JSON.stringify(server.command)}`,
      "-c", `${prefix}.args=${JSON.stringify(server.args)}`,
      "-c", `${prefix}.env_vars=${JSON.stringify(Object.keys(server.env))}`,
    );
    if (Object.keys(literalEnv).length) appServerArgs.push("-c", `${prefix}.env=${tomlInlineTable(literalEnv)}`);
  }
  if (preApproved) {
    appServerArgs.push("-c", `${prefix}.default_tools_approval_mode="auto"`);
  }
}

export const CodexDriver: ProviderDriver<CodexConfig> = {
  driverKind: DRIVER_KIND,
  metadata: { displayName: "Codex", supportsMultipleInstances: true },
  install: {
    command: {
      darwin: "npm install -g @openai/codex",
      linux: "npm install -g @openai/codex",
      win32: "npm install -g @openai/codex",
    },
    needsNode: true,
    docsUrl: "https://github.com/openai/codex",
    signInCommand: "codex login",
  },
  models: STATIC_CODEX_MODELS,
  decodeConfig,
  defaultConfig: () => decodeConfig({}),

  async create(input: DriverCreateInput<CodexConfig>): Promise<ProviderInstance> {
    const { instanceId, config } = input;
    const deviceChatGpt = config.authMode === "chatgpt-plan" && chatgptPlanSignIn() === "device-code";
    const plan = config.authMode === "chatgpt-plan" && !deviceChatGpt;
    const planUnavailable = plan && hostedWorkspaceConfigured()
      ? "ChatGPT plan sign-in for hosted Pro requires OpenAI's hosted-app approval. Use a Company model or API key until that integration is approved; the local desktop flow cannot be used here."
      : undefined;
    const planDirectory = join(DATA_DIR, "providers", "chatgpt-plan", createHash("sha256").update(instanceId).digest("hex"));
    const deviceHome = deviceChatGpt ? cloudChatGptHome(planDirectory, input.environment) : null;
    const childEnv = (): Record<string, string | undefined> => {
      const env: Record<string, string | undefined> = {
        ...process.env,
        ...input.environment,
        PATH: augmentedPath(),
        NPM_CONFIG_LOGLEVEL: "error",
      };
      delete env.OPENAI_API_KEY;
      stripWorkspaceCredentialEnv(env);
      delete env.LATERDOG_CHATGPT_TOKEN;
      if (plan) env.CODEX_HOME = join(planDirectory, "codex");
      else if (deviceHome) env.CODEX_HOME = deviceHome;
      return env;
    };
    const catalogEnv = childEnv();
    const redeemsItsUsageLogin = !plan && !config.managed && codexHome(catalogEnv) === codexHome({ ...process.env, ...input.environment });
    const planAuth = plan ? new ChatGptPlanAuthController({ directory: planDirectory }) : null;
    let planGeneration = 0;
    let planSigningOut = false;
    let disposed = false;
    let planWarning: string | undefined;
    let models = plan ? { default: "", options: [] } : config.managed ? { default: config.managed.models[0], options: config.managed.models.map(id => ({ id, label: id })) } : STATIC_CODEX_MODELS;
    const refreshModels = async () => {
      if (config.managed || disposed) return;
      if (planAuth) {
        const generation = planGeneration;
        models = { default: "", options: [] };
        if (!planUnavailable && !planSigningOut && !disposed) {
          const catalog = await planAuth.models();
          if (generation === planGeneration && !planSigningOut && !disposed) models = catalog;
        }
        return;
      }
      try {
        const resolved = await readCodexModelCatalog(catalogEnv, fetch, config.cli);
        if (resolved.options.length) models = resolved;
      } catch {}
    };
    if (planAuth) { try { await refreshModels(); } catch {} }
    else await readEngineModels(refreshModels);
    const ownLogin = !plan && !config.managed;
    const loginMark = (): [string, string] | null => {
      const home = ownLogin ? codexHome(childEnv()) : null;
      if (!home) return null;
      let stored = "";
      try { stored = readFileSync(join(home, "auth.json"), "utf8"); } catch { return null; }
      try {
        const auth = JSON.parse(stored) as { auth_mode?: unknown; tokens?: unknown };
        const chatgpt = typeof auth.auth_mode === "string" ? /chatgpt/i.test(auth.auth_mode) : Boolean(auth.tokens);
        if (!chatgpt) return null;
      } catch { return null; }
      return [`codex-login:${home}`, stored];
    };
    const loginRefused = () => { const mark = loginMark(); if (mark) noteKeyRejected(...mark); };
    const loginAccepted = (mark = loginMark()) => { if (mark) noteKeyAccepted(...mark); };
    const loginRejected = () => { const mark = loginMark(); return mark !== null && keyRejected(...mark); };
    const authentication = new CodexDeviceAuthController({
      cli: config.cli,
      environment: childEnv,
      signInRejected: loginRejected,
      onAuthenticated: async () => { loginAccepted(); await refreshModels(); },
    });
    const listeners = new Set<RuntimeEventListener>();
    interface Turn {
      stop: () => Promise<boolean>;
      stopNativeActor: (actor: CodexActorTarget) => Promise<void>;
      steer?: (text: string, images?: TurnImageInput[], onRead?: () => void) => Promise<SteerOutcome>;
      turnId: string;
      asks: Map<string, (behavior: "allow" | "deny" | "answer", message?: string, source?: "user" | "timeout" | "system") => void>;
    }
    const active = new Map<string, Turn>();
    interface WarmTurn {
      turn: SendTurnInput;
      turnId: ReturnType<typeof newId>;
      stopSignal: AbortController;
      pendingDispatch: ReturnType<typeof codexPendingDispatch> | null;
    }
    interface ParkedEngine {
      key: string;
      session: string;
      unfit: () => string | null;
      adopt: (next: WarmTurn) => void;
      compact: (signal: AbortSignal) => Promise<IdleCompaction>;
      stopCompacting?: (why: string) => Promise<void>;
      close: (why: string) => Promise<void>;
    }
    const parked = new Map<string, ParkedEngine>();
    const startPhases = createTurnPhases({ log: (line) => console.log(line), name: "codex turn start" });
    const closeParked = (why: string) => Promise.all([...parked.values()].map((engine) => engine.close(why)));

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

    const sendTurn = async (turn: SendTurnInput) => {
      startPhases.begin(turn.threadId);
      if (!turn.botId && remoteEngineChoice(DATA_DIR, "").required) throw new Error("This cloud engine needs its dog to select the computer.");
      turn = { ...turn, toolScope: assertToolScopeSupported(DRIVER_KIND, turn.toolScope) };
      const generation = planGeneration;
      const assertPlanCurrent = () => {
        if (disposed) throw new Error("This provider was removed. Select a connected account and send again.");
        if (planAuth && (planSigningOut || generation !== planGeneration)) throw new Error("The ChatGPT account changed while this message was preparing. Select a connected account and send again.");
      };
      assertPlanCurrent();
      if (planUnavailable) throw new Error(planUnavailable);
      const planToken = planAuth ? await planAuth.accessToken() : undefined;
      assertPlanCurrent();
      if (planAuth) {
        if (!turn.model || !models.options.some(model => model.id === turn.model)) {
          await refreshModels();
          assertPlanCurrent();
          if (!turn.model || !models.options.some(model => model.id === turn.model)) throw new Error("This model is not available to the selected ChatGPT plan. Refresh models and choose a listed model; API billing will not be used.");
        }
        mkdirSync(join(planDirectory, "codex"), { recursive: true, mode: 0o700 });
      }
      if (config.managed) {
        if (!turn.model) {
          throw new Error("Company model access is unavailable: no model is selected. Reconnect your organization; personal billing will not be used.");
        }
        if (!config.managed.models.includes(turn.model)) {
          throw new Error("Company model access is unavailable: " + turn.model + " is not approved for your organization. Reconnect your organization; personal billing will not be used.");
        }
        if (!input.environment.LATERDOG_COMPANY_API_KEY) {
          throw new Error("Company model access is unavailable: LATERDOG_COMPANY_API_KEY is missing. Reconnect your organization; personal billing will not be used.");
        }
        if (!input.environment.CODEX_HOME) {
          throw new Error("Company model access is unavailable: CODEX_HOME is missing. Reconnect your organization; personal billing will not be used.");
        }
      }
      let stopRequested = false;
      let promptSubmitted = false;
      let recoveredMissingSession = false;
      let freshOnComputer = false;
      let stopSignal = new AbortController();
      const { threadId } = turn;
      const approvalMode: ApprovalMode = turn.approvalMode ?? (config.fullAuto ? "full" : "ask");
      for (const [name, server] of Object.entries(turn.integrations?.custom ?? {})) {
        if ("url" in server || name === BUILT_IN_MCP_SERVER) continue;
        const reserved = Object.keys(server.env).find(isHarnessOwnedMcpEnvName);
        if (reserved) {
          throw new Error(`Custom MCP server “${name}” cannot set reserved environment variable “${reserved}”`);
        }
      }
      let autoAcceptPermissions = approvalMode === "full";
      if (active.has(threadId)) throw new Error("a turn is already running on this thread");
      const byFile = codexTokensByFile(turn);
      turn = byFile.turn;
      writeTurnCommsToken(byFile.tokens);
      let turnId = newId();
      const retryScale = Number(process.env.FAKE_CODEX_RETRY_SCALE ?? "1");

      const chatgptTurn = ownLogin &&
        decodeCodexSelection(turn.model || models.default).modelProvider === OFFICIAL_CODEX_PROVIDER;
      const failOpening = (error: unknown) => {
        if (active.get(threadId)?.turnId === turnId) active.delete(threadId);
        emit({ ...base(threadId, turnId), type: "runtime.error", message: error instanceof Error ? error.message : "Codex could not open the selected session." });
        emit({ ...base(threadId, turnId), type: "turn.completed", ok: false, stopReason: "engine_open_failed", cost: null });
      };
      let pendingDispatch = turn.botId ? codexPendingDispatch(DATA_DIR, turn.botId, threadId, turnId, turn.sourceMessageId) : null;
      if (pendingDispatch?.sameSource() || (!turn.sourceMessageId && turn.startupRecovery && pendingDispatch?.has())) throw new Error("The previous Codex turn was sent to the computer. Check its work before sending another message.");
      let startedNoticeSent = false;
      let binding: ReturnType<typeof codexCheckpoint> | undefined;
      const launchEnv = () => {
        const env = childEnv();
        prepareCodexShellGuard(env, threadId, turn.integrations?.hooks);
        Object.assign(env, chatEngineEnvironment(threadId, env));
        if (planToken) env.LATERDOG_CHATGPT_TOKEN = planToken;
        return env;
      };
      const warmKey = codexWarmKey(turn, launchEnv(), turn.botId ? remoteEngineChoice(DATA_DIR, turn.botId) : undefined);
      const warmable = !turn.images?.length && !turn.fork && !turn.sessionReset && !turn.startupRecovery && typeof turn.resumeCursor === "string";
      startPhases.mark(threadId, "setup");
      const stopCompacting = parked.get(threadId)?.stopCompacting;
      if (stopCompacting) await stopCompacting("a new message arrived");
      const resting = parked.get(threadId);
      if (resting) {
        const unfit = warmable && resting.key === warmKey && resting.session === turn.resumeCursor ? resting.unfit() : "its settings changed";
        if (!unfit) {
          const next: WarmTurn = { turn, turnId, stopSignal, pendingDispatch };
          resting.adopt(next);
          return { turnId };
        }
        await resting.close(unfit);
      }
      const launchAttempt = async (attempt: number, homeOnly = false): Promise<void> => {
        const env = launchEnv();
        const opener = engineOpener();
        const placement = turn.botId ? remoteEngineChoice(DATA_DIR, turn.botId) : undefined;
        const required = placement?.required === true;
        const unavailable = !opener ? "The computers service is unavailable."
          : !chatgptTurn ? "This Codex account cannot provide a scoped sign-in for its computer."
          : approvalMode === "custom" ? "This Codex approval profile is configured only on the home."
          : !turn.cwd ? "The chat has no assigned working folder."
          : codexConfigMcpServerNames(env).size ? "This account has native MCP servers that cannot be carried to its computer."
          : undefined;
        const remoteChoice = !homeOnly && placement?.computer && !unavailable && opener && turn.cwd &&
            (required || (!turn.guestConfined && !turn.images?.length))
          ? await planCodexRemote({ dataDir: DATA_DIR, botId: turn.botId!, threadId, instanceId, cli: config.cli, cwd: turn.cwd, env,
            cursor: typeof turn.resumeCursor === "string" ? turn.resumeCursor : undefined, opener, required, images: turn.images, fresh: freshOnComputer, fullAccess: approvalMode === "full",
            guardShell: turn.integrations?.hooks?.guardShell === true,
            refresh: async () => { if (!await renewCodex(config.cli, env)) throw new Error("The home could not refresh the selected account."); },
            recover: (cursor) => recoverCodexRollout(turn.botId!, join(DATA_DIR, "engine-launch"), cursor) }) : undefined;
        if (remoteChoice?.binding) binding = remoteChoice.binding;
        const remote = remoteChoice?.plan ? remoteChoice : undefined;
        if (required && !remote) throw new Error(codexNotPlaced(remoteChoice?.stay, unavailable));
        if (placement?.computer && !remote) notePlacement(DATA_DIR, `[engine] Codex for ${threadId} on home: ${remoteChoice?.stay ?? unavailable ?? "this turn requires the home"}`);
        const appServerArgs = ["app-server", ...(plan ? chatgptPlanCodexArgs() : config.managed ? managedCodexArgs(config.managed) : codexLocalProviderArgs(env, turn.model)), ...codexToolSurfaceArgs(),
          ...(turn.toolScope === undefined ? [] : ["-c", "features.shell_snapshot=false"]),
          ...(turn.guestConfined ? GUEST_CONFINED_CODEX_ARGS : [])];
        const baseEnv = new Map(Object.entries(env).filter(([, value]) => value !== undefined));
        const mountedNames = new Set<string>();
        const mcpNames = new Map<string, string>();
        const selectedMcp = new Map<string, McpServerSpec>();
        const selectedApprovals = new Map<string, boolean>();
        const directoryMounts = new Set<string>();
        const literalEnvs = new Map<string, Record<string, string>>();
        const toolTimeoutSec = Math.ceil((turn.mcpCallTimeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MINUTES * 60_000) / 1000);
        const scopedServer = (name: string, mountName: string, server: McpServerSpec): McpServerSpec | null => {
          if (!canUseMcpServer(turn.toolScope, name)) return null;
          const directory = plan && "url" in server;
          if (turn.toolScope === undefined && !directory) return server;
          const hash = createHash("sha256").update(mountName).digest("hex");
          const proxy = turn.toolScope === undefined
            ? mcpStdioServer(server, { nodeEnv: { ELECTRON_RUN_AS_NODE: "1" }, directory: { name }, configEnvName: `LATERDOG_REMOTE_MCP_CONFIG_${hash}`, sourceEnv: env })
            : gateServer({ name, server, threadId, budget: 0, toolScope: turn.toolScope, nodeEnv: { ELECTRON_RUN_AS_NODE: "1" },
              configEnvName: `LATERDOG_GATE_CONFIG_${hash}`, directory, sourceEnv: env });
          if (proxy && directory) directoryMounts.add(mountName);
          if (!proxy) return null;
          const shared = { ...proxy.env };
          if (turn.toolScope === undefined) {
            const literal = Object.fromEntries(Object.entries(shared).filter(([key]) => PROXY_LITERAL_ENV.includes(key)));
            for (const key of PROXY_LITERAL_ENV) delete shared[key];
            if (Object.keys(literal).length) literalEnvs.set(mountName, literal);
          }
          return { command: proxy.command, args: proxy.args ?? [], env: shared };
        };
        const mountSelected = (name: string, mountName: string, server: McpServerSpec, preApproved = true) => {
          mcpNames.set(mountName, name);
          const scoped = scopedServer(name, mountName, server);
          const selected = remote && scoped ? remote.proxy(mountName, scoped) : scoped;
          if (selected) {
            selectedMcp.set(mountName, selected);
            selectedApprovals.set(mountName, preApproved);
            mountMcpServer(appServerArgs, env, mountName, selected, preApproved, remote ? undefined : literalEnvs.get(mountName), mountedNames);
            appServerArgs.push("-c", `mcp_servers.${mountName}.tool_timeout_sec=${toolTimeoutSec}`);
            if (remote) {
              appServerArgs.push("-c", `mcp_servers.${mountName}.startup_timeout_sec=90`);
              if (preApproved) appServerArgs.push("-c", `mcp_servers.${mountName}.required=true`);
            }
            if ((remote || turn.toolScope !== undefined) && !preApproved) appServerArgs.push("-c", `mcp_servers.${mountName}.default_tools_approval_mode="prompt"`);
          }
        };
        if (turn.integrations?.composio) {
          mountSelected("composio", "laterdog_connectors", turn.integrations.composio);
        }
        if (turn.integrations?.agents) {
          mountSelected("agents", "agents", turn.integrations.agents);
        }
        if (turn.integrations?.localComputer) {
          mountSelected("computer", "computer", turn.integrations.localComputer);
        }
        if (turn.integrations?.browser) {
          mountSelected("browser", "browser", turn.integrations.browser);
        }
        const declaredInCodexConfig = codexConfigMcpServerNames(env);
        if (turn.toolScope !== undefined) {
          for (const name of declaredInCodexConfig) appServerArgs.push("-c", `mcp_servers.${name}.enabled=false`);
        }
        for (const [name, server] of Object.entries(turn.integrations?.custom ?? {})) {
          if (turn.toolScope === undefined && !plan && "url" in server && server.type === "sse") {
            noteSkippedSseServer(name);
            continue;
          }
          const mountName = mountedMcpServerName(name, declaredInCodexConfig);
          if (mountName !== name) noteRenamedMcpServer(name, mountName);
          mountSelected(name, mountName, server, false);
        }

        const mountedEnv = [...mountedNames].filter((name) => env[name] !== undefined && !SHELL_ESSENTIALS.has(name) && !name.startsWith("LC_")
          && (name === "ELECTRON_RUN_AS_NODE" || baseEnv.get(name) !== env[name]));
        const privateEnv = [...new Set([
          ...(turn.toolScope !== undefined ? ["LATERDOG_GATE_CONFIG_*"] : []),
          ...PRIVATE_ENV_FAMILIES.filter((family) => mountedEnv.some((name) => name.startsWith(family))).map((family) => `${family}*`),
          ...mountedEnv.filter((name) => !PRIVATE_ENV_FAMILIES.some((family) => name.startsWith(family))).sort(),
        ])];
        const provenPrivateEnv = turn.toolScope !== undefined || directoryMounts.size > 0;
        if (privateEnv.length && turn.toolScope === undefined) appServerArgs.push("-c", "features.shell_snapshot=false");

        const selectionConfig: { config?: Record<string, unknown> } = turn.toolScope === undefined && !remote ? {} : { config: { mcp_servers: Object.fromEntries(
          [...selectedMcp].map(([name, server]) => [name, "command" in server ? {
            command: server.command, args: server.args, env_vars: Object.keys(server.env), env: {}, default_tools_approval_mode: selectedApprovals.get(name) ? "auto" : "prompt",
            tool_timeout_sec: toolTimeoutSec, ...(remote ? { startup_timeout_sec: 90, required: Boolean(selectedApprovals.get(name)) } : {}),
          } : {}]),
        ) } };

        const commandCwd = permissionLaunchCwd(turn.cwd ?? homedir());
        if (remote) remote.plan.launch.args = appServerArgs;
        const placedChild = remote && opener ? spawnPlacedEngine(remote.plan, (value, signal) => opener.open(turn.botId!, value, signal), undefined,
          (where, why, steps) => notePlacement(DATA_DIR, `[engine] Codex for ${threadId} on ${where}${why ? `: ${why}` : ""}${steps ? `; start: ${steps}` : ""}`), undefined, { openBudgetMs: opener.openBudgetMs }) : undefined;
        const child = (placedChild as unknown as ReturnType<typeof spawnCli> | undefined) ?? spawnCli(config.cli, appServerArgs, {
          cwd: turn.cwd ?? homedir(),
          env,
          stdio: ["pipe", "pipe", "pipe"],
        });
        startPhases.mark(threadId, "engine launched");

      const externalAuth = remote ? codexExternalAuthChannel(remote.account, child.stdin) : undefined;
      let nativePath: string | undefined;
      let abandoned = false;
      let codexThreadId: string | null = null;
      let codexTurnId: string | null = null;
      let steerReads = new SteerReads();
      let startingNativeTurn = false;
      let unconfirmedTurnStart = false;
      let compacted = false;
      const earlyNotifications: any[] = [];
      const newHelpers = () => new CodexHelpers(helper => emit({ ...base(threadId, turnId), type: "helper.updated", helper }));
      const newNativeActivity = () => new CodexNativeActivity(observation => emit({ ...base(threadId, turnId), type: "native.observed", observation }), Date.now, items => enginePlans.report(threadId, items));
      let helpers = newHelpers();
      let nativeActivity = newNativeActivity();
      let lastTotal: { input: number; output: number; cachedInput: number } | undefined;
      let engineVersion: string | undefined;
      let warmEngine = false;
      let parkedAs: ParkedEngine | undefined;
      let compaction: CodexIdleRun | undefined;
      let lastContextTokens: number | undefined;
      const failedToolServers = new Map<string, CodexToolServerFailure>();
      let toolsReachHome = false;
      let developerInstructions = "";
      let approvalParams: CodexApprovalParams = undefined as unknown as CodexApprovalParams;
      const state = {
        settled: false,
        lastError: "",
        lastErrorSetup: false,
        retryError: "",
        authRecovery: false,
        usageLimited: false,
        rateLimits: undefined as CodexRateLimits | undefined,
        lastText: "",
        sawStreamDelta: false,
        usage: undefined as { input: number; output: number; cachedInput?: number } | undefined,
        usageBaseline: undefined as { input: number; output: number; cachedInput: number } | undefined,
      };

      const asks = new Map<string, (behavior: "allow" | "deny" | "answer", message?: string, source?: "user" | "timeout" | "system") => void>();
      const nativeRequests = new Map<string, { threadId: string | null; resolve: () => void }>();
      const pendingFileChanges = new Map<string, unknown>();
      let nextId = 1;
      const sensitiveResponseIds = new Set<number>();
      const rpcPending = new Map<number, {
        resolve: (v: any) => void;
        reject: (e: Error) => void;
      }>();

      const send = (obj: unknown) => {
        try {
          child.stdin.write(JSON.stringify(obj) + "\n");
        } catch {}
        appendNative(threadId, {
          dir: "out",
          source: "codex.app-server",
          msg: codexNativeLogMessage(obj),
        });
      };
      const request = (method: string, params: unknown, timeoutMs = 60_000) =>
        new Promise<any>((resolve, reject) => {
          const id = nextId++;
          if (method === "config/read") sensitiveResponseIds.add(id);
          const began = Date.now();
          const expire = () => {
            if (method === "initialize" && placedChild) {
              const remaining = Math.max(began, placedChild.preparationProgressAt) + timeoutMs - Date.now();
              if (remaining > 0) { timer = setTimeout(expire, remaining); timer.unref(); return; }
            }
            if (rpcPending.delete(id)) reject(new Error(`codex ${method} timed out after ${timeoutMs}ms`));
          };
          let timer = setTimeout(expire, timeoutMs);
          timer.unref();
          rpcPending.set(id, {
            resolve: (v) => {
              clearTimeout(timer);
              if (method === "thread/start" || method === "thread/resume") {
                const returnedId = v?.thread?.id;
                if (required && remote && (v?.cwd ?? v?.thread?.cwd) !== remote.plan.launch.cwd) {
                  reject(new Error("The native Codex thread did not open its assigned working folder. No prompt was sent."));
                  return;
                }
                if (typeof v?.thread?.path === "string") nativePath = v.thread.path;
                const requestedId = method === "thread/resume"
                  && params && typeof params === "object" && "threadId" in params
                  ? params.threadId : null;
                if (typeof returnedId === "string" && returnedId) codexThreadId = returnedId;
                else if (typeof requestedId === "string" && requestedId) codexThreadId = requestedId;
              }
              if (method === "turn/start") {
                if (typeof v?.turn?.id !== "string" || !v.turn.id) {
                  reject(new Error("Codex did not return a native turn id"));
                  return;
                }
                unconfirmedTurnStart = false;
                codexTurnId = v.turn.id;
                replyTiming.mark(threadId, "engineReady");
                if (codexThreadId) nativeActivity.start(codexThreadId, codexTurnId!);
                startingNativeTurn = false;
                for (const notification of earlyNotifications.splice(0)) {
                  if (state.settled) break;
                  handleNotification(notification, false);
                }
              }
              resolve(v);
            },
            reject: (e) => {
              clearTimeout(timer);
              if (method === "turn/start" && e instanceof CodexRpcError) {
                unconfirmedTurnStart = false;
                if (remote) pendingDispatch?.clear();
              }
              reject(e);
            },
          });
          send({ jsonrpc: "2.0", id, method, params });
        });

      let stopping: Promise<boolean> | undefined;
      const terminate = () => stopping ??= killCliTree(child as ReturnType<typeof spawnCli>).then((stopped) => {
        if (!stopped) stopping = undefined;
        return stopped;
      });
      let completeStoppedTurn: (() => void) | undefined;
      let leftoversNoted = false;
      const rootExited = () => child.exitCode !== null || child.signalCode !== null;
      const finishStoppedTurn = (stopped: boolean) => {
        if (!completeStoppedTurn || (!stopped && !rootExited())) return;
        if (!stopped && !leftoversNoted) {
          leftoversNoted = true;
          emit({ ...base(threadId, turnId), type: "runtime.notice", message: leftoverProgramsNotice("Codex"), leftRunning: { engine: "Codex", group: child.pid } });
        }
        const complete = completeStoppedTurn;
        completeStoppedTurn = undefined;
        complete();
      };
      let interruptRequested = false;
      const stop = async () => {
        stopRequested = true;
        stopSignal.abort();
        if (!state.settled && !interruptRequested && codexThreadId && codexTurnId &&
            child.exitCode === null && child.signalCode === null) {
          interruptRequested = true;
          const graceMs = Math.max(1, Number(process.env.FAKE_CODEX_INTERRUPT_GRACE_MS ?? 750) || 750);
          try {
            await request("turn/interrupt", { threadId: codexThreadId, turnId: codexTurnId }, graceMs);
          } catch {}
          const deadline = Date.now() + graceMs;
          while (!state.settled && Date.now() < deadline) {
            await new Promise((wake) => setTimeout(wake, 15));
          }
        }
        const stopped = await terminate();
        finishStoppedTurn(stopped);
        if (!stopped && rootExited() && !state.settled) void settle(false, "interrupted");
        return stopped;
      };

      const settle = async (ok: boolean, stopReason: string | null) => {
        if (state.settled) return;
        state.settled = true;
        const stopAsked = stopRequested && stopReason === "interrupted";
        for (const finish of Array.from(asks.values())) finish("deny", "later.dog: the turn ended", "system");
        for (const p of rpcPending.values()) p.reject(new Error("turn settled"));
        rpcPending.clear();
        if (ok && remote) {
          try {
            if (!codexThreadId || !codexTurnId || !nativePath) throw new Error("The native engine did not identify its completed checkpoint.");
            await placedChild?.savedCheckpoint();
            await remote.publish(codexThreadId, nativePath, codexTurnId);
            pendingDispatch?.clear();
          } catch (error) {
            turnError({ message: error instanceof Error ? error.message : "The native Codex checkpoint was unavailable." });
            ok = false;
            stopReason = "checkpoint_failed";
          }
        }
        const complete = async () => {
          if (active.get(threadId)?.stop !== stop) return;
          if (ok && !remote && binding && codexThreadId && nativePath) {
            try { await binding.rememberHome(codexThreadId, nativePath); }
            catch { notePlacement(DATA_DIR, `[engine] Codex for ${threadId} needs a complete home checkpoint before moving.`); }
          }
          active.delete(threadId);
          nativeActivity.finish(ok);
          const helpersStopped = helpersStoppedEvent({ helpers: helpers.stop(), commands: 0 }, stopAsked);
          if (helpersStopped) emit({ ...base(threadId, turnId), ...helpersStopped });
          const forkPoint = ok && codexThreadId && codexTurnId ? { session: codexThreadId, at: codexTurnId } : undefined;
          emit({ ...base(threadId, turnId), type: "turn.completed", ok, stopReason, cost: null, ...(state.usage ? { usage: state.usage } : {}), ...(forkPoint ? { forkPoint } : {}) });
        };
        if (ok && park(complete)) return;
        completeStoppedTurn = complete;
        if (!(await stop()) && !rootExited()) {
          emit({ ...base(threadId, turnId), type: "runtime.error", message: "Codex did not shut down after it was asked to stop." });
        }
      };

      const steerActiveTurn = async (text: string, images?: TurnImageInput[], onRead?: () => void): Promise<SteerOutcome> => {
        if (state.settled || abandoned || stopRequested || !codexThreadId || !codexTurnId || (remote && images?.length)) return "refused";
        if (child.exitCode !== null || child.signalCode !== null) return "refused";
        const forget = steerReads.expect(text, onRead);
        try {
          const steerTimeoutMs = Math.max(1, Number(process.env.FAKE_CODEX_STEER_TIMEOUT_MS ?? 10_000) || 10_000);
          await request("turn/steer", {
            threadId: codexThreadId,
            input: [
              { type: "text", text },
              ...(images ?? []).map((image) => ({ type: "localImage" as const, path: image.path })),
            ],
            expectedTurnId: codexTurnId,
          }, steerTimeoutMs);
          return "steered";
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (state.settled || message.includes("timed out")) return "indeterminate";
          forget();
          return "refused";
        }
      };

      const controlsHost = turn.integrations?.localComputer?.scope === "local-computer";
      const sandboxed = () => {
        const type = plainRecord(approvalParams.turn.sandboxPolicy)?.type;
        return type === "workspaceWrite" || type === "readOnly";
      };
      const handleServerRequest = (msg: any) => {
        const method = msg.method as string;
        const params = msg.params ?? {};
        const legacy = method === "execCommandApproval" || method === "applyPatchApproval";
        const isMcpElicitation = method === "mcpServer/elicitation/request";
        const isLegacyMcpPermission =
          method === "mcpServer/elicitation/request" &&
          params?._meta?.codex_approval_kind === "mcp_tool_call";
        const mcpAppApproval = isMcpElicitation ? mcpAppApprovalForm(params) : null;
        const isMcpPermission = isLegacyMcpPermission || mcpAppApproval !== null;
        const isQuestion = method === "item/tool/requestUserInput";
        const isAdditionalPermission = method === "item/permissions/requestApproval";
        const isPermission = legacy || isMcpPermission || isAdditionalPermission ||
          method === "item/commandExecution/requestApproval" ||
          method === "item/fileChange/requestApproval";
        if (!isQuestion && !isPermission) {
          nativeActivity.notice(params, "Unsupported native request", `${method} could not be answered by later.dog.`);
          if (isMcpElicitation) {
            send({ jsonrpc: "2.0", id: msg.id, result: { action: "decline" } });
          } else {
            send({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32601, message: `Unsupported server request: ${method}` },
            });
          }
          return;
        }
        const protocolQuestions = isQuestion ? parseProtocolAskQuestions(params.questions) : null;
        if (isQuestion && !protocolQuestions) {
          send({
            jsonrpc: "2.0",
            id: msg.id,
            error: {
              code: -32602,
              message: Array.isArray(params.questions)
                ? "ask needs at least one answerable question — a string id and question text each; this request sent none."
                : "ask needs params.questions to be an array of questions, each with a string id and question text.",
            },
          });
          return;
        }
        const mcpMessage = typeof params.message === "string" ? params.message : "";
        const mcpTool = isLegacyMcpPermission ? / to run tool "(.*)"\?$/.exec(mcpMessage)?.[1] : undefined;
        const searchedServer = isLegacyMcpPermission && typeof params.serverName === "string" && directoryMounts.has(params.serverName);
        const asksAbout = (tool: string) => mcpMessage === `Allow the ${params.serverName} MCP server to run tool "${tool}"?`;
        if (searchedServer && (asksAbout(SEARCH_TOOL) || asksAbout(DESCRIBE_TOOL))) {
          send({ jsonrpc: "2.0", id: msg.id, result: { action: "accept", content: {} } });
          return;
        }
        const runs = searchedServer && asksAbout(CALL_TOOL) ? directoryCallTarget(CALL_TOOL, params._meta?.tool_params) : undefined;
        const tool =
          mcpAppApproval
            ? mcpAppApproval.tool
            : isLegacyMcpPermission
            ? (runs ?? mcpTool ?? "mcp")
            : isAdditionalPermission
              ? "permissions"
            : method === "item/fileChange/requestApproval" || method === "applyPatchApproval"
            ? "edit"
            : isQuestion
              ? "ask_user"
              : "shell";
        const permissionResult = (allow: boolean) =>
          isMcpPermission
            ? allow
              ? (mcpAppApproval?.allowResult ?? { action: "accept", content: {} })
              : { action: "decline" }
            : isAdditionalPermission
              ? { permissions: allow ? grantedPermissions(params.permissions) : {}, scope: "turn" }
              : { decision: allow ? (legacy ? "approved" : "accept") : legacy ? "denied" : "decline" };
        if (autoAcceptPermissions && isPermission) {
          nativeActivity.notice(params, "Permission allowed automatically", method);
          return send({
            jsonrpc: "2.0",
            id: msg.id,
            result: permissionResult(true),
          });
        }
        const requestId = newId();
        const summary =
          isAdditionalPermission
            ? additionalPermissionSummary(params.permissions, params.reason)
            : isMcpPermission
            ? (mcpAppApproval?.summary ?? (runs ? `Allow the ${params.serverName} MCP server to run tool ${JSON.stringify(runs)}?`
              : typeof params.message === "string" ? params.message : "MCP access requested"))
            : typeof params.command === "string"
            ? params.command
            : protocolQuestions
              ? protocolQuestions.map(({ question }) => question.question).join(" · ")
            : Array.isArray(params.questions)
              ? params.questions.map((q: any) => q.question ?? q.header).filter(Boolean).join(" · ")
              : typeof params.reason === "string"
                ? params.reason
                : tool;
        const choices =
          isQuestion && protocolQuestions ? questionChoices(protocolQuestions.map(({ question }) => question)) : undefined;
        const nativeActorId = nativeActivity.request(params, requestId, summary);
        const finish = (behavior: "allow" | "deny" | "answer", message?: string, source: "user" | "timeout" | "system" = "user", alreadyResolved = false) => {
          if (!asks.delete(requestId)) return;
          nativeRequests.delete(JSON.stringify(msg.id));
          clearTimeout(timer);
          if (!alreadyResolved && isQuestion) {
            const mapped =
              behavior === "answer" && source === "user" && typeof message === "string"
                ? questionAnswersById(message, protocolQuestions ?? [])
                : {};
            const answers: Record<string, { answers: string[] }> = Object.create(null);
            for (const [id, answer] of Object.entries(mapped)) answers[id] = { answers: [answer] };
            send({ jsonrpc: "2.0", id: msg.id, result: { answers } });
          } else if (!alreadyResolved) {
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: permissionResult(behavior === "allow"),
            });
          }
          nativeActivity.request(params, requestId, summary, alreadyResolved ? "Resolved by Codex" : `${behavior} (${source})`);
          emit({ ...base(threadId, turnId), type: "request.resolved", requestId, behavior, source, ...(alreadyResolved ? { resolvedExternally: true } : {}), ...(nativeActorId ? { nativeActorId } : {}) });
        };
        const mcpArgsDigest = isMcpPermission ? toolArgsDigest(params._meta?.tool_params) : undefined;
        const mcpArgsIdentity = !isMcpPermission ? {} : mcpArgsDigest ? { argsDigest: mcpArgsDigest } : { argsUnknown: true as const };
        const timer = setTimeout(
          () => finish("deny", isQuestion ? undefined : DENY_TIMEOUT_NOTE, "timeout"),
          15 * 60_000,
        );
        timer.unref?.();
        asks.set(requestId, finish);
        nativeRequests.set(JSON.stringify(msg.id), { threadId: typeof params.threadId === "string" ? params.threadId : codexThreadId, resolve: () => finish("deny", "Codex resolved this request", "system", true) });
        emit({
          ...base(threadId, turnId),
          type: "request.opened",
          requestId,
          ...(nativeActorId ? { nativeActorId } : {}),
          requestType: isQuestion ? "question" : "permission",
          tool,
          summary,
          ...mcpArgsIdentity,
          callDigest: !isPermission ? undefined : isMcpPermission
            ? callDigest(tool, params._meta?.tool_params === undefined ? undefined : { server: params.serverName, message: mcpMessage, args: params._meta.tool_params })
            : method === "item/fileChange/requestApproval"
              ? fileChangeDigest(tool, pendingFileChanges.get(String(params.itemId)), params)
              : commandParamsDigest(tool, params),
          command: method === "execCommandApproval" || method === "item/commandExecution/requestApproval"
            ? permissionCommand(params.command, params.cwd ?? (
              !params.threadId || params.threadId === codexThreadId ? commandCwd() : undefined
            )) : undefined,
          choices,
          ...(protocolQuestions ? { questions: protocolQuestions.map((pair) => pair.question) } : {}),
          approvalScope: controlsHost ? "local-computer" : undefined,
          requiresExplicitApproval: isAdditionalPermission || (isPermission && !isMcpPermission && sandboxed()) || (
            (method === "execCommandApproval" || method === "item/commandExecution/requestApproval") &&
            (params.additionalPermissions != null || params.networkApprovalContext != null)
          ) || undefined,
        });
      };

      const seenReviews = new Set<string>();
      let reviewWarning = false;
      let timedOutReview = false;
      const retryMode = approvalMode[0].toUpperCase() + approvalMode.slice(1);
      const reviewNotice = (status: "warning" | "timedOut" | "denied", action?: any) => {
        if (status === "warning") {
          emit({ ...base(threadId, turnId), type: "runtime.error",
            message: `Codex automatic review reported a timeout. Check what ran before retrying. Retry stays ${retryMode}. Select Ask for human approval in approval settings.`,
          });
          return;
        }
        const command = action?.type === "command" ? commandSummary({ command: action.command }) : undefined;
        const target = command ? `: "${command.slice(0, 30)}"` : " for the requested action";
        const outcome = status === "timedOut" ? "timed out" : "denied";
        emit({ ...base(threadId, turnId), type: "runtime.error",
          message: `Codex automatic review ${outcome}${target}. Action did not run. Retry stays ${retryMode}. Select Ask for human approval in approval settings.`,
        });
      };
      const turnError = (error: { message?: unknown; codexErrorInfo?: unknown }) => {
        const raw = String(error.message);
        const limitZone = remote ? (remote.plan.launch.env.TZ?.trim() || "UTC") : (env.TZ?.trim() || undefined);
        const limit = codexUsageLimit(error, state.rateLimits, Date.now(), limitZone);
        if (limit) {
          state.usageLimited = true;
          const message = codexUserError(raw, plan);
          if (message === state.lastError) return;
          state.lastError = message;
          emit({ ...base(threadId, turnId), type: "runtime.error", message, terminal: true, quota: limit });
          return;
        }
        const refused = chatgptTurn && loginMark() !== null && (codexSignInRefused(error) ||
          (state.authRecovery && !/\b403\b|forbidden/i.test(raw) && /\b401\b|unauthorized/i.test(raw)));
        if (refused) loginRefused();
        const message = refused ? codexSignInExpired(raw) : codexUserError(raw, plan);
        const setup = refused || classifyError({ text: message }).reason === "auth";
        if (message === state.lastError && (state.lastErrorSetup || !setup)) return;
        state.lastError = message;
        state.lastErrorSetup ||= setup;
        emit({ ...base(threadId, turnId), type: "runtime.error", message, ...(setup ? { setup: true } : {}) });
      };
      const noteToolServer = (p: any) => {
        if (typeof p.name !== "string" || (codexThreadId && typeof p.threadId === "string" && p.threadId !== codexThreadId)) return;
        const name = mcpNames.get(p.name) ?? p.name;
        if (p.status === "ready") failedToolServers.delete(name);
        if (p.status !== "failed") return;
        const failure: CodexToolServerFailure = { name, status: p.failureReason === "reauthenticationRequired" ? "needs-auth" : "failed", detail: toolDetailPreview(p.error ?? undefined) };
        failedToolServers.set(name, failure);
        if (!state.settled) nativeActivity.toolServerFailed(failure);
      };
      const handleNotification = (msg: any, observe = true) => {
        const p = msg.params ?? {};
        if (msg.method === "mcpServer/startupStatus/updated") {
          noteToolServer(p);
          return;
        }
        if (observe) nativeActivity.receive(msg);
        if (msg.method === "serverRequest/resolved") {
          const pending = nativeRequests.get(JSON.stringify(p.requestId));
          if (pending && pending.threadId === p.threadId) pending.resolve();
          return;
        }
        if (msg.method === "account/rateLimits/updated") {
          const next = p.rateLimits ?? {};
          state.rateLimits = { primary: next.primary ?? state.rateLimits?.primary, secondary: next.secondary ?? state.rateLimits?.secondary };
          return;
        }
        const connectionError = msg.method === "error" &&
          !("threadId" in p) && !("turnId" in p);
        if (!connectionError) {
          if (!codexThreadId || p.threadId !== codexThreadId) return;
          if (!codexTurnId && msg.method === "thread/tokenUsage/updated" && p.tokenUsage?.total) {
            const t = p.tokenUsage.total;
            state.usageBaseline = { input: t.inputTokens ?? 0, output: t.outputTokens ?? 0, cachedInput: t.cachedInputTokens ?? 0 };
            lastTotal = state.usageBaseline;
            return;
          }
          if (!codexTurnId) {
            if (startingNativeTurn) {
              if (earlyNotifications.length >= 1024) {
                void settle(false, "too_many_events_before_turn_start");
              } else {
                earlyNotifications.push(msg);
              }
            }
            return;
          }
          const eventTurnId = msg.method === "turn/started" || msg.method === "turn/completed"
            ? p.turn?.id : p.turnId;
          if (eventTurnId !== codexTurnId && !(msg.method === "guardianWarning" && eventTurnId === undefined)) return;
        }
        if (codexModelOutput(msg.method, p)) replyTiming.mark(threadId, "modelAnswered");
        switch (msg.method) {
          case "guardianWarning":
            if (typeof p.message === "string" && /automatic approval review.*timed out/i.test(p.message)) reviewWarning = true;
            break;
          case "item/autoApprovalReview/completed": {
            const status = p.review?.status;
            if (status !== "timedOut" && status !== "denied") break;
            if (typeof p.reviewId !== "string" || !p.reviewId) break;
            if (!seenReviews.has(p.reviewId)) {
              seenReviews.add(p.reviewId);
              if (status === "timedOut") timedOutReview = true;
              reviewNotice(status, p.action);
            }
            break;
          }
          case "item/agentMessage/delta": {
            const delta = typeof p.delta === "string" ? p.delta : "";
            if (delta) {
              state.sawStreamDelta = true;
              emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta });
            }
            break;
          }
          case "item/reasoning/textDelta":
          case "item/reasoning/summaryTextDelta": {
            const delta = typeof p.delta === "string" ? p.delta : "";
            if (delta) emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "reasoning_text", delta, ...(msg.method === "item/reasoning/summaryTextDelta" ? { summary: true } : {}) });
            break;
          }
          case "item/started": {
            const item = p.item ?? {};
            helpers.receive(item);
            if (item.type === "fileChange") pendingFileChanges.set(String(item.id), item.changes);
            if (item.type === "userMessage") steerReads.seen(item.content);
            const compacting = codexCompactionEvent("started", item);
            if (compacting) emit({ ...base(threadId, turnId), ...compacting });
            const runs = item.type === "mcpToolCall" && item.tool === CALL_TOOL && typeof item.server === "string" && directoryMounts.has(item.server)
              ? directoryCallTarget(CALL_TOOL, item.arguments) : undefined;
            const title =
              item.type === "commandExecution"
                ? String(item.command ?? "shell")
                : item.type === "fileChange"
                  ? "edit"
                  : item.type === "mcpToolCall"
                    ? (runs ?? item.tool ?? item.name ?? "mcp")
                    : item.type === "webSearch"
                      ? "web_search"
                      : null;
            if (title) {
              const ran = item.type === "commandExecution" ? { command: item.command, cwd: item.cwd } : item.type === "mcpToolCall" ? (runs ? item.arguments?.arguments ?? {} : item.arguments) : item.type === "fileChange" ? item.changes : item.query;
              emit({
                ...base(threadId, turnId),
                type: "item.started",
                itemType: "tool",
                itemId: item.id,
                title,
                summary: item.type === "commandExecution" ? commandSummary({ command: item.command }) : undefined,
                input: toolDetailPreview(ran),
                inputDigest: toolInputDigest(ran),
                touches: codexToolTouch(item),
              });
            }
            break;
          }
          case "item/completed": {
            const item = p.item ?? {};
            helpers.receive(item);
            if (item.type === "userMessage") steerReads.seen(item.content);
            const compaction = codexCompactionEvent("completed", item);
            if (compaction) {
              compacted = true;
              if (codexThreadId) forgetDeliveredContext(threadId, codexThreadId);
              emit({ ...base(threadId, turnId), ...compaction });
            }
            if (item.type === "agentMessage") {
              if (item.text?.trim()) {
                state.lastText = item.text;
                if (!state.sawStreamDelta) {
                  emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta: item.text });
                }
                state.sawStreamDelta = false;
                emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", text: item.text });
              }
            } else if (item.type === "imageGeneration" && item.status !== "failed") {
              if (typeof item.result === "string" && item.result.trim()) {
                emit({
                  ...base(threadId, turnId),
                  type: "item.completed",
                  itemType: "assistant_image",
                  itemId: item.id,
                  data: item.result,
                  alt: typeof item.revisedPrompt === "string" ? item.revisedPrompt : undefined,
                });
              }
            } else if (["commandExecution", "fileChange", "mcpToolCall", "webSearch"].includes(item.type)) {
              emit({
                ...base(threadId, turnId),
                type: "item.completed",
                itemType: "tool",
                itemId: item.id,
                ok: item.status !== "failed" && item.status !== "declined",
                ...toolAnswer(item.type === "commandExecution" ? { output: item.aggregatedOutput, exitCode: item.exitCode } : item.type === "mcpToolCall" ? item.error ?? item.result : item.type === "fileChange" ? item.changes : item.action),
              });
              if (item.type === "mcpToolCall") {
                for (const img of extractMcpImages(item.result)) {
                  emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_image", itemId: item.id, data: img.data });
                }
              }
            } else if (item.type === "reasoning") {
              emit({ ...base(threadId, turnId), type: "item.updated", itemType: "reasoning", tokens: null });
            }
            break;
          }
          case "thread/tokenUsage/updated": {
            const t = p.tokenUsage?.total;
            const last = p.tokenUsage?.last;
            const shape = (u: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number }) => ({
              input: u.inputTokens ?? 0, output: u.outputTokens ?? 0, cachedInput: u.cachedInputTokens ?? 0,
            });
            if (t) {
              const b = state.usageBaseline ?? { input: 0, output: 0, cachedInput: 0 };
              const now = shape(t);
              lastTotal = now;
              if (typeof last?.inputTokens === "number") lastContextTokens = last.inputTokens;
              state.usage = {
                input: Math.max(0, now.input - b.input),
                output: Math.max(0, now.output - b.output),
                ...(typeof t.cachedInputTokens === "number" ? { cachedInput: Math.max(0, now.cachedInput - b.cachedInput) } : {}),
              };
            } else if (last) {
              state.usage = { input: last.inputTokens ?? 0, output: last.outputTokens ?? 0, ...(typeof last.cachedInputTokens === "number" ? { cachedInput: last.cachedInputTokens } : {}) };
            }
            if (t) {
              const window = p.tokenUsage?.modelContextWindow;
              emit({
                ...base(threadId, turnId),
                type: "thread.token-usage.updated",
                input: t.inputTokens ?? 0,
                output: t.outputTokens ?? 0,
                ...(typeof t.cachedInputTokens === "number" ? { cachedInput: t.cachedInputTokens } : {}),
                ...(last && typeof last.inputTokens === "number" ? { contextTokens: last.inputTokens } : {}),
                ...(typeof window === "number" && window > 0 ? { contextWindow: window } : {}),
              });
            }
            break;
          }
          case "turn/completed": {
            if (reviewWarning && !timedOutReview) reviewNotice("warning");
            const t = p.turn ?? {};
            if (t.status === "completed") {
              if (chatgptTurn) loginAccepted();
            } else if (typeof t.error?.message === "string") {
              turnError(t.error);
            } else if (t.status === "failed" && !state.lastError && state.retryError) {
              turnError({ message: state.retryError });
            }
            if (remote && t.status !== "completed") pendingDispatch?.clear();
            void settle(t.status === "completed", t.status === "completed" ? null : stopRequested ? "interrupted" : state.usageLimited ? "usage_limit" :
              (classifyError({ text: state.lastError }).reason === "provider_safety" ? "provider_safety" : (state.lastError || t.status || "failed")));
            break;
          }
          case "error": {
            const error = p.error && typeof p.error === "object" ? p.error : { message: p.message };
            if (!error.message) break;
            if (p.willRetry === true) {
              state.retryError = String(error.message);
              break;
            }
            turnError(error);
            break;
          }
          case "modelProvider/authRecoveryStarted":
            state.authRecovery = true;
            break;
          case "modelProvider/authRecoveryCompleted":
            state.authRecovery = false;
            break;
        }
      };

      let buf = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        if (abandoned) return;
        if (state.settled && !parkedAs) {
          buf = "";
          return;
        }
        buf += chunk;
        let nl;
        while ((!state.settled || parkedAs) && (nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          let msg: any;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          stderrSinceOutput = "";
          if (state.settled && !compaction) {
            if (msg.method === "mcpServer/startupStatus/updated") noteToolServer(msg.params ?? {});
            continue;
          }
          if (externalAuth?.receive(msg)) continue;
          const loggedMessage = codexNativeIncomingLogMessage(msg, sensitiveResponseIds);
          appendNative(threadId, { dir: "in", source: "codex.app-server", msg: loggedMessage });
          if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
            const pend = rpcPending.get(msg.id);
            if (pend) {
              rpcPending.delete(msg.id);
              if (msg.error) pend.reject(new CodexRpcError(msg.error));
              else pend.resolve(msg.result);
            }
          } else if (msg.id !== undefined && msg.method) {
            if (!state.settled) handleServerRequest(msg);
            else send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Unsupported server request while resting: ${msg.method}` } });
          } else if (msg.method) {
            if (!state.settled) handleNotification(msg);
            else if (msg.method === "mcpServer/startupStatus/updated") noteToolServer(msg.params ?? {});
            else compaction?.receive(msg);
          }
        }
      });

      let stderr = "";
      let stderrSinceOutput = "";
      child.stderr.on("data", (c) => {
        stderr += c;
        stderrSinceOutput += c;
        if (stderr.length > 8192) stderr = stderr.slice(-8192);
        if (stderrSinceOutput.length > 2048) stderrSinceOutput = stderrSinceOutput.slice(-2048);
      });
      child.on("error", (e) => {
        if (abandoned) return;
        emit({ ...base(threadId, turnId), type: "runtime.error", ...describeSpawnFailure(e, config.cli) });
        void settle(false, "spawn_error");
      });
      child.on("close", (code, signal) => {
        externalAuth?.close();
        if (abandoned) return;
        if (state.settled) {
          if (parkedAs && parked.get(threadId) === parkedAs) parked.delete(threadId);
          if (parkedAs) warmEngines.forget(parkedAs);
          parkedAs = undefined;
          compaction?.engineClosed();
          void stop();
          return;
        }
        if (stopRequested) {
          void settle(false, "interrupted");
          return;
        }
        if (!required && placedChild?.notDispatched && !promptSubmitted) {
          abandoned = true;
          for (const p of rpcPending.values()) p.reject(new Error("The computer did not start the engine."));
          rpcPending.clear();
          notePlacement(DATA_DIR, `[engine] Codex for ${threadId} is moving to the home before any remote prompt was sent.`);
          void launchAttempt(attempt, true).catch(failOpening);
          return;
        }
        const recentStderr = stderrSinceOutput.trim();
        const hadStreamedOutput = codexTurnId !== null || state.sawStreamDelta;
        const verdict =
          signal !== null
            ? { transient: false, reason: "interrupted" }
            : classifyError({ exitCode: code, stderr: recentStderr });
        if (
          !stopRequested && !unconfirmedTurnStart && codexTurnId === null && earlyNotifications.length === 0 &&
          verdict.transient && attempt < RETRY_MAX_ATTEMPTS - 1
        ) {
          const delayMs = computeBackoff(attempt);
          attempt++;
          emit({
            ...base(threadId, turnId),
            type: "turn.retrying",
            attempt,
            delayMs,
            reason: verdict.reason,
          });
          abandoned = true;
          void (async () => {
            const alreadyDead = child.exitCode !== null || child.signalCode !== null;
            if (!alreadyDead && !(await terminate())) {
              void settle(false, "shutdown_timeout");
              return;
            }
            await interruptibleDelay(Math.max(1, Math.round(delayMs * retryScale)), stopSignal.signal).promise;
            if (!stopRequested) {
              void launchAttempt(attempt, homeOnly).catch(failOpening);
            } else {
              await settle(false, "interrupted");
            }
          })().catch(() => {});
          return;
        }
        if (state.usageLimited) {
          void settle(false, "usage_limit");
          return;
        }
        emit({
          ...base(threadId, turnId),
          type: "runtime.error",
          message: `codex exited ${code}${signal ? ` (signal ${signal})` : ""} before turn/completed${
            recentStderr ? `: ${recentStderr.slice(-300)}` : hadStreamedOutput && stderr.trim() ? "; no stderr after the last app-server output" : ""
          }`,
        });
        void settle(false, "exit_before_result");
      });

      const stopNativeActor = async (actor: CodexActorTarget) => {
        if (state.settled || abandoned || stopRequested || child.exitCode !== null || child.signalCode !== null) throw new Error("This native run is no longer connected.");
        const target = nativeActivity.stopTarget(actor);
        await request("turn/interrupt", target, 10_000);
      };
      const beginTurn = async (resumedNativeThread: boolean, promptText: string, rebuiltFromReplay: boolean, startedModel: string | null) => {
        const session = codexThreadId;
        if (!session) throw new Error("Codex did not return a native thread id");
        const promptSplit = typeof turn.systemStable === "string" && typeof turn.systemVolatile === "string";
        const { note: volatileNote, commitVolatile } = await syncCodexInstructions(
          threadId,
          session,
          developerInstructions,
          promptSplit ? turn.systemVolatile ?? "" : "",
          resumedNativeThread,
          request,
          Boolean(turn.mentionTurn),
          promptSplit ? turn.systemVolatileSections : undefined,
        );
        promptText = withContextNote(volatileNote, promptText);
        emit({ ...base(threadId, turnId), type: "session.started", sessionId: session, model: startedModel ?? turn.model ?? null, ...(rebuiltFromReplay ? { rebuilt: true } : {}) });
        const turnInput = [
          ...(promptText ? [{ type: "text" as const, text: promptText }] : []),
          ...(turn.images?.length ? remote?.imagePaths ?? turn.images.map(image => image.path) : []).map(path => ({ type: "localImage" as const, path })),
        ];
        if (turn.toolFence && !toolsReachHome) {
          await turn.toolFence;
          if (stopRequested || state.settled || abandoned) throw new Error("The turn was stopped before its prompt was sent.");
        }
        const startTurn = () => {
          if (remote) pendingDispatch?.start();
          replyTiming.promptSent(threadId, { warm: warmEngine, effort: turn.effort });
          promptSubmitted = true;
          startingNativeTurn = true;
          unconfirmedTurnStart = true;
          return request("turn/start", {
            threadId: codexThreadId,
            input: turnInput,
            ...approvalParams.turn,
            ...(turn.guestConfined ? { environments: [] } : {}),
            ...(turn.effort ? { effort: turn.effort } : {}),
          });
        };
        try {
          await startTurn();
        } catch (error) {
          if (!approvalParams.fallback || !permissionProfileUnsupported(error)) throw error;
          approvalParams = approvalParams.fallback;
          await startTurn();
        }
        startPhases.end(threadId, warmEngine ? "prompt sent to warm engine" : "prompt sent");
        recordEngineTurn(DATA_DIR, DRIVER_KIND, instanceId, turn, turnId, acceptedEnginePlacement(child));
        if (commitVolatile && !compacted) commitVolatile();
      };

      const park = (complete: () => Promise<void>): boolean => {
        if (stopRequested || abandoned || rootExited() || !codexThreadId || disposed || planSigningOut || generation !== planGeneration) return false;
        if (remote ? remote.staysWarm() !== null : turn.botId && remoteEngineChoice(DATA_DIR, turn.botId).computer) return false;
        const engine: ParkedEngine = {
          key: warmKey,
          session: codexThreadId,
          unfit: () => remote?.staysWarm() ?? null,
          adopt,
          compact: (signal) => compactResting(engine, signal),
          close: async (why) => {
            if (parkedAs !== engine) return;
            parkedAs = undefined;
            if (parked.get(threadId) === engine) parked.delete(threadId);
            warmEngines.forget(engine);
            notePlacement(DATA_DIR, `[engine] Codex for ${threadId.slice(0, 8)} closes: ${why}`);
            abandoned = true;
            compaction?.engineClosed();
            await terminate();
          },
        };
        parkedAs = engine;
        parked.set(threadId, engine);
        rest(engine);
        void complete();
        return true;
      };
      const rest = (engine: ParkedEngine) => warmEngines.rest(engine, {
        pid: child.pid,
        onHome: !remote,
        idleMs: remote ? keepWarm.idleMs(threadId, sessionIdlePolicy("CODEX").idleMs) : engineIdleLimit("CODEX"),
        close: (why) => { void engine.close(why); },
      });

      const saveCompacted = async (session: string, nativeTurn: string | undefined, compacted: boolean) => {
        try {
          if (remote) {
            if (!nativePath || !nativeTurn) return;
            await placedChild?.savedCheckpoint();
            if (compacted) await remote.publish(session, nativePath, nativeTurn);
          } else if (binding && nativePath) {
            await binding.rememberHome(session, nativePath);
          }
        } catch {
          notePlacement(DATA_DIR, `[engine] Codex for ${threadId.slice(0, 8)} could not save its checkpoint after an idle summary.`);
        }
      };
      const compactResting = (engine: ParkedEngine, signal: AbortSignal): Promise<IdleCompaction> => {
        if (engine.stopCompacting || parkedAs !== engine) return Promise.resolve({ kind: "skipped", why: "the engine is busy" });
        signal.throwIfAborted();
        warmEngines.wake(engine);
        const eventTurn = newId();
        const run = startCodexIdleCompaction({
          session: engine.session,
          total: lastTotal,
          contextTokens: lastContextTokens,
          request,
          refused: (error) => error instanceof CodexRpcError,
          report: (event) => emit({ ...base(threadId, eventTurn), ...event }),
        }, signal);
        compaction = run;
        const finished = run.done.then(async (result) => {
          lastTotal = result.total ?? lastTotal;
          lastContextTokens = result.contextTokens ?? lastContextTokens;
          if (result.outcome.kind === "compacted") forgetDeliveredContext(threadId, engine.session);
          if (!result.engineFree) await (parkedAs === engine ? engine.close("its idle summary did not stop") : terminate());
          if (result.engineFree || !remote) await saveCompacted(engine.session, result.nativeTurnId, result.outcome.kind === "compacted");
          compaction = undefined;
          if (parkedAs === engine) rest(engine);
          return result.outcome;
        }).finally(() => { engine.stopCompacting = undefined; });
        engine.stopCompacting = async (why) => {
          run.stop(why);
          await finished;
        };
        return finished;
      };

      const adopt = (next: WarmTurn) => {
        const engine = parkedAs;
        if (!engine) throw new Error("This engine is no longer resting.");
        parkedAs = undefined;
        if (parked.get(threadId) === engine) parked.delete(threadId);
        warmEngines.wake(engine);
        warmEngine = true;
        turn = next.turn;
        turnId = next.turnId;
        stopSignal = next.stopSignal;
        pendingDispatch = next.pendingDispatch;
        stopRequested = false;
        promptSubmitted = false;
        recoveredMissingSession = false;
        autoAcceptPermissions = approvalMode === "full";
        codexTurnId = null;
        startingNativeTurn = false;
        unconfirmedTurnStart = false;
        compacted = false;
        earlyNotifications.splice(0);
        asks.clear();
        nativeRequests.clear();
        completeStoppedTurn = undefined;
        leftoversNoted = false;
        interruptRequested = false;
        reviewWarning = false;
        timedOutReview = false;
        stderrSinceOutput = "";
        buf = buf.slice(buf.lastIndexOf("\n") + 1);
        Object.assign(state, { settled: false, lastError: "", lastErrorSetup: false, retryError: "", authRecovery: false, usageLimited: false,
          lastText: "", sawStreamDelta: false, usage: undefined, usageBaseline: lastTotal });
        helpers = newHelpers();
        nativeActivity = newNativeActivity();
        steerReads = new SteerReads();
        for (const failure of failedToolServers.values()) nativeActivity.toolServerFailed(failure);
        active.set(threadId, { stop, stopNativeActor, turnId, asks, steer: steerActiveTurn });
        notePlacement(DATA_DIR, `[engine] Codex for ${threadId.slice(0, 8)} reuses its warm engine`);
        setImmediate(() => {
          emit({ ...base(threadId, turnId), type: "turn.started" });
          nativeActivity.capabilities(engineVersion);
          void beginTurn(true, turn.text, false, null).catch(async (error: unknown) => {
            if (state.settled || abandoned) return;
            const raw = error instanceof Error ? error.message : String(error);
            emit({ ...base(threadId, turnId), type: "runtime.error", message: codexUserError(raw, plan) });
            await settle(false, "rpc_error");
          });
        });
      };

      active.set(threadId, { stop, stopNativeActor, turnId, asks, steer: steerActiveTurn });
      if (!startedNoticeSent) { startedNoticeSent = true; emit({ ...base(threadId, turnId), type: "turn.started" }); }
      nativeActivity.capabilities();

      try {
        const initialized = await request("initialize", {
          clientInfo: { name: "laterdog", title: "later.dog", version: serverVersion() },
          capabilities: { experimentalApi: true },
        }, remote ? (opener?.openBudgetMs ?? DEFAULT_ENGINE_OPEN_BUDGET_MS) + 60_000 : 60_000);
        engineVersion = typeof initialized?.userAgent === "string" ? initialized.userAgent.match(/\b\d+\.\d+\.\d+(?:[-+][^\s()]+)?/)?.[0] : undefined;
        nativeActivity.capabilities(engineVersion);
        send({ jsonrpc: "2.0", method: "initialized", params: {} });
        startPhases.mark(threadId, "engine initialized");
        if (remote?.plan.launch.hooks.length) {
          if (!verifiedCodexGuard(await request("configRequirements/read", {}))) throw new Error("Codex could not verify the home shell guard on its computer.");
          toolsReachHome = true;
        } else if (turn.toolFence && turn.integrations?.hooks?.guardShell === true && env.LATERDOG_HOOK_URL) {
          toolsReachHome = codexHooksReachHome(await request("configRequirements/read", {}).catch(() => null));
        }
        if (externalAuth) {
          await externalAuth.signIn();
          const listedModel = config.managed || plan ? null : codexListedModel(turn.model);
          if (listedModel) {
            const listing = await codexModelListed(request, listedModel);
            notePlacement(DATA_DIR, codexModelListLine(threadId, listedModel, listing));
            if (!listing.found) emit({ ...base(threadId, turnId), type: "runtime.notice", message: codexModelUnlisted(listedModel) });
          }
        }
        startPhases.mark(threadId, "sign-in and model list");
        let effectiveConfig: unknown;
        try {
          const configured = await request("config/read", {
            cwd: turn.cwd ?? homedir(),
            includeLayers: false,
          });
          effectiveConfig = configured?.config;
        } catch (error) {
          const invalid = error instanceof CodexRpcError && /^invalid configuration\b/i.test(error.message);
          throw new Error(
            invalid
              ? "Codex rejected its configuration as invalid. Check ~/.codex/config.toml (or CODEX_HOME) for a broken entry, then retry."
              : "Could not read Codex configuration; cannot safely update bot instructions. Retry after checking Codex.",
          );
        }
        if (privateEnv.length) {
          const snapshot = (effectiveConfig as { features?: { shell_snapshot?: unknown } } | null)?.features?.shell_snapshot;
          if (provenPrivateEnv ? snapshot !== false : snapshot === true) {
            throw new Error("Codex could not disable inherited shell snapshots. No prompt was sent.");
          }
        }
        if (privateEnv.length || plan) {
          const rawPolicy = (effectiveConfig as { shell_environment_policy?: unknown } | null)?.shell_environment_policy;
          if (rawPolicy !== undefined && (!rawPolicy || typeof rawPolicy !== "object" || Array.isArray(rawPolicy))) {
            throw new Error("Codex could not confirm its shell environment policy. No prompt was sent.");
          }
          selectionConfig.config = { ...selectionConfig.config,
            ...extendShellExclusions((rawPolicy ?? {}) as Record<string, unknown>, [...(plan ? ["LATERDOG_CHATGPT_TOKEN"] : []), ...privateEnv]) };
        }
        if (remote || turn.toolScope !== undefined) {
          const catalog = (effectiveConfig as { mcp_servers?: unknown } | null)?.mcp_servers;
          if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) throw new Error("Codex could not confirm its selected MCP configuration. No prompt was sent.");
          for (const [name, entry] of Object.entries(catalog)) {
            if (entry && typeof entry === "object" && (entry as { enabled?: unknown }).enabled === false) continue;
            const expected = selectedMcp.get(name);
            const actual = entry as { command?: unknown; args?: unknown; env_vars?: unknown; env?: unknown; default_tools_approval_mode?: unknown; tools?: unknown } | null;
            const envVars = remote && actual?.env_vars == null ? [] : actual?.env_vars;
            if (!expected || !("command" in expected) || actual?.command !== expected.command
              || JSON.stringify(actual?.args ?? []) !== JSON.stringify(expected.args ?? [])
              || !Array.isArray(envVars) || JSON.stringify([...envVars].sort()) !== JSON.stringify(Object.keys(expected.env).sort())
              || actual.default_tools_approval_mode !== (selectedApprovals.get(name) ? "auto" : "prompt")
              || (actual.env != null && (typeof actual.env !== "object" || Array.isArray(actual.env) || Object.keys(actual.env).length > 0))
              || (actual.tools != null && (typeof actual.tools !== "object" || Array.isArray(actual.tools) || Object.keys(actual.tools).length > 0))) {
              throw new Error("Codex has an MCP server outside the selected configuration. Disable native MCP entries for this account before using tool selection. No prompt was sent.");
            }
          }
        }
        if (turn.guestConfined && !codexShellDisabled(effectiveConfig)) {
          throw new Error(`This Codex could not turn its shell off, so it can't run this turn. Update Codex, or switch this bot to Claude.${turn.confinedWhy ? ` ${turn.confinedWhy}` : ""}`);
        }
        const stableInstructions = typeof turn.systemStable === "string" && typeof turn.systemVolatile === "string"
          ? turn.systemStable
          : null;
        developerInstructions = codexDeveloperInstructions(
          effectiveConfig,
          stableInstructions ?? turn.system ?? "",
        );
        if (approvalMode === "custom") {
          approvalParams = customApprovalParams(effectiveConfig);
        } else {
          approvalParams = withContainerAccess(namedApprovalParams(approvalMode, turn.ownerAnswers === true), approvalMode, turn);
        }
        autoAcceptPermissions = approvalMode === "full";
        const selection = config.managed
          ? { model: turn.model, modelProvider: "laterdog_company" }
          : plan
            ? { model: turn.model, modelProvider: "openai_chatgpt_plan" }
            : decodeCodexSelection(turn.model);
        const freshStart = Boolean(remote?.fresh);
        const cursor = typeof turn.resumeCursor === "string" && !freshStart ? turn.resumeCursor : null;
        let startedModel: string | null = null;
        let resumedNativeThread = false;
        let rebuiltFromReplay = false;
        let promptText = turn.text;
        if (freshStart) {
          emit({ ...base(threadId, turnId), type: "runtime.notice", message: "The earlier engine session for this chat was not found, so it continues in a fresh session with the conversation so far." });
          if (turn.recoveryText?.trim()) {
            const rebuild = recoveryPromptFor({ recoveryText: turn.recoveryText, currentText: turn.text,
              failure: classifyResumeFailure({ attempted: true, rejected: true, promptSubmitted: false, producedOutput: false }) });
            rebuiltFromReplay = rebuild.replayed;
            promptText = rebuild.text;
          }
        }
        startPhases.mark(threadId, "configuration read");
        if (cursor) {
          const resumeThread = () => request("thread/resume", {
            ...selectionConfig,
            threadId: cursor,
            ...(required && remote ? { cwd: remote.plan.launch.cwd } : {}),
            developerInstructions,
            model: selection.model,
            ...(selection.modelProvider ? { modelProvider: selection.modelProvider } : {}),
            ...approvalParams.thread,
          });
          try {
            let resumed;
            try {
              resumed = await resumeThread();
            } catch (error) {
              if (!approvalParams.fallback || !permissionProfileUnsupported(error)) throw error;
              approvalParams = approvalParams.fallback;
              resumed = await resumeThread();
            }
            approvalParams = withResolvedSandbox(approvalParams, resumed);
            if (remote && resumed?.thread?.id !== cursor) throw new Error("The resumed native Codex thread did not match its selected checkpoint.");
            codexThreadId = resumed?.thread?.id ?? cursor;
            resumedNativeThread = true;
          } catch (error) {
            const failure = classifyResumeFailure({
              attempted: true,
              rejected: error instanceof CodexRpcError,
              promptSubmitted,
              producedOutput: state.sawStreamDelta,
            });
            if (recoveredMissingSession || stopRequested || state.settled ||
                !turn.recoveryText?.trim() || !missingNativeCodexThread(error, cursor) || !mayReplay(failure)) throw error;
            if (remote) {
              if (freshOnComputer) throw error;
              throw new CodexComputerSessionLost();
            }
            recoveredMissingSession = true;
            const rebuild = recoveryPromptFor({ recoveryText: turn.recoveryText, currentText: turn.text, failure });
            rebuiltFromReplay = rebuild.replayed;
            promptText = rebuild.text;
          }
        }
        if (!cursor && !codexThreadId && turn.fork) {
          try {
            const forked = await request("thread/fork", {
              ...selectionConfig,
              threadId: turn.fork.session,
              lastTurnId: turn.fork.at,
              developerInstructions,
              model: selection.model,
              ...(selection.modelProvider ? { modelProvider: selection.modelProvider } : {}),
              ...approvalParams.thread,
            });
            if (!codexForkEndsAt(forked, turn.fork.at)) throw new Error("Codex did not fork the conversation at the kept point");
            approvalParams = withResolvedSandbox(approvalParams, forked);
            codexThreadId = forked.thread.id;
            startedModel = typeof forked.model === "string" ? forked.model : null;
            resumedNativeThread = true;
          } catch (error) {
            if (stopRequested || state.settled) throw error;
            codexThreadId = null;
            if (turn.recoveryText?.trim()) {
              promptText = turn.recoveryText;
              rebuiltFromReplay = true;
            }
          }
        }
        if (!codexThreadId) {
          const startThread = () => request("thread/start", {
              ...selectionConfig,
              developerInstructions,
              cwd: turn.cwd ?? homedir(),
              model: selection.model,
              ...(selection.modelProvider ? { modelProvider: selection.modelProvider } : {}),
              ...approvalParams.thread,
              ...(turn.guestConfined ? { environments: [] } : {}),
              ephemeral: false,
            });
          let started;
          try {
            started = await startThread();
          } catch (error) {
            if (!approvalParams.fallback || !permissionProfileUnsupported(error)) throw error;
            approvalParams = approvalParams.fallback;
            started = await startThread();
          }
          approvalParams = withResolvedSandbox(approvalParams, started);
          codexThreadId = started?.thread?.id ?? null;
          startedModel = started?.model ?? null;
        }
        if (!codexThreadId) throw new Error("Codex did not return a native thread id");
        if (remote && placedChild) {
          if (!nativePath) throw new Error("Codex did not report a native rollout path.");
          const selected = remote.selectedRollout(codexThreadId, nativePath);
          if (selected.needsSelection && !await placedChild.selectTranscript("sessions", selected.name)) throw new Error("The computer did not acknowledge the native Codex checkpoint path.");
        }
        startPhases.mark(threadId, "thread opened");
        await beginTurn(resumedNativeThread, promptText, rebuiltFromReplay, startedModel);
      } catch (e) {
        if (e instanceof CodexComputerSessionLost && !state.settled && !abandoned && !stopRequested) {
          freshOnComputer = true;
          abandoned = true;
          if (!await terminate()) {
            void settle(false, "shutdown_timeout");
            return;
          }
          void launchAttempt(attempt, homeOnly).catch(failOpening);
          return;
        }
        const failure = e instanceof Error ? e : { text: String(e) };
        const raw = e instanceof Error ? e.message : String(e);
        const refused = chatgptTurn && loginMark() !== null && codexSignInRefused({ message: raw });
        const message = refused ? codexSignInExpired(raw) : codexUserError(raw, plan);
        const needsAuth = refused || /(?:\b401\b|unauthorized|missing bearer|authentication required)/i.test(message);
        const verdict = classifyError(failure);
        if (!state.settled && !abandoned && !unconfirmedTurnStart && !codexTurnId && !earlyNotifications.length && !recoveredMissingSession && !stopRequested && !needsAuth && verdict.transient && attempt < RETRY_MAX_ATTEMPTS - 1 && state.sawStreamDelta === false) {
          const delayMs = computeBackoff(attempt);
          attempt++;
          emit({
            ...base(threadId, turnId),
            type: "turn.retrying",
            attempt,
            delayMs,
            reason: verdict.reason,
          });
          abandoned = true;
          if (!await terminate()) {
            void settle(false, "shutdown_timeout");
            return;
          }
          await interruptibleDelay(Math.max(1, Math.round(delayMs * retryScale)), stopSignal.signal).promise;
          if (!stopRequested) {
            void launchAttempt(attempt, homeOnly).catch(failOpening);
          } else {
            await settle(false, "interrupted");
          }
          return;
        }
        if (!state.settled && !abandoned) {
          if (refused) loginRefused();
          if (stopRequested) {
            await settle(false, "interrupted");
            return;
          }
          emit({
            ...base(threadId, turnId),
            type: "runtime.error",
            message,
            ...(needsAuth ? { setup: true } : {}),
          });
          await settle(false, needsAuth ? "auth_required" : verdict.reason === "provider_safety" ? "provider_safety" : "rpc_error");
        }
      }
    };

    void launchAttempt(0).catch(failOpening);
    return { turnId };
  };

  const snapshot = async (): Promise<ProviderSnapshot> => {
    if (planUnavailable) return { state: "unavailable", authenticated: false, chatgptPlan: true, reason: planUnavailable, authenticationUnavailableReason: planUnavailable };
    const env = childEnv();
    const read = await readCliVersion(config.cli, env);
    if (!("version" in read)) return { ...unreadCli(config.cli, read), ...(plan ? { chatgptPlan: true } : {}) };
    const version = read.version;
    if (planAuth) return { state: "available", version, chatgptPlan: true, billing: "subscription", ...await planAuth.snapshot(), update: await codexReleaseUpdate(version, config.cli),
      ...(planWarning ? { warning: { title: "Check ChatGPT connection", message: planWarning } } : {}) };
    if (config.managed) return { state: "available", version, authenticated: Boolean(input.environment.LATERDOG_COMPANY_API_KEY && input.environment.CODEX_HOME), billing: "metered" };
    const authenticated = await new Promise<boolean>((resolve) => {
      execCli(config.cli, ["login", "status"], { timeout: 8000, env }, (err, stdout, stderr) =>
        resolve(!err && /^logged in\b/im.test(`${stdout}\n${stderr ?? ""}`)),
      );
    });
    if (authenticated && loginRejected()) {
      return { state: "available", version, authenticated: false, reason: cloudHomeConfigured() ? CODEX_CLOUD_SIGN_IN_AGAIN : CODEX_SIGN_IN_EXPIRED,
        update: await codexReleaseUpdate(version, config.cli), billing: "subscription" };
    }
    const email = authenticated ? await codexAccountEmail(config.cli, env) : null;
    return {
      state: "available",
      version,
      authenticated,
      ...(email ? { account: { email } } : {}),
      update: await codexReleaseUpdate(version, config.cli),
      billing: "subscription",
    };
  };

  const compactIdle = async (threadId: string, signal: AbortSignal): Promise<IdleCompaction> => {
    if (active.has(threadId)) return { kind: "skipped", why: "the engine is busy" };
    const engine = parked.get(threadId);
    if (!engine || disposed || planSigningOut) return { kind: "skipped", why: "the chat has no warm engine" };
    const unfit = engine.unfit();
    if (unfit) return { kind: "skipped", why: unfit };
    return engine.compact(signal);
  };

  return {
    instanceId,
    driverKind: DRIVER_KIND,
    displayName: input.displayName,
    enabled: input.enabled,
    get models() {
      return models;
    },
    refreshModels,
    ...(plan ? { authenticationMethod: "browser-pkce" as const } : {}),
    ...(redeemsItsUsageLogin ? { redeemUsageReset: (attemptId: string) => redeemCodexReset({ cli: config.cli, env: childEnv(), attemptId }) } : {}),
    startAuthentication: async () => {
      if (planUnavailable) throw new Error(planUnavailable);
      if (planSigningOut || disposed) throw new Error("This account is being disconnected. Wait before signing in again.");
      return (planAuth ?? authentication).start();
    },
    getAuthentication: async (flowId) => {
      const result = await (planAuth ?? authentication).get(flowId);
      if (planAuth && result.phase === "succeeded") planWarning = undefined;
      if (planAuth && result.phase === "succeeded" && !models.options.length) await refreshModels();
      return result;
    },
    cancelAuthentication: () => (planAuth ?? authentication).cancel(),
    signOut: async () => {
      if (!planAuth) {
        const mark = loginMark();
        await closeParked("its account signed out");
        await authentication.signOut();
        loginAccepted(mark);
        return;
      }
      planSigningOut = true;
      planGeneration++;
      try {
        const stopped = await Promise.all([...active.values()].map(({ stop }) => stop()));
        if (stopped.some(value => !value)) throw new Error("A ChatGPT task could not stop safely. Stop the task before signing out.");
        await closeParked("its account signed out");
        models = { default: "", options: [] };
        await planAuth.signOut();
        planWarning = undefined;
      } catch (error) {
        if ((error as { code?: string }).code !== "chatgpt_revocation_unconfirmed") throw error;
        planWarning = (error as Error).message;
      } finally { planSigningOut = false; }
    },
    snapshot,
    adapter: {
      provider: DRIVER_KIND,
      capabilities: {
        sessionModelSwitch: "unsupported",
        guestTurns: "confined",
        queueing: true,
        steerImages: true,
        computerMcp: true,
        localComputerMcp: true,
        composioMcp: true,
        agentsMcp: true,
      customMcp: true,
        browserMcp: true,
        images: true,
        nativeImageInput: true,
        effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"],
        strictResume: true,
        hooks: true,
        toolFence: true,
      },
      sendTurn,
      interruptTurn: async (threadId) => {
        await active.get(threadId)?.stop();
      },
      stopNativeActor: async (threadId, actor) => {
        const turn = active.get(threadId);
        if (!turn) throw new Error("This native run is no longer connected.");
        await turn.stopNativeActor(actor);
      },
      steer: async (threadId, text, images, onRead) => {
        const turn = active.get(threadId);
        if (turn?.steer) return await turn.steer(text, images, onRead);
        void parked.get(threadId)?.stopCompacting?.("a new message arrived").catch(() => {});
        return "refused";
      },
      respondToRequest: async (threadId, requestId, decision) => {
        const turn = active.get(threadId);
        const finish = turn?.asks.get(requestId);
        if (!finish) return "unavailable";
        finish(decision.behavior, decision.message, "user");
        return decision.behavior === "allow" ? "allowed-once" : decision.behavior === "answer" ? "answered" : "rejected";
      },
      hasSession: (threadId) => active.has(threadId),
      compactionSigns: async () => ({ managed: Boolean(config.managed), switchedOff: false }),
      get compactIdle() {
        return codexIdleCompactionEnabled(loadConfig()) ? compactIdle : undefined;
      },
      forksAtPoint: async () => true,
      stopAll: async () => {
        await Promise.all([...active.values()].map(({ stop }) => stop()));
        await closeParked("later.dog is stopping its engines");
      },
      onEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    dispose: async () => {
      disposed = true;
      planGeneration++;
      await authentication.dispose();
      await planAuth?.dispose();
      await Promise.all([...active.values()].map(({ stop }) => stop()));
      await closeParked("this provider was removed");
      listeners.clear();
    },
  };
},
};
