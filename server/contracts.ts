
import type { ApprovalMode } from "../shared/approval-mode.ts";
import type { ToolScope } from "../shared/tool-scope.ts";
import type { EffortLevel } from "../shared/wire.ts";
import type { UsageResetOutcome } from "../shared/usage-reset.ts";
import type {
  DriverKind, EngineForkPoint, InstanceId, ModelVariantOption, RuntimeEventListener, ThreadId, TurnId,
} from "../shared/runtime-events.ts";
import type { ProviderIcon } from "../shared/provider-icon.ts";
import type { VolatileSection } from "./laterdog/volatile-sections.ts";
import type { HelperModelChoice } from "./laterdog/helper-model.ts";
import type { CompactionSigns } from "./laterdog/native-compaction.ts";
import type { IdleCompaction } from "./laterdog/idle-compaction.ts";
import type { EngineContextReply } from "./laterdog/engine-context-ask.ts";

export type { CloudBackend, EffortLevel, ModelSelection } from "../shared/wire.ts";
export type {
  CompactionEvent, DriverKind, InstanceId, ModelVariantOption, ModelVariantState, RuntimeEvent,
  RuntimeEventBase, RuntimeEventListener, ThreadId, TurnId,
} from "../shared/runtime-events.ts";


export type ProviderErrorCode =
  | "missing_cli"
  | "invalid_credentials"
  | "inactive_subscription"
  | "insufficient_funds"
  | "quota_or_region_restriction"
  | "upstream_outage"
  | "model_catalog_outage";

export class TurnNotStartedError extends Error {
  readonly turnId: TurnId;

  constructor(turnId: TurnId, message: string) {
    super(message);
    this.name = "TurnNotStartedError";
    this.turnId = turnId;
  }
}


export function isModelVariant(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 &&
    value.trim() === value && !/\p{Cc}/u.test(value);
}


export interface TurnImageInput {
  path: string;
  mime: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  bytes: number;
}

export interface InstanceConfig {
  driver: DriverKind;
  displayName?: string;
  accentColor?: string;
  icon?: ProviderIcon;
  environment?: Record<string, string>;
  enabled?: boolean;
  access?: EngineAccess;
  config?: unknown;
}

export type InstanceConfigMap = Record<InstanceId, InstanceConfig>;

export type RequestOutcome = "allowed-once" | "rejected" | "answered" | "unavailable";

export interface SendTurnInput {
  threadId: ThreadId;
  sourceMessageId?: string;
  botId?: string;
  text: string;
  approvalMode?: ApprovalMode;
  reviewerGrant?: { environment: string[]; allow: string[]; soft_deny?: string[] };
  ownerAnswers?: boolean;
  toolScope?: ToolScope;
  guestConfined?: boolean;
  confinedWhy?: string;
  images?: TurnImageInput[];
  model?: string;
  effort?: EffortLevel;
  helperModel?: HelperModelChoice;
  variant?: string;
  fast?: boolean;
  quietWork?: boolean;
  unlimitedSteps?: boolean;
  resumeCursor?: unknown;
  sessionReset?: boolean;
  startupRecovery?: boolean;
  recoveryText?: string;
  recoveryIsReplay?: boolean;
  fork?: EngineForkPoint;
  transcript?: Array<{ role: "user" | "assistant"; text: string }>;
  system?: string;
  systemStable?: string;
  systemVolatile?: string;
  systemVolatileSections?: readonly VolatileSection[];
  mentionTurn?: boolean;
  integrations?: {
    composio?: { command: string; args: string[]; env: Record<string, string> };
    localComputer?: {
      command: string;
      args: string[];
      env: Record<string, string>;
      platform?: "darwin" | "linux" | "win32";
      generation?: string;
      scope?: "local-computer";
    };
    hooks?: { url: string; token: string; guardShell?: boolean };
    agents?: { command: string; args: string[]; env: Record<string, string> };
    browser?: { command: string; args: string[]; env: Record<string, string> };
    custom?: Record<string, McpServerSpec>;
  };
  cwd?: string;
  mcpFromUserConfig?: boolean;
  mcpCallTimeoutMs?: number;
  compactWindow?: number;
  toolFence?: Promise<void>;
}

