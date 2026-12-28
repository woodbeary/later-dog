import { versionAtLeast, type VersionTriple } from "../drivers/acp/core.ts";
import { claudeCustomEndpoint } from "./defer-by-model.ts";
import { claudeTier } from "./helper-model.ts";

export const CLAUDE_ACCOUNT_SWITCH_FLOOR: VersionTriple = [2, 1, 341];
export const CLAUDE_STANDARD_WINDOW_SWITCH = "CLAUDE_CODE_DISABLE_1M_CONTEXT";
export const CLAUDE_SERVES_CURRENT_FAMILIES: VersionTriple = [2, 1, 316];
export const CLAUDE_NAMES_CURRENT_FAMILIES: VersionTriple = [2, 1, 354];
export const CLAUDE_FAMILY_MODEL_ENV = {
  fable: "ANTHROPIC_DEFAULT_FABLE_MODEL",
  opus: "ANTHROPIC_DEFAULT_OPUS_MODEL",
  sonnet: "ANTHROPIC_DEFAULT_SONNET_MODEL",
} as const;

type Env = NodeJS.ProcessEnv | Record<string, string | undefined>;

export function claudeResumeArgs(sessionId: string, version: VersionTriple | null): string[] {
  const continues = version && versionAtLeast(version, CLAUDE_ACCOUNT_SWITCH_FLOOR) ? ["--allow-account-switch"] : [];
  return ["--resume", sessionId, ...continues];
}

export function claudeWindowEnvironment(target: { model: string | null | undefined; injected: boolean; env: Env }): Record<string, string> {
  const model = (target.model || target.env.ANTHROPIC_MODEL)?.trim();
  if (!model || claudeTier(model) || /claude|\[1m\]$/i.test(model)) return {};
  if (!target.injected && !claudeCustomEndpoint(target.env)) return {};
  return target.env[CLAUDE_STANDARD_WINDOW_SWITCH] === undefined ? { [CLAUDE_STANDARD_WINDOW_SWITCH]: "1" } : {};
}

export function claudeFamilyEnvironment(target: { version: VersionTriple | null; newestFirst: readonly string[]; custom: boolean; env: Env }): Record<string, string> {
  if (!target.version || target.custom || claudeCustomEndpoint(target.env)) return {};
  if (!versionAtLeast(target.version, CLAUDE_SERVES_CURRENT_FAMILIES) || versionAtLeast(target.version, CLAUDE_NAMES_CURRENT_FAMILIES)) return {};
  return Object.fromEntries(Object.entries(CLAUDE_FAMILY_MODEL_ENV).flatMap(([family, name]) => {
    const newest = target.newestFirst.find((model) => claudeTier(model) === family);
    return newest && target.env[name] === undefined ? [[name, newest]] : [];
  }));
}
