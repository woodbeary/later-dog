import { createReadStream, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

const warmed = new Map<string, Promise<void>>();
const found = new Map<string, string | null>();

function executable(path: string): boolean {
  try {
    const stat = statSync(path);
    return stat.isFile() && (process.platform === "win32" || (stat.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}

export function executablePath(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (command.includes("/") || isAbsolute(command)) return executable(command) ? command : null;
  const key = `${env.PATH ?? ""}\0${command}`;
  if (found.has(key)) return found.get(key)!;
  const path = (env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, command)).find(executable) ?? null;
  found.set(key, path);
  return path;
}

export function warmExecutable(command: string, env: NodeJS.ProcessEnv = process.env, read: (path: string) => Promise<void> = readThrough): Promise<void> {
  const path = executablePath(command, env);
  if (!path || path === process.execPath) return Promise.resolve();
  let warm = warmed.get(path);
  if (!warm) {
    warm = read(path).catch(() => {});
    warmed.set(path, warm);
  }
  return warm;
}

function readThrough(path: string): Promise<void> {
  return new Promise((resolve) => {
    const stream = createReadStream(path, { highWaterMark: 4 * 1024 * 1024 });
    stream.on("data", () => {});
    stream.once("error", () => resolve());
    stream.once("end", () => resolve());
  });
}