export interface StdioMcpSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface RemoteMcpSpec {
  type: "http" | "sse";
  url: string;
  headers: Record<string, string>;
}

export type McpServerSpec = StdioMcpSpec | RemoteMcpSpec;

export interface TurnStartResult {
  turnId: TurnId;
}

export interface ProviderAdapter {
  readonly provider: DriverKind;
  readonly capabilities: {
    sessionModelSwitch: "in-session" | "unsupported";
    agentsMcp?: boolean;
    computerMcp?: boolean;
    composioMcp?: boolean;
    browserMcp?: boolean;
    images?: boolean;
    nativeImageInput?: boolean;
    effortLevels?: readonly EffortLevel[];
    modelVariants?: boolean;
    fastMode?: boolean;
    queueing?: boolean;
    steerImages?: boolean;
    localComputerMcp?: boolean;
    customMcp?: boolean;
    strictResume?: boolean;
    replaysTranscript?: boolean;
    hooks?: boolean;
    toolFence?: boolean;
    backgroundWork?: boolean;
    guestTurns?: "confined";
  };
  sendTurn(input: SendTurnInput): Promise<TurnStartResult>;
  commandEnvironment?(cwd: string): Promise<{ env: NodeJS.ProcessEnv } | { refusal: string }>;
  warm?(threadId: ThreadId): Promise<EngineWarmOutcome>;
  interruptTurn(threadId: ThreadId, turnId?: TurnId): Promise<void>;
  stopNativeActor?(threadId: ThreadId, actor: { id: string; nativeThreadId?: string; nativeTurnId?: string; generation?: string }): Promise<void>;
  respondToRequest(
    threadId: ThreadId,
    requestId: string,
    decision: {
      behavior: "allow" | "deny" | "answer";
      message?: string;
      always?: boolean;
    },
  ): Promise<RequestOutcome>;
  steer?(threadId: ThreadId, text: string, images?: TurnImageInput[], onRead?: () => void): Promise<SteerOutcome>;
  hasSession(threadId: ThreadId): boolean;
  waitsOnHelpers?(threadId: ThreadId): boolean;
  nativeCompactAt?(): Promise<number | undefined>;
  forksAtPoint?(): Promise<boolean>;
  compactionSigns?(threadId?: string, folder?: string | null): Promise<CompactionSigns>;
  contextUsage?(threadId: ThreadId): Promise<EngineContextReply>;
  compactIdle?(threadId: ThreadId, signal: AbortSignal): Promise<IdleCompaction>;
  rareToolsOnDemand?(threadId: ThreadId): boolean | undefined;
  stopAll(): Promise<void>;
  onEvent(listener: RuntimeEventListener): () => void;
}

export type SteerOutcome = "steered" | "refused" | "indeterminate";

export type EngineWarmOutcome = "warm" | "started" | "busy" | "unknown" | "failed";

export interface ProviderSnapshot {
  chatgptPlan?: boolean;
  authenticationUnavailableReason?: string;
  state: "available" | "unavailable";
  reason?: string;
  starting?: boolean;
  missing?: true;
  checkFailed?: true;
  authenticated?: boolean;
  account?: { email?: string; organization?: string; method?: "login" | "api-key" };
  version?: string | null;
  update?: {
    title: string;
    message: string;
    command: string;
  };
  billing?: "metered" | "subscription";
  warning?: {
    title: string;
    message: string;
  };
}

export interface EngineInstall {
  command?: Partial<Record<"darwin" | "win32" | "linux", string>>;
  docsUrl?: string;
  signInCommand?: string;
  needsNode?: boolean;
  managed?: {
    label: string;
    downloadBytes: number;
  };
  settings?: "connections";
  server?: { package: string; native?: boolean };
}

