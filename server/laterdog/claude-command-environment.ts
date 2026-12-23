import { readFile } from "node:fs/promises";
import { join } from "node:path";

export type CommandEnvironment = { env: NodeJS.ProcessEnv } | { refusal: string };

export const CLAUDE_INHERITS_REFUSAL = "This Claude inherits your own Claude settings, so a check can't be held to the same limits.";
export const CLAUDE_TOOLS_REFUSAL = "This dog's Claude is limited in what it may run or read, so it can't have a check.";
export const CLAUDE_FOLDER_REFUSAL = "This folder's Claude settings limit what the dog may do, so a check can't run here.";

async function folderLimitsTheDog(cwd: string): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(join(cwd, ".claude", "settings.json"), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  try {
    const settings = JSON.parse(text) as { permissions?: { deny?: unknown[] }; sandbox?: unknown; hooks?: { PreToolUse?: unknown } };
    return Boolean(settings.permissions?.deny?.length || settings.sandbox || settings.hooks?.PreToolUse);
  } catch {
    return true;
  }
}

export async function claudeCommandEnvironment(args: {
  env: NodeJS.ProcessEnv;
  inheritsUserConfig: boolean;
  tools?: readonly string[];
  disallowedTools?: readonly string[];
  cwd: string;
}): Promise<CommandEnvironment> {
  if (args.inheritsUserConfig) return { refusal: CLAUDE_INHERITS_REFUSAL };
  if ((args.tools && !args.tools.includes("Bash")) || args.disallowedTools?.some((tool) => /^(?:Bash|Read)\b/.test(tool))) {
    return { refusal: CLAUDE_TOOLS_REFUSAL };
  }
  if (await folderLimitsTheDog(args.cwd)) return { refusal: CLAUDE_FOLDER_REFUSAL };
  return { env: args.env };
}
