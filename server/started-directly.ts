import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function startedDirectly(moduleUrl: string, entry: string | undefined = process.argv[1]): boolean {
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
