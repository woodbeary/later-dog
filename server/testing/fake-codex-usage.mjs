import { existsSync, readFileSync, rmSync } from "node:fs";

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const realFetch = globalThis.fetch;
const { FAKE_CODEX_USAGE_CALLS: calls, FAKE_CODEX_USAGE_GATE: gate, FAKE_CODEX_USAGE_PERCENT: used = "100" } = process.env;

globalThis.fetch = async (input, init) => {
  if (String(input instanceof Request ? input.url : input) !== USAGE_URL) return realFetch(input, init);
  const reset = existsSync(calls) && readFileSync(calls, "utf8").includes('"account/rateLimitResetCredit/consume"');
  if (reset) rmSync(gate, { force: true });
  const now = Math.floor(Date.now() / 1000);
  const window = (percent, seconds) => ({ used_percent: percent, limit_window_seconds: seconds, reset_at: now + seconds });
  return Response.json({
    plan_type: "plus",
    rate_limit: { primary_window: window(reset ? 0 : Number(used), 18_000), secondary_window: window(reset ? 1 : 64, 604_800) },
    rate_limit_reset_credits: { available_count: reset ? 0 : 1 },
  });
};
