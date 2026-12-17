import { existsSync } from "node:fs";
import { join } from "node:path";

export const PUSHED_WINDOW_DIR = "window";

export type WindowFrom = "release" | "image";

export function windowDir(serverDir: string, offered: string | undefined, exists: (path: string) => boolean = existsSync): string | undefined {
  const pushed = join(serverDir, PUSHED_WINDOW_DIR);
  return exists(join(pushed, "index.html")) ? pushed : offered;
}

export function windowFrom(serverDir: string, staticDir: string | null | undefined): WindowFrom | null {
  if (!staticDir) return null;
  return staticDir === join(serverDir, PUSHED_WINDOW_DIR) ? "release" : "image";
}
