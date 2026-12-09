import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { resolveCliSpawn } from "../env-path.ts";
import { executablePath } from "./warm-executable.ts";

export type VersionRun =
  | { printed: { stdout: string; stderr: string } }
  | { error: unknown };

const printed = new Map<string, VersionRun>();
const reading = new Map<string, Promise<VersionRun>>();

export function engineFileIdentity(cli: string, env: NodeJS.ProcessEnv): string | null {
  const resolved = resolveCliSpawn(cli, [], env);
  if (resolved.args.length) return null;
  const path = executablePath(resolved.command, env);
  if (!path) return null;
  try {
    const file = statSync(path);
    return `${path}\0${file.dev}:${file.ino}:${file.size}:${file.mtimeMs}:${file.ctimeMs}:${file.mode}\0${environmentHash(env)}`;
  } catch {
    return null;
  }
}

function environmentHash(env: NodeJS.ProcessEnv): string {
  const hash = createHash("sha256");
  for (const key of Object.keys(env).sort()) hash.update(`${key}\0${env[key] ?? ""}\0`);
  return hash.digest("hex");
}

export function versionPrintedBy(
  cli: string,
  env: NodeJS.ProcessEnv,
  run: () => Promise<VersionRun>,
): Promise<VersionRun> {
  const identity = engineFileIdentity(cli, env);
  if (!identity) return run();
  const known = printed.get(identity);
  if (known) return Promise.resolve(known);
  const running = reading.get(identity);
  if (running) return running;
  const read = run().then((answer) => {
    if ("printed" in answer) printed.set(identity, answer);
    return answer;
  }).finally(() => {
    if (reading.get(identity) === read) reading.delete(identity);
  });
  reading.set(identity, read);
  return read;
}

export function forgetPrintedVersions(): void {
  printed.clear();
  reading.clear();
}
