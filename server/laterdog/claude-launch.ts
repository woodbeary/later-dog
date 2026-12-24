import { versionAtLeast, type VersionTriple } from "../drivers/acp/core.ts";
import { claudeCustomEndpoint } from "./defer-by-model.ts";
import { claudeTier } from "./helper-model.ts";

export const CLAUDE_ACCOUNT_SWITCH_FLOOR: VersionTriple = [2, 1, 341];
export const CLAUDE_STANDARD_WINDOW_SWITCH = "CLAUDE_CODE_DISABLE_1M_CONTEXT";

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
