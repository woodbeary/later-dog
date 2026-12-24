import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeTempDir } from "../testing/cleanup.ts";
import { redeemCodexReset, withRedeemableResets } from "./usage-reset.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-codex-app-server.ts");

describe("using a Codex limit reset", () => {
  let home: string;
  const env = (extra: Record<string, string> = {}) => ({
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"),
    FAKE_CODEX_CALLS_LOG: join(home, "calls.jsonl"), ...extra,
  });
  const calls = () => readFileSync(join(home, "calls.jsonl"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as { pid: number; method: string; params: unknown });
  const redeem = (extra: Record<string, string> = {}, timeoutMs?: number) =>
    redeemCodexReset({ cli: FAKE_CLI, env: env(extra), attemptId: "attempt-0001", timeoutMs });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "usage-reset-"));
    mkdirSync(join(home, ".codex"));
  });
  afterEach(() => removeTempDir(home));

  it.each(["reset", "nothingToReset", "noCredit", "alreadyRedeemed"])("asks Codex once with the attempt id and reports %s", async (outcome) => {
    await expect(redeem({ FAKE_CODEX_RESET_OUTCOME: outcome })).resolves.toBe(outcome);
    expect(calls().filter((call) => call.method === "account/rateLimitResetCredit/consume").map((call) => call.params))
      .toEqual([{ idempotencyKey: "attempt-0001" }]);
  });

  it("says to update a Codex that does not know resets", async () => {
    await expect(redeem({ FAKE_CODEX_RESET_OUTCOME: "unsupported" })).rejects.toThrow("Update Codex to use resets from later.dog.");
  });

  it("refuses an outcome it does not know", async () => {
    await expect(redeem({ FAKE_CODEX_RESET_OUTCOME: "doubled" })).rejects.toThrow("Codex gave an answer later.dog does not know.");
  });

  it("gives up on a silent Codex and stops it", async () => {
    await expect(redeem({ FAKE_CODEX_RESET_OUTCOME: "hang" }, 3_000)).rejects.toThrow("Codex did not answer.");
    const [{ pid }] = calls();
    await expect.poll(() => {
      try { process.kill(pid, 0); return "running"; } catch { return "stopped"; }
    }).toBe("stopped");
  });
});

describe("showing limit resets", () => {
  it("offers a reset only on the accounts later.dog can use it on", () => {
    const resets = { available: 1 };
    const report = { fetchedAt: "now", providers: [{ id: "codex", resets }, { id: "chatgpt", resets }, { id: "claude" }] };
    expect(withRedeemableResets(report, (id) => id === "codex")).toEqual({
      fetchedAt: "now", providers: [{ id: "codex", resets }, { id: "chatgpt" }, { id: "claude" }],
    });
  });
});
