import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { basename, dirname } from "node:path";

export const leaveFifo = (path: string): void => void execFileSync("mkfifo", [path]);

export function leaveSocket(path: string): void {
  const listenThenDie = "require('node:net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))";
  spawnSync(process.execPath, ["-e", listenThenDie, basename(path)], { cwd: dirname(path) });
  if (!lstatSync(path).isSocket()) throw new Error("No socket was left at " + path);
}
