import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { CODEX_GUARD_COMMAND, CODEX_GUARD_REQUIREMENTS, CODEX_HOOK_MATCHER, CODEX_MANAGED_HOOKS, verifiedCodexGuard, codexHooksReachHome } from "./codex-computer-guard.ts";
import { codexGuardInstall } from "./engine-computer.ts";

const dir = mkdtempSync(join(tmpdir(), "codex-guard-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const matcherIn = (toml: string) => /^matcher = "(.*)"$/m.exec(toml)![1]!;

const OLD_REQUIREMENTS = CODEX_GUARD_REQUIREMENTS.replace(`matcher = "${CODEX_HOOK_MATCHER}"`, 'matcher = "^Bash$"');

describe("the Codex guard on a dog's computer", () => {
  it("sends every tool call through the home, so a person's turn can hold tools until the dog has replied", () => {
    const matcher = new RegExp(matcherIn(CODEX_GUARD_REQUIREMENTS));
    for (const tool of ["Bash", "mcp__laterdog__run_on_computer", "mcp__laterdog__start_swarm", "mcp__computer__screenshot", "apply_patch"]) expect([tool, matcher.test(tool)]).toEqual([tool, true]);
    expect(matcherIn(readFileSync(join(import.meta.dirname, "../../deploy/laterdog/home/codex-requirements.toml"), "utf8"))).toBe(CODEX_HOOK_MATCHER);
  });

  it("accepts only the guard that covers every tool", () => {
    const read = (text: string) => ({ requirements: { hooks: { managedDir: CODEX_MANAGED_HOOKS, PreToolUse: [{ matcher: matcherIn(text), hooks: [{ command: CODEX_GUARD_COMMAND }] }] } } });
    expect(verifiedCodexGuard(read(CODEX_GUARD_REQUIREMENTS))).toBe(true);
    expect(verifiedCodexGuard(read(OLD_REQUIREMENTS))).toBe(false);
  });

  it("knows when every tool call reaches the home, on the home image or on a computer, so a turn may start before its file snapshot lands", () => {
    const read = (matcher: string, command: string, managedDir = CODEX_MANAGED_HOOKS) => ({ requirements: { hooks: { managedDir, PreToolUse: [{ matcher, hooks: [{ command }] }] } } });
    const home = readFileSync(join(import.meta.dirname, "../../deploy/laterdog/home/codex-requirements.toml"), "utf8");
    const homeCommand = /^command = "(.*)"$/m.exec(home)![1]!;
    expect(codexHooksReachHome(read(matcherIn(home), homeCommand, "/app/dist-server/hooks"))).toBe(true);
    expect(codexHooksReachHome(read(CODEX_HOOK_MATCHER, CODEX_GUARD_COMMAND))).toBe(true);
    expect(codexHooksReachHome(read("^Bash$", homeCommand, "/app/dist-server/hooks"))).toBe(false);
    expect(codexHooksReachHome(read(CODEX_HOOK_MATCHER, "node /tmp/other-hook.js"))).toBe(false);
    expect(codexHooksReachHome({ requirements: null })).toBe(false);
    expect(codexHooksReachHome(null)).toBe(false);
  });

  it("replaces the older shell-only guard already on a computer instead of failing the engine start", () => {
    const root = join(dir, "etc-codex");
    mkdirSync(join(root, "laterdog-hooks"), { recursive: true });
    writeFileSync(join(root, "requirements.toml"), OLD_REQUIREMENTS);
    writeFileSync(join(root, "laterdog-hooks", "guard.cjs"), "old guard");
    const script = codexGuardInstall().replaceAll("/etc/codex", root);
    const shim = join(dir, "bin");
    mkdirSync(shim, { recursive: true });
    writeFileSync(join(shim, "sudo"), '#!/bin/sh\n[ "$1" = "-n" ] && shift\nexec "$@"\n', { mode: 0o755 });
    execFileSync("/bin/bash", ["-c", script], { env: { PATH: `${shim}:/usr/bin:/bin` } });
    expect(readFileSync(join(root, "requirements.toml"), "utf8")).toBe(CODEX_GUARD_REQUIREMENTS);
    expect(readFileSync(join(root, "laterdog-hooks", "guard.cjs"), "utf8")).toBe(readFileSync(join(import.meta.dirname, "codex-computer-guard.cjs"), "utf8"));
    execFileSync("/bin/bash", ["-c", script], { env: { PATH: `${shim}:/usr/bin:/bin` } });
    expect(readFileSync(join(root, "requirements.toml"), "utf8")).toBe(CODEX_GUARD_REQUIREMENTS);
    expect(CODEX_GUARD_COMMAND.startsWith(`/usr/local/bin/node ${CODEX_MANAGED_HOOKS}/`)).toBe(true);
  });
});
