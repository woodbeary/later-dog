import { lstatSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { remoteEngineChoice } from "./engine-placement.ts";

export const SCREEN_MEMORY_SERVER = "screen-memory";

export interface ScreenMemoryTurn {
  dog: { id: string; mcpServers?: readonly string[] };
  dataDir: string;
  cloudHome: boolean;
  userData?: string;
  platform?: NodeJS.Platform;
  uid?: number;
}

export function screenMemoryServers({
  dog,
  dataDir,
  cloudHome,
  userData = process.env.LATERDOG_USER_DATA,
  platform = process.platform,
  uid = process.getuid?.(),
}: ScreenMemoryTurn): Record<string, { command: string; args: string[]; env: Record<string, string> }> {
  if (platform !== "darwin" || !userData || cloudHome || (dog.mcpServers && !dog.mcpServers.includes(SCREEN_MEMORY_SERVER))) return {};
  try {
    if (remoteEngineChoice(dataDir, dog.id).computer) return {};
    const file = join(userData, "screen-memory", "connection.json");
    const stat = lstatSync(file);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== uid) return {};
    const { executable, script } = JSON.parse(readFileSync(file, "utf8")) as { executable?: unknown; script?: unknown };
    if (typeof executable !== "string" || typeof script !== "string" || !isAbsolute(executable) || !isAbsolute(script) || basename(script) !== "screen-memory-tools.mjs") return {};
    return {
      [SCREEN_MEMORY_SERVER]: { command: "/bin/sh", args: ["-c", 'ELECTRON_RUN_AS_NODE=1 exec "$0" "$@"', executable, script, dirname(file)], env: {} },
    };
  } catch {
    return {};
  }
}
