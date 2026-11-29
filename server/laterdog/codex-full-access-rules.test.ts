import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { planCodexRemote } from "./codex-placement.ts";
import { CODEX_FULL_ACCESS_RULES, CODEX_FULL_ACCESS_RULE_TEXT } from "./codex-full-access-rules.ts";

async function plan(fullAccess: boolean) {
  const scratch = mkdtempSync(join(tmpdir(), "codex-full-rules-"));
  onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
  const workspace = join(scratch, "task-workspaces", "dog", "chat");
  const account = join(scratch, "account");
  const pkg = join(scratch, "node_modules", "@openai", "codex");
  for (const path of [workspace, account, join(pkg, "bin")]) mkdirSync(path, { recursive: true });
  const cli = join(pkg, "bin", "codex.js");
  writeFileSync(cli, "");
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@openai/codex", version: "0.163.0" }));
  writeFileSync(join(account, "auth.json"), JSON.stringify({ tokens: { account_id: "selected", access_token: "scoped", refresh_token: "only-home" } }));
  const placed = await planCodexRemote({ dataDir: scratch, botId: "dog", threadId: "chat", instanceId: "provider", cli, cwd: workspace, env: { CODEX_HOME: account },
    opener: { proxyPath: "/proxy", open: async () => { throw new Error("unnecessary"); } }, guardShell: true, required: true, fullAccess, refresh: async () => {} });
  if (!placed.plan) throw new Error(placed.stay);
  return placed.plan.launch.roots.find(root => root.id === "config")!;
}

it("lets a Full access Codex turn on its computer delete with rm, which Codex otherwise refuses before running", async () => {
  const config = await plan(true);
  expect(config.files).toEqual(["config.toml", CODEX_FULL_ACCESS_RULES]);
  expect(readFileSync(join(config.path, CODEX_FULL_ACCESS_RULES), "utf8")).toBe(CODEX_FULL_ACCESS_RULE_TEXT);
  const rules = CODEX_FULL_ACCESS_RULE_TEXT.trim().split("\n");
  expect(rules[0]).toMatch(/^prefix_rule\(pattern=\["rm"\], decision="allow"/);
  expect(rules[1]).toMatch(/^prefix_rule\(pattern=\[\["bash", ?"sh", ?"zsh".*\], \["-lc", "-c"\]\], decision="allow"/);
  expect(CODEX_FULL_ACCESS_RULE_TEXT).not.toMatch(/"git"|"gh"|"curl"|forbidden|prompt/);
});

it("gives a Codex turn below Full access no rule, so its deletes keep asking", async () => {
  const config = await plan(false);
  expect(config.files).toEqual(["config.toml"]);
  expect(() => readFileSync(join(config.path, CODEX_FULL_ACCESS_RULES))).toThrow();
});
