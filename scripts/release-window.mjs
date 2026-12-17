import { join } from "node:path";
import { PUSHED_WINDOW_DIR } from "../server/laterdog/pushed-window.ts";

export const WINDOW_DIR = PUSHED_WINDOW_DIR;
export const WINDOW_PAGE = `${WINDOW_DIR}/index.html`;

export function windowBuild(dir) {
  return [process.execPath, join(dir, "node_modules", "vite", "bin", "vite.js"), "build", "--outDir", join("dist-server", WINDOW_DIR), "--emptyOutDir"];
}

export function inWindow(path) {
  const name = path.replace(/^\.\//, "");
  return name === WINDOW_DIR || name.startsWith(`${WINDOW_DIR}/`);
}
