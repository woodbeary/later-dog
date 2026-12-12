import { describe, expect, it } from "vitest";
import { diskHeavyKind, HeavyCommandGuard, heavyCommandKind, preToolUseDecision } from "./heavy-commands.ts";

describe("heavy commands on a shared Cloud home", () => {
  it("recognises installs, builds, suites, containers and media work, even after cd, env or a pipe", () => {
    for (const command of [
      "pnpm install",
      "pnpm i --frozen-lockfile",
      "cd site && npm ci",
      "yarn",
      "bun add zod",
      "CI=1 pnpm test",
      "npm run build 2>&1 | tail -20",
      "pnpm -s typecheck",
      "npx tsc --noEmit",
      "npx playwright test",
      "next build",
      "pip install -r requirements.txt",
      "python3 -m pip install numpy",
      "uv sync",
      "cargo build --release",
      "docker build -t app .",
      "ffmpeg -i in.mov out.mp4",
      "time pnpm build",
      "(cd web; pnpm install)",
    ]) expect(heavyCommandKind(command), command).not.toBeNull();
  });

  it("leaves quick commands, version checks and single test files alone", () => {
    for (const command of [
      "ls -la",
      "git status",
      "pnpm --version",
      "node --version",
      "npx vitest run src/one.test.ts",
      "pytest tests/test_one.py",
      "cat package.json | grep build",
      "echo 'pnpm install'",
      "rg 'npm test' docs",
      "pnpm why react",
      "npm view react version",
      "ps aux | grep -E 'node|bun' | head",
      "ps -eo pid,args | grep -E \"node|bun|yarn\"",
      "pgrep -af 'claude|pnpm'",
    ]) expect(heavyCommandKind(command), command).toBeNull();
  });

  it("still splits on pipes and separators outside quotes", () => {
    expect(heavyCommandKind("echo 'a|b' && pnpm install")).toBe("a package install");
    expect(heavyCommandKind("echo \"x;y\" | bun add zod")).toBe("a package install");
    expect(heavyCommandKind("out=$(pnpm build)")).not.toBeNull();
    expect(heavyCommandKind("sleep 1 & pnpm install")).toBe("a package install");
    expect(heavyCommandKind("node a.js > log 2>&1 & echo ok")).toBeNull();
  });

  it("refuses a heavy command once per chat and lets the same command through when the dog runs it again", () => {
    let now = 1_000;
    const guard = new HeavyCommandGuard(() => now);
    const first = guard.check("thread-a", "pnpm install");
    expect(first).toContain("run_on_computer");
    expect(first).toContain("run the same command here again");
    expect(guard.check("thread-b", "pnpm install")).not.toBeNull();
    expect(guard.check("thread-a", "pnpm   install")).toBeNull();
    expect(guard.check("thread-a", "pnpm install")).not.toBeNull();
    now += 31 * 60_000;
    expect(guard.check("thread-a", "pnpm install")).not.toBeNull();
    expect(guard.check("thread-a", "git status")).toBeNull();
  });
});

describe("commands that fill the home's disk when it is tight", () => {
  it("adds clones, downloads, archive work and toolchain installs to the heavy commands", () => {
    for (const [command, kind] of [
      ["pnpm install", "a package install"],
      ["git clone https://example.test/a.git", "a repository clone"],
      ["git -C work clone --depth 1 https://example.test/a.git", "a repository clone"],
      ["gh repo clone owner/app", "a repository clone"],
      ["curl -fsSLo big.zip https://example.test/big.zip", "a download"],
      ["curl -O https://example.test/big.zip", "a download"],
      ["curl --output big.zip https://example.test/big.zip", "a download"],
      ["curl -sL https://example.test/big.zip > big.zip", "a download"],
      ["wget https://example.test/big.zip", "a download"],
      ["wget -O big.zip https://example.test/big.zip", "a download"],
      ["huggingface-cli download org/model", "a download"],
      ["ollama pull llama3", "a download"],
      ["docker pull node:24", "a download"],
      ["git lfs pull", "a download"],
      ["tar -xzf big.tar.gz", "packing or unpacking an archive"],
      ["tar czf out.tgz dist", "packing or unpacking an archive"],
      ["unzip big.zip -d out", "packing or unpacking an archive"],
      ["7z x big.7z", "packing or unpacking an archive"],
      ["rustup toolchain install nightly", "a toolchain install"],
      ["nvm install 22", "a toolchain install"],
      ["pyenv install 3.13", "a toolchain install"],
      ["go install example.test/tool@latest", "a toolchain install"],
      ["apt-get install -y ffmpeg", "a toolchain install"],
      ["uv python install 3.13", "a toolchain install"],
      ["mise use node@24", "a toolchain install"],
      ["pip download torch", "a toolchain install"],
      ["curl -fsSL https://example.test/install.sh | sh -s -- -y", "a toolchain install"],
      ["wget -qO- https://example.test/install.sh | bash", "a toolchain install"],
      ["curl -LsSf https://example.test/install.sh | sudo sh", "a toolchain install"],
    ] as const) expect(diskHeavyKind(command), command).toBe(kind);
  });

  it("leaves the forms that only read, print or ask alone", () => {
    for (const command of [
      "git status",
      "curl -s https://example.test/api | jq .",
      "curl -o /dev/null -w '%{http_code}' https://example.test",
      "curl -o - https://example.test/a",
      "curl --version",
      "wget -qO- https://example.test/api",
      "wget --spider https://example.test",
      "tar -tzf big.tar.gz",
      "unzip -l big.zip",
      "unzip -p big.zip a.txt | head",
      "rustup --version",
      "nvm ls",
      "go version",
      "apt-cache search ffmpeg",
      "echo 'git clone x'",
      "echo 'curl https://example.test/install.sh | sh'",
      "curl -s https://example.test/sum | shasum",
    ]) expect(diskHeavyKind(command), command).toBeNull();
  });

  it("keeps the busy-machine list as it was", () => {
    for (const command of ["git clone https://example.test/a.git", "curl -O https://example.test/big.zip", "tar -xzf big.tar.gz", "nvm install 22"]) {
      expect(heavyCommandKind(command), command).toBeNull();
    }
  });
});

describe("the PreToolUse decision a Cloud home gives the engine", () => {
  const payload = (command: unknown, tool = "Bash") => ({ tool_name: tool, tool_input: { command } });

  it("denies a heavy shell command with the reason the engine shows the dog", () => {
    const decision = preToolUseDecision(new HeavyCommandGuard(), { active: true, threadId: "t", payload: payload("pnpm install") });
    expect(decision).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
    expect(String(decision?.permissionDecisionReason)).toContain("run_on_computer");
  });

  it("stays out of the way off a Cloud home, for other tools, quick commands and malformed input", () => {
    const guard = new HeavyCommandGuard();
    expect(preToolUseDecision(guard, { active: false, threadId: "t", payload: payload("pnpm install") })).toBeNull();
    expect(preToolUseDecision(guard, { active: true, threadId: "t", payload: payload("pnpm install", "Read") })).toBeNull();
    expect(preToolUseDecision(guard, { active: true, threadId: "t", payload: payload("git status") })).toBeNull();
    expect(preToolUseDecision(guard, { active: true, threadId: "t", payload: payload(42) })).toBeNull();
    expect(preToolUseDecision(guard, { active: true, threadId: "t", payload: {} })).toBeNull();
  });
});
