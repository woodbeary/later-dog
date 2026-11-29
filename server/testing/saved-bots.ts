import { statSync } from "node:fs";
import { join } from "node:path";
import { BOTS_FLUSH_MS } from "../store.ts";

export async function botsSaved(dataDir: string, timeoutMs = 15_000): Promise<void> {
  const file = join(dataDir, "bots.json");
  const stamp = () => {
    try {
      const stat = statSync(file);
      return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    } catch {
      return "";
    }
  };
  const deadline = Date.now() + timeoutMs;
  let last = stamp();
  let since = Date.now();
  while (Date.now() - since < BOTS_FLUSH_MS + 300) {
    if (Date.now() > deadline) throw new Error("the dogs file kept changing");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const now = stamp();
    if (now !== last) {
      last = now;
      since = Date.now();
    }
  }
}