export interface ProviderAuthenticationStart {
  phase: "waiting" | "succeeded";
  flowId: string | null;
  authorizationUrl: string | null;
  expiresAt: string | null;
  userCode?: string;
  callbackUrl?: string;
}

export interface ProviderAuthenticationStatus extends Omit<ProviderAuthenticationStart, "phase"> {
  phase: "waiting" | "succeeded" | "failed" | "expired" | "cancelled";
  message?: string;
}

export interface ModelCatalog {
  default: string;
  options: Array<{
    id: string;
    label: string;
    custom?: boolean;
    loaded?: boolean;
    provider?: string;
    contextWindow?: number;
    variants?: ModelVariantOption[];
    effortLevels?: readonly EffortLevel[];
    defaultEffort?: EffortLevel;
  }>;
}

export function titleCaseModelId(id: string, wordBreaks: RegExp): string {
  return id
    .split(wordBreaks)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function qualifiedModelLabel(
  id: string,
  qualifier: string | null | undefined,
  options: {
    redundantWhen?: (id: string, qualifier: string) => boolean;
    decorate?: (qualifier: string) => string;
  } = {},
): string {
  const { redundantWhen = () => false, decorate = (facet) => ` — ${facet}` } = options;
  if (!qualifier || redundantWhen(id, qualifier)) return id;
  return `${id}${decorate(qualifier)}`;
}

export interface DriverCreateInput<Config> {
  instanceId: InstanceId;
  displayName: string | undefined;
  environment: Record<string, string>;
  enabled: boolean;
  config: Config;
}

export interface TextGenerationUsage {
  model: string;
  input?: number;
  output?: number;
  cachedInput?: number;
  costUsd?: number;
}

export interface TextGenerationOptions {
  botId?: string;
  model?: string;
  signal?: AbortSignal;
  onUsage?: (usage: TextGenerationUsage) => void;
}

export interface ProviderInstance {
  readonly instanceId: InstanceId;
  readonly driverKind: DriverKind;
  readonly displayName: string | undefined;
  readonly enabled: boolean;
  readonly models: ModelCatalog;
  readonly refreshModels?: () => Promise<void>;
  readonly installRuntime?: () => Promise<void>;
  readonly startAuthentication?: () => Promise<ProviderAuthenticationStart>;
  readonly authenticationMethod?: "browser-pkce";
  readonly getAuthentication?: (flowId: string) => Promise<ProviderAuthenticationStatus>;
  readonly completeAuthentication?: (flowId: string, callbackUrl: string) => Promise<void>;
  readonly cancelAuthentication?: () => Promise<void>;
  readonly signOut?: () => Promise<void>;
  readonly redeemUsageReset?: (attemptId: string) => Promise<UsageResetOutcome>;
  readonly adapter: ProviderAdapter;
  snapshot(): Promise<ProviderSnapshot>;
  generateText?(prompt: string, options?: TextGenerationOptions): Promise<string>;
  reviewPermission?(prompt: string, signal?: AbortSignal): Promise<string>;
  dispose(): Promise<void>;
}

export type EngineAccess = "subscription" | "custom" | "api";

export interface ProviderDriver<Config = unknown> {
  readonly driverKind: DriverKind;
  readonly metadata: {
    displayName: string;
    supportsMultipleInstances?: boolean;
    access?: EngineAccess;
  };
  readonly install?: EngineInstall;
  decodeConfig(raw: unknown): Config;
  defaultConfig(): Config;
  readonly models: ModelCatalog;
  create(input: DriverCreateInput<Config>): Promise<ProviderInstance>;
}

export type AnyProviderDriver = ProviderDriver<any>;

let eventCounter = 0;
export const newEventId = () => `ev-${Date.now().toString(36)}-${(eventCounter++).toString(36)}`;
export const newId = () => crypto.randomUUID();
