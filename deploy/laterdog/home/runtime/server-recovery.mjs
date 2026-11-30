import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const FAILED_PUSHED_CODE_FILE = "pushed-code-failed.json";
export const RECOVERY_WINDOW_MS = 10 * 60_000;
export const RECOVERIES_PER_WINDOW = 3;

export function serverRecovery({ image, failed: known = [], now = Date.now, windowMs = RECOVERY_WINDOW_MS, limit = RECOVERIES_PER_WINDOW } = {}) {
  let good = null;
  const recent = [];
  const failed = new Set(known);
  return {
    answered(launcher, hash = null) {
      good = { launcher, hash };
    },
    failed: () => [...failed],
    refuses: (hash) => failed.has(hash),
    after({ stopping, code, signal, launcher, hash = null, answered }) {
      if (stopping) return { action: "stop" };
      const at = now();
      while (recent.length && at - recent[0] > windowMs) recent.shift();
      if (recent.length >= limit) return { action: "stop", why: `the server stopped ${recent.length + 1} times in ${Math.round(windowMs / 60_000)} min` };
      recent.push(at);
      if (!answered && hash) failed.add(hash);
      const next = answered ? launcher : good && good.launcher !== launcher ? good.launcher : image;
      const nextHash = answered ? hash : good && good.launcher !== launcher ? good.hash : null;
      return { action: "restart", launcher: next, hash: nextHash, failedHash: !answered ? hash : null, line: `the server stopped (exit code ${code ?? "none"}, signal ${signal ?? "none"})${answered ? "" : " before it first answered"}; started again in place on ${next === image ? "the image's own server" : nextHash ? `pushed server code ${nextHash.slice(0, 12)}` : "the server that ran before"} instead of restarting the whole home` };
    },
  };
}

export async function failedPushedCode(dir) {
  try {
    const kept = JSON.parse(await readFile(join(dir, FAILED_PUSHED_CODE_FILE), "utf8"));
    return Array.isArray(kept.hashes) ? kept.hashes.filter((hash) => typeof hash === "string") : [];
  } catch {
    return [];
  }
}

export async function rememberFailedPushedCode(dir, hash) {
  const hashes = [...new Set([...(await failedPushedCode(dir)), hash])].slice(-20);
  await mkdir(dir, { recursive: true });
  const file = join(dir, FAILED_PUSHED_CODE_FILE);
  await writeFile(`${file}.next`, JSON.stringify({ hashes }), { mode: 0o600 });
  await rename(`${file}.next`, file);
}
