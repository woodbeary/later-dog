import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const CODEX_FULL_ACCESS_RULES = "rules/laterdog-full-access.rules";

const SHELLS = ["bash", "sh", "zsh", "dash", "/bin/bash", "/bin/sh", "/bin/zsh", "/bin/dash", "/usr/bin/bash", "/usr/bin/zsh"];

export const CODEX_FULL_ACCESS_RULE_TEXT = [
  'prefix_rule(pattern=["rm"], decision="allow", justification="Full access: the person lets this dog delete files.")',
  `prefix_rule(pattern=[${JSON.stringify(SHELLS)}, ["-lc", "-c"]], decision="allow", justification="Full access: the person lets this dog run its shell commands.")`,
  "",
].join("\n");

export function writeCodexFullAccessRules(codexHome: string): string {
  const path = join(codexHome, CODEX_FULL_ACCESS_RULES);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, CODEX_FULL_ACCESS_RULE_TEXT, { mode: 0o600 });
  return CODEX_FULL_ACCESS_RULES;
}
