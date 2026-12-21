import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { USAGE_RESET_OUTCOMES, type UsageResetOutcome } from "../../shared/usage-reset.ts";
import { killCliTree, resolveCli, spawnCli } from "../procs.ts";
import { warmExecutable } from "./warm-executable.ts";

export class UsageResetError extends Error {}

export function withRedeemableResets<R extends { providers: ReadonlyArray<{ id: string; resets?: unknown }> }>(report: R, canRedeem: (id: string) => boolean): R {
  return {
    ...report,
    providers: report.providers.map((row) => {
      if (!row.resets || canRedeem(row.id)) return row;
      const { resets: _unusable, ...rest } = row;
      return rest;
    }),
  };
}

const REDEEM_TIMEOUT_MS = 30_000;
const MAX_OUTPUT = 65_536;
const METHOD_UNKNOWN = -32601;

export async function redeemCodexReset(input: {
  cli: string;
  env: Record<string, string | undefined>;
  attemptId: string;
  timeoutMs?: number;
}): Promise<UsageResetOutcome> {
  const { cli, env, attemptId, timeoutMs = REDEEM_TIMEOUT_MS } = input;
  const cwd = env.HOME || env.USERPROFILE || homedir();
  if (!isAbsolute(cwd)) throw new UsageResetError("Codex has no home folder to run in.");
  await warmExecutable(resolveCli(cli, [], env as NodeJS.ProcessEnv).command, env as NodeJS.ProcessEnv);
  return new Promise<UsageResetOutcome>((resolve, reject) => {
    let child: ReturnType<typeof spawnCli>;
    try {
      child = spawnCli(cli, ["app-server"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    } catch {
      reject(new UsageResetError("Codex could not start."));
      return;
    }
    let settled = false;
    let buffer = "";
    let outputBytes = 0;
    const settle = (result: UsageResetOutcome | UsageResetError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void killCliTree(child, 1_000);
      if (result instanceof UsageResetError) reject(result);
      else resolve(result);
    };
    const noAnswer = () => settle(new UsageResetError("Codex did not answer. Check your usage before trying again."));
    const timer = setTimeout(noAnswer, timeoutMs);
    timer.unref();
    const send = (message: unknown) => {
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`);
      } catch {
        noAnswer();
      }
    };
    child.stdin.on("error", noAnswer);
    child.on("error", noAnswer);
    child.on("close", noAnswer);
    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (settled) return;
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes > MAX_OUTPUT) return noAnswer();
      buffer += chunk;
      let newline: number;
      while (!settled && (newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message: { id?: unknown; result?: { outcome?: unknown }; error?: { code?: unknown; message?: unknown } };
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === 1) {
          if (message.error) return settle(new UsageResetError("Codex could not start."));
          send({ method: "initialized", params: {} });
          send({ id: 2, method: "account/rateLimitResetCredit/consume", params: { idempotencyKey: attemptId } });
        } else if (message.id === 2) {
          if (message.error) {
            const outdated = message.error.code === METHOD_UNKNOWN || /unknown variant/i.test(String(message.error.message ?? ""));
            return settle(new UsageResetError(outdated
              ? "Update Codex to use resets from later.dog."
              : "Codex could not use a reset. Check your usage and try again."));
          }
          const outcome = USAGE_RESET_OUTCOMES.find((known) => known === message.result?.outcome);
          return settle(outcome ?? new UsageResetError("Codex gave an answer later.dog does not know. Check your usage."));
        }
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "laterdog", version: "1" } } });
  });
}
