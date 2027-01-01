import type { ApprovalMode } from "../../shared/approval-mode.ts";
import type {
  DriverCreateInput,
  ModelCatalog,
  ProviderDriver,
  ProviderInstance,
  ProviderSnapshot,
} from "../contracts.ts";
import { createAcpDriver, type AcpConfig, type AcpSupport } from "./acp/core.ts";
import { googleUsageLimit } from "./acp/google-limits.ts";
import {
  AntigravityAuthController,
  antigravityAcpArgs,
  antigravityProfileAuthenticated,
  catalogFromAntigravityConfigOptions,
  prepareAntigravityProfile,
  probeAntigravityModels,
  validateAntigravityRuntime,
} from "./antigravity-acp.ts";
import {
  AntigravitySetupError,
  antigravityManagedInstallAvailable,
  installAntigravityRuntime,
  resolveAntigravityRuntime,
} from "./antigravity-runtime.ts";
import { resolveAntigravityReleaseAsset } from "./antigravity-release.ts";
import { VERIFICATION_TEMP_KEY, scheduleAntigravityTempSweep } from "./antigravity-temp.ts";
import { augmentedPath } from "../env-path.ts";

export const STATIC_ANTIGRAVITY_MODELS: ModelCatalog = {
  default: "gemini-4-neon",
  options: [
    { id: "gemini-4-neon", label: "Gemini Neon" },
    { id: "gemini-4-carbon", label: "Gemini Carbon" },
    { id: "gemini-helium", label: "Gemini Helium" },
    { id: "gemini-4-hydrogen", label: "Gemini Hydrogen" },
    { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
    { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
    { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
    { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  ],
};

export type AntigravityPermissionMode = "auto" | "accept-edits" | "default";

export function antigravityPermissionMode(fullAuto: boolean, approvalMode?: ApprovalMode): AntigravityPermissionMode {
  if (fullAuto) return "auto";
  return approvalMode === "edits" ? "accept-edits" : "default";
}

function advertisedModeValues(configOptions: unknown): string[] {
  if (!Array.isArray(configOptions)) return [];
  const modeOption = configOptions.find((option: any) => option?.id === "mode" && option?.type === "select");
  if (!Array.isArray(modeOption?.options)) return [];
  const values: string[] = [];
  for (const entry of modeOption.options) {
    if (typeof entry?.value === "string") values.push(entry.value);
  }
  return values;
}

export function resolveAntigravityModeValue(wanted: AntigravityPermissionMode, configOptions: unknown): string {
  const advertised = advertisedModeValues(configOptions);
  if (!advertised.length) return wanted;
  if (advertised.includes(wanted)) return wanted;
  if (wanted === "auto") {
    if (advertised.includes("yolo")) return "yolo";
    if (advertised.includes("accept-edits")) return "accept-edits";
  }
  if (wanted === "accept-edits" && advertised.includes("auto_edit")) return "auto_edit";
  return wanted;
}

export function resolveAntigravityLegacyModel(
  wanted: string,
  offered: readonly string[],
): { model: string; variant: string } | null {
  const match = /^(.+)-(low|medium|high|xhigh)$/iu.exec(wanted.trim());
  if (!match) return null;
  const base = match[1]!;
  if (!offered.includes(base)) return null;
  return { model: base, variant: match[2]!.toLowerCase() };
}

const managedAsset = resolveAntigravityReleaseAsset();

const support: AcpSupport = {
  driverKind: "antigravityAgent",
  displayName: "Antigravity",
  models: STATIC_ANTIGRAVITY_MODELS,
  modelVariants: true,
  defaultCli: "agy",
  nativeSource: "antigravity.acp",
  loginNote: "Antigravity needs a Google account — choose Sign in with Google in engine setup",
  install: {
    docsUrl: "https://github.com/agentclientprotocol/registry/tree/main/antigravity-acp",
    ...(managedAsset
      ? { managed: { label: "Install official Antigravity", downloadBytes: managedAsset.archiveBytes } }
      : {}),
  },
  images: true,
  spawnArgs: () => [],
  selectModel: { configId: "model" },
  resolveLegacyModel: (wanted, offered) => resolveAntigravityLegacyModel(wanted, offered),
  fallbackModel: (sessionConfig, catalogDefault) => {
    const configOptions = (sessionConfig as { configOptions?: unknown } | null)?.configOptions;
    const catalog = catalogFromAntigravityConfigOptions(configOptions, catalogDefault);
    return catalog?.default ?? null;
  },
  catalogFromSession: (configOptions) => catalogFromAntigravityConfigOptions(configOptions, STATIC_ANTIGRAVITY_MODELS.default),
  sessionScopedApproval: true,
  resumeMethod: "resume",
  clientFileSystem: true,
  redactStderr: true,
  sanitizeToolPayload: true,
  resolveModelsOnCreate: false,
  usageLimit: (error) => googleUsageLimit(error, "antigravity"),

  resolveCommand: async (env, config, instanceId) => {
    const runtime = await resolveAntigravityRuntime(config.cli, env);
    const profile = await prepareAntigravityProfile({ instanceId, runtime, baseEnv: env });
    if (profile.tempDirectory) scheduleAntigravityTempSweep(instanceId);
    return {
      command: runtime.executablePath,
      args: antigravityAcpArgs(profile),
      env: profile.environment,
    };
  },

  resolveModels: async (env, config, instanceId) => {
    const runtime = await resolveAntigravityRuntime(config.cli, env);
    const profile = await prepareAntigravityProfile({ instanceId, runtime, baseEnv: env });
    if (!(await antigravityProfileAuthenticated(profile))) throw new Error(support.loginNote);
    try {
      return await probeAntigravityModels({
        runtime,
        profile,
        fallbackDefault: STATIC_ANTIGRAVITY_MODELS.default,
      });
    } catch (error) {
      console.warn(`antigravity: model discovery failed for ${instanceId}: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  },

  pickAuthMethod: () => null,
  authFailure: "continue",
  requireAuthenticationBeforeSpawn: true,
  isAuthenticated: async (env, config, instanceId) => {
    try {
      const runtime = await resolveAntigravityRuntime(config.cli, env);
      const profile = await prepareAntigravityProfile({ instanceId, runtime, baseEnv: env });
      return antigravityProfileAuthenticated(profile);
    } catch {
      return false;
    }
  },
  snapshot: async (env, config, instanceId): Promise<ProviderSnapshot> => {
    try {
      const runtime = await resolveAntigravityRuntime(config.cli, env);
      const profile = await prepareAntigravityProfile({ instanceId, runtime, baseEnv: env });
      return {
        state: "available",
        version: runtime.version,
        authenticated: await antigravityProfileAuthenticated(profile),
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return error instanceof AntigravitySetupError ? { state: "unavailable", reason, missing: true } : { state: "unavailable", reason, checkFailed: true };
    }
  },

  configureSession: async ({ request, sessionId, config, turn, sessionConfigOptions }) => {
    const wanted = antigravityPermissionMode(config.fullAuto, turn.approvalMode);
    const nativeMode = resolveAntigravityModeValue(wanted, sessionConfigOptions);
    const result = await request("session/set_config_option", {
      sessionId,
      configId: "mode",
      value: nativeMode,
    });
    const mode = Array.isArray(result?.configOptions)
      ? result.configOptions.find((option: any) => option?.id === "mode")?.currentValue
      : undefined;
    if (mode !== nativeMode) throw new Error(`Antigravity did not apply ${nativeMode} permission mode.`);
  },
};

const AcpAntigravityDriver = createAcpDriver(support);

export const AntigravityDriver: ProviderDriver<AcpConfig> = {
  ...AcpAntigravityDriver,
  async create(input: DriverCreateInput<AcpConfig>): Promise<ProviderInstance> {
    const base = await AcpAntigravityDriver.create(input);
    scheduleAntigravityTempSweep(input.instanceId);
    scheduleAntigravityTempSweep(VERIFICATION_TEMP_KEY);
    const auth = new AntigravityAuthController();
    let installFailure: string | undefined;
    let initialRefreshDone = false;
    const runtimeAndProfile = async () => {
      const environment = { ...process.env, ...input.environment, PATH: augmentedPath() };
      const runtime = await resolveAntigravityRuntime(input.config.cli, environment);
      const profile = await prepareAntigravityProfile({
        instanceId: input.instanceId,
        runtime,
        baseEnv: environment,
      });
      return { runtime, profile };
    };
    const triggerRefresh = () => {
      if (initialRefreshDone || !base.refreshModels) return;
      initialRefreshDone = true;
      void base.refreshModels().catch(() => {});
    };
    return {
      ...base,
      get models() {
        return base.models;
      },
      snapshot: async () => {
        const snapshot = await base.snapshot();
        if (snapshot.state === "available") {
          installFailure = undefined;
          if (snapshot.authenticated) triggerRefresh();
        }
        return snapshot.state === "unavailable" && installFailure
          ? { ...snapshot, reason: installFailure }
          : snapshot;
      },
      ...(antigravityManagedInstallAvailable()
        ? {
            installRuntime: async () => {
              installFailure = undefined;
              try {
                await installAntigravityRuntime({ validate: validateAntigravityRuntime });
              } catch (error) {
                installFailure = error instanceof Error ? error.message : String(error);
                throw error;
              }
            },
          }
        : {}),
      startAuthentication: async () => {
        const { runtime, profile } = await runtimeAndProfile();
        const started = await auth.start(runtime, profile);
        if (started.phase === "succeeded") await base.refreshModels?.();
        return started;
      },
      completeAuthentication: async (flowId, callbackUrl) => {
        await auth.complete(flowId, callbackUrl);
        await base.refreshModels?.();
      },
      cancelAuthentication: async () => auth.cancel(),
      dispose: async () => {
        auth.cancel();
        await base.dispose();
      },
    };
  },
};
