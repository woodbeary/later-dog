import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingHttpHeaders } from "node:http";
import { connect, createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, ensureDirs, instanceConfigs, NATIVE_DIR } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import {
  autoCompactWindow,
  brokerSocketCandidates,
  claudeCliSupports,
  claudeKeepsTunedWindow,
  claudeCliUpdate,
  claudeHookSettings,
  ClaudeDriver,
  createPermissionBroker,
  fitsUnixSocketPath,
  hookTokenFile,
  parseClaudeCliVersion,
  permissionSocketPath,
  readClaudeAuthSettings,
  claudeCostSnapshot,
  claudeReportedContextWindow,
  restoredCostBase,
  STEERED_CONTINUATION_GRACE_MS,
  sumNativeTurnResults,
  turnCostFromRunningTotal,
  type ClaudeConfig,
} from "./claude.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { ephemeralWorkspaceTokenPath } from "../workspace-backup-policy.ts";
import * as procs from "../procs.ts";
import { leftoverProgramsNotice } from "../laterdog/unconfirmed-stop.ts";
import { notePoolLoss, poolAvoided } from "../laterdog/pool-opener.ts";
import { HELPER_CONTRACT } from "../laterdog/helper-contract.ts";
import { guidanceParts } from "../laterdog/dog-guidance.ts";
import { buildSystemPrompt, userProfileSystemPrompt } from "../system-prompt.ts";
import * as localInject from "./local-inject.ts";
import { readJsonLines, parseJsonLines } from "../testing/json-lines.ts";
import { helperStoppedAtLimitLine, helperStoppedNote, helperWouldNotStopLine } from "../laterdog/helper-limit.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");
const dumpedPid = (dump: string): number => JSON.parse(readFileSync(dump, "utf8")).pid;

const COLLISION_THREAD_IDS = ["t-dup-1", "t-dup-2", "t-dup-3", "t-dup-4"];

function connectSocket(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    let retriesLeft = 20;
    const tryConnect = () => {
      const conn = connect(path);
      const onConnect = () => {
        conn.removeListener("error", onError);
        resolve(conn);
      };
      const onError = (error: NodeJS.ErrnoException) => {
        conn.removeListener("connect", onConnect);
        conn.destroy();
        if (process.platform === "win32" && error.code === "ENOENT" && retriesLeft-- > 0) {
          setTimeout(tryConnect, 25);
          return;
        }
        reject(error);
      };
      conn.once("connect", onConnect);
      conn.once("error", onError);
    };
    tryConnect();
  });
}

function answerQueue(conn: ReturnType<typeof connect>) {
  const waiters: Array<(msg: any) => void> = [];
  let buf = "";
  conn.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      waiters.shift()?.(JSON.parse(line));
    }
  });
  return () => new Promise<any>((resolve) => waiters.push(resolve));
}

const CONTROL_PLANE_FIXTURE = {
  LATERDOG_CLOUD_READY_TOKEN: "ready-should-not-leak", LATERDOG_CLOUD_BOOTSTRAP: "bootstrap-should-not-leak",
  LATERDOG_LICENSE_KEY: "license-should-not-leak", LATERDOG_INSTALLATION_CREDENTIAL: "fleet-should-not-leak",
};

describe("ClaudeDriver.decodeConfig", () => {
  it("quotes hook paths as shell data rather than JSON strings", () => {
    const settings = claudeHookSettings("/tmp/it's $LATERDOG_HOOK_TEST `literal`/helper.ts") as { PostToolUse: Array<{ hooks: Array<{ command: string }> }> };
    const command = settings.PostToolUse[0]!.hooks[0]!.command;
    if (process.platform === "win32") {
      expect(command).toBe('"%LATERDOG_HOOK_NODE%" "%LATERDOG_HOOK_HELPER%"');
    } else {
      expect(command).toContain("'/tmp/it'\\''s $LATERDOG_HOOK_TEST `literal`/helper.ts'");
    }
  });

  it("names the home's address and the token file on the hook's own command line", () => {
    const settings = claudeHookSettings("/tmp/helper.ts", { target: { url: "http://127.0.0.1:4321", tokenFile: "/data/it's/token" } }) as { Stop: Array<{ hooks: Array<{ command: string; timeout: number }> }> };
    const hook = settings.Stop[0]!.hooks[0]!;
    expect(hook.timeout).toBe(5);
    if (process.platform !== "win32") expect(hook.command).toMatch(/'\/tmp\/helper\.ts' 'http:\/\/127\.0\.0\.1:4321' '\/data\/it'\\''s\/token'$/);
  });

  it("checks every tool before it runs only when the home guards the turn", () => {
    const plain = claudeHookSettings("/tmp/helper.ts");
    expect(plain).not.toHaveProperty("PreToolUse");
    const guarded = claudeHookSettings("/tmp/helper.ts", { guardShell: true }) as Record<string, Array<{ matcher: string; hooks: Array<{ command: string }> }>>;
    expect(guarded.PreToolUse!.map((entry) => entry.matcher)).toEqual([""]);
    for (const entry of guarded.PreToolUse!) expect(entry.hooks[0]!.command).toBe(guarded.PostToolUse![0]!.hooks[0]!.command);
  });

  it("keeps the per-turn hook token where workspace backups never look", () => {
    const path = relative(DATA_DIR, hookTokenFile("thread", "bot")).replaceAll("\\", "/");
    expect(ephemeralWorkspaceTokenPath(path)).toBe(true);
    expect(ephemeralWorkspaceTokenPath(path.split("/")[0]!)).toBe(true);
  });

  it("defaults to the claude binary with acceptEdits", () => {
    expect(ClaudeDriver.decodeConfig({})).toEqual({ cli: "claude", permissionMode: "acceptEdits" });
    expect(ClaudeDriver.decodeConfig(undefined)).toEqual({ cli: "claude", permissionMode: "acceptEdits" });
  });

  it("adds up written cache tokens across a steered continuation", () => {
    const first = { ok: true, stopReason: "end_turn", cost: 0.01, usage: { input: 12, output: 5, cachedInput: 2, cachedWrite: 6 } };
    expect(sumNativeTurnResults(first, { ok: true, stopReason: "end_turn", cost: 0.03, usage: { input: 3, output: 4, cachedWrite: 1 } }).usage)
      .toEqual({ input: 15, output: 9, cachedInput: 2, cachedWrite: 7 });
  });

  it("bills a steered continuation's native results as one turn", () => {
    const first = { ok: true, stopReason: "end_turn", cost: 0.01, usage: { input: 12, output: 5, cachedInput: 2 } };
    expect(sumNativeTurnResults(null, first)).toEqual(first);
    expect(sumNativeTurnResults(first, { ok: true, stopReason: "end_turn", cost: 0.03, usage: { input: 3, output: 4 } }))
      .toEqual({ ok: true, stopReason: "end_turn", cost: 0.03, usage: { input: 15, output: 9, cachedInput: 2 } });
    expect(sumNativeTurnResults(first, { ok: false, stopReason: null, cost: null }))
      .toEqual({ ok: false, stopReason: "end_turn", cost: 0.01, usage: first.usage });
    expect(sumNativeTurnResults({ ok: true, stopReason: null, cost: null }, { ok: true, stopReason: null, cost: null }))
      .toEqual({ ok: true, stopReason: null, cost: null });
  });

  it("accepts the three known permission modes", () => {
    for (const permissionMode of ["acceptEdits", "auto", "bypassPermissions"] as const) {
      expect(ClaudeDriver.decodeConfig({ permissionMode }).permissionMode).toBe(permissionMode);
    }
  });

  it("books a turn's share of the CLI's running cost total", () => {
    expect(turnCostFromRunningTotal(1.5822674, null)).toBe(1.5822674);
    expect(turnCostFromRunningTotal(1.7255570000000002, 1.5822674)).toBe(0.1432896);
    expect(turnCostFromRunningTotal(0.03, 0.02)).toBe(0.01);
    expect(turnCostFromRunningTotal(0.02, 0.02)).toBe(0);
    expect(turnCostFromRunningTotal(null, 0.02)).toBeNull();
    expect(turnCostFromRunningTotal(0.004, 0.02)).toBe(0.004);
  });

  it("finds the running cost the CLI restored for a resumed session", () => {
    const opus = (total: number, tokens: [number, number, number, number]) => claudeCostSnapshot(total, {
      "claude-opus-5-5": { inputTokens: tokens[0], cacheReadInputTokens: tokens[1], cacheCreationInputTokens: tokens[2], outputTokens: tokens[3], costUSD: total },
    })!;
    const earlier = [
      opus(1.5822674, [18, 776097, 103347, 30010]),
      opus(1.7255570000000002, [24, 1167845, 107739, 31499]),
      opus(3.2557024000000006, [34, 1682172, 227804, 54835]),
      opus(4.3538464, [36, 1682172, 353781, 59351]),
    ];
    const resumed = opus(4.212299000000001, [60, 3542515, 254587, 73343]);
    expect(restoredCostBase(earlier, resumed, { input: 26, cacheRead: 1860343, cacheWrite: 26783, output: 18508 })).toBe(3.2557024000000006);
    const fresh = claudeCostSnapshot(0.20990999999999999, {
      "claude-haiku-4-5-20251001": { inputTokens: 978, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 10, costUSD: 0.001028 },
      "claude-sonnet-5": { inputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 52057, outputTokens: 65, costUSD: 0.208882 },
    })!;
    expect(restoredCostBase([], fresh, { input: 2, cacheRead: 0, cacheWrite: 52057, output: 65 })).toBe(0);
    const beforeInterrupt = opus(0.8265352, [20, 559016, 79339, 3997]);
    const afterInterrupt = opus(3.0735268, [86, 4211334, 254837, 9611]);
    expect(restoredCostBase([beforeInterrupt], afterInterrupt, { input: 48, cacheRead: 2873716, cacheWrite: 142479, output: 3805 })).toBe(0.8265352);
    expect(restoredCostBase([], resumed, { input: 26, cacheRead: 1860343, cacheWrite: 26783, output: 18508 })).toBe(0);
    expect(claudeCostSnapshot(null, {})).toBeNull();
  });

  it("matches a resumed turn split over two models by the sum of its growth", () => {
    const state = (total: number, models: Record<string, number>) => claudeCostSnapshot(total, Object.fromEntries(
      Object.entries(models).map(([model, input]) => [model, { inputTokens: input, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, costUSD: 0 }]),
    ))!;
    const earlier = [state(0.01, { A: 2 }), state(0.02, { A: 3 })];
    expect(restoredCostBase(earlier, state(0.03, { A: 3, B: 1 }), { input: 2, cacheRead: 0, cacheWrite: 0, output: 0 })).toBe(0.01);
  });

  it("measures from the latest known state, not the highest total", () => {
    const state = (total: number, input: number) => claudeCostSnapshot(total, {
      A: { inputTokens: input, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, costUSD: total },
    })!;
    const earlier = [state(0.05, 5), state(0.03, 4)];
    expect(restoredCostBase(earlier, state(0.06, 8), { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 })).toBe(0.03);
  });

  it("throws on an invalid permissionMode (registry downgrades this to a shadow)", () => {
    expect(() => ClaudeDriver.decodeConfig({ permissionMode: "yolo" })).toThrow(/permissionMode/);
  });

  it("normalizes and deduplicates built-in tool lists", () => {
    expect(
      ClaudeDriver.decodeConfig({
        tools: [" Read ", "WebFetch", "Read"],
        disallowedTools: [" Bash(git *) ", "Bash(git *)"],
      }),
    ).toMatchObject({
      tools: ["Read", "WebFetch"],
      disallowedTools: ["Bash(git *)"],
    });
    expect(ClaudeDriver.decodeConfig({ tools: [] }).tools).toEqual([]);
  });

  it.each([
    ["tools", "Read"],
    ["tools", ["Read", " "]],
    ["disallowedTools", [42]],
  ])("rejects invalid %s configuration", (field, value) => {
    expect(() => ClaudeDriver.decodeConfig({ [field]: value })).toThrow(new RegExp(field));
  });

  it.skipIf(process.platform !== "win32")("names permission pipes per harness process", () => {
    expect(permissionSocketPath("thread-abc")).toMatch(
      new RegExp(`^\\\\\\\\\\.\\\\pipe\\\\laterdog-perm-${process.pid}-thre[0-9a-f]{4}$`),
    );
  });

  it("keeps threads whose ids share a prefix on distinct sockets", () => {
    expect(permissionSocketPath("t-perm-dup-1")).not.toBe(permissionSocketPath("t-perm-dup-2"));
  });

  it("advertises per-bot local CUA but rejects legacy bypass turns without a mode", async () => {
    const bypass = await ClaudeDriver.create({
      instanceId: "claude-bypass",
      displayName: "Claude Bypass",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "bypassPermissions" },
    });
    expect(bypass.adapter.capabilities.localComputerMcp).toBe(true);
    await expect(
      bypass.adapter.sendTurn({
        threadId: "t-bypass-local",
        text: "click",
        integrations: {
          localComputer: {
            command: "/cua-driver",
            args: ["mcp"],
            env: {},
            platform: "linux",
            scope: "local-computer",
          },
        },
      }),
    ).rejects.toThrow(/interactive approval broker/);
    expect(bypass.startAuthentication).toBeTypeOf("function");
    expect(bypass.signOut).toBeTypeOf("function");
    await bypass.dispose();
  });

  it("gives each collision test a distinct broker pipe path", () => {
    const paths = COLLISION_THREAD_IDS.map((threadId) => permissionSocketPath(threadId));
    expect(new Set(paths).size).toBe(COLLISION_THREAD_IDS.length);
  });

  it("gives two bots distinct broker pipes even if they ever share a threadId (#1017)", () => {
    const sharedThreadId = "t-shared-by-parent-and-child";
    const parentPath = permissionSocketPath(sharedThreadId, "bot-chief");
    const childPath = permissionSocketPath(sharedThreadId, "bot-cliff");
    expect(parentPath).not.toBe(childPath);
  });

  it("disposes its account controller while a logout is running", async () => {
    const home = mkdtempSync(join(tmpdir(), "laterdog-claude-logout-dispose-"));
    const cli = join(home, "fake-logout.mjs");
    const pidPath = join(home, "logout-pid");
    writeFileSync(cli, [
      "#!/usr/bin/env node",
      'import { writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'if (process.argv.slice(2).join(" ") !== "auth logout") process.exit(2);',
      'writeFileSync(join(process.env.HOME, "logout-pid"), String(process.pid));',
      'setInterval(() => {}, 1000);',
    ].join("\n"), { mode: 0o700 });
    const instance = await ClaudeDriver.create({
      instanceId: "claude-logout-dispose", displayName: "Fixture", enabled: true,
      config: { cli, permissionMode: "acceptEdits" },
      environment: { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
    });
    const pending = instance.signOut!().catch(() => {});
    let pid: number | undefined;
    const alive = (value: number) => { try { process.kill(value, 0); return true; } catch { return false; } };
    try {
      await expect.poll(() => existsSync(pidPath), { timeout: 2500 }).toBe(true);
      pid = Number(readFileSync(pidPath, "utf8"));
      await instance.dispose();
      expect(alive(pid)).toBe(false);
      await expect(instance.signOut!()).rejects.toThrow("provider was removed");
    } finally {
      if (pid !== undefined && alive(pid)) {
        if (process.platform === "win32") process.kill(pid, "SIGKILL");
        else process.kill(-pid, "SIGKILL");
      }
      await pending;
      await instance.dispose();
      await removeTempDir(home);
    }
  }, 60_000);

  it("keeps the deterministic path as the first broker candidate", () => {
    const candidates = brokerSocketCandidates("t-candidates");
    expect(candidates[0]).toBe(permissionSocketPath("t-candidates"));
    if (process.platform === "win32") {
      expect(candidates.length).toBeGreaterThan(1);
      expect(new Set(candidates).size).toBe(candidates.length);
    } else {
      expect(candidates).toHaveLength(2);
      expect(candidates[1]).toMatch(/laterdog-perm-[0-9a-f]{16}\.sock$/);
      expect(candidates[1]).not.toBe(candidates[0]);
    }
  });

  it.skipIf(process.platform === "win32")(
    "binds a short socket under /tmp when TMPDIR is too long for a socket path",
    async () => {
      const outer = process.env.TMPDIR;
      const longTemp = join(tmpdir(), `laterdog-long-tmpdir-${"x".repeat(100)}`);
      mkdirSync(longTemp, { recursive: true });
      process.env.TMPDIR = longTemp;
      const candidates = brokerSocketCandidates("t-long-tmpdir");
      const held = candidates[0]!;
      let broker: Awaited<ReturnType<typeof createPermissionBroker>> | undefined;
      try {
        expect(longTemp.length).toBeGreaterThan(90);
        expect(candidates.every(fitsUnixSocketPath)).toBe(true);
        expect(candidates.some((candidate) => candidate.startsWith(longTemp))).toBe(false);
        expect(candidates.at(-1)).toMatch(/^\/tmp\/ld-[0-9a-f]{16}\.sock$/);
        mkdirSync(held, { recursive: true });
        broker = await createPermissionBroker({ socketPaths: candidates, onAsk: () => {}, onResolve: () => {} });
        expect(broker.socketPath).toBe(candidates.at(-1));
        const conn = connect(broker.socketPath);
        await new Promise<void>((resolve, reject) => {
          conn.on("connect", resolve);
          conn.on("error", reject);
        });
        conn.destroy();
      } finally {
        broker?.close();
        if (outer === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = outer;
        rmSync(held, { recursive: true, force: true });
        rmSync(candidates.at(-1)!, { force: true });
        rmSync(longTemp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "binds the next candidate when the first is unbindable, and asks round-trip on it",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "laterdog-broker-fallback-"));
      const held = join(dir, "held.sock");
      mkdirSync(held);
      const free = join(dir, "free.sock");
      const asks: Array<{ id: string }> = [];
      const broker = await createPermissionBroker({
        socketPaths: [held, free],
        onAsk: (ask) => asks.push(ask),
        onResolve: () => {},
      });
      try {
        expect(broker.socketPath).toBe(free);
        const conn = connect(free);
        await new Promise<void>((resolve, reject) => {
          conn.on("connect", resolve);
          conn.on("error", reject);
        });
        const answered = new Promise<{ behavior: string }>((resolve) => {
          let buf = "";
          conn.on("data", (c) => {
            buf += c;
            const nl = buf.indexOf("\n");
            if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
          });
        });
        conn.write(JSON.stringify({ t: "ask", id: "ask-fb", tool: "Bash", input: { command: "echo hi" } }) + "\n");
        await expect.poll(() => asks.length).toBe(1);
        expect(broker.answer("ask-fb", "allow")).toBe(true);
        expect(await answered).toMatchObject({ behavior: "allow" });
        conn.end();
      } finally {
        broker.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a large non-ASCII ask whole across socket reads",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "laterdog-broker-utf8-"));
      const socketPath = join(dir, "broker.sock");
      const asks: Array<{ input: unknown }> = [];
      const broker = await createPermissionBroker({
        socketPaths: [socketPath],
        onAsk: (ask) => asks.push(ask),
        onResolve: () => {},
      });
      try {
        const content = "中文ok€".repeat(150_000);
        const conn = connect(socketPath);
        await new Promise<void>((resolve, reject) => {
          conn.on("connect", resolve);
          conn.on("error", reject);
        });
        conn.write(JSON.stringify({ t: "ask", id: "ask-utf8", tool: "Write", input: { file_path: "notes.md", content } }) + "\n");
        await expect.poll(() => asks.length, { timeout: 20_000 }).toBe(1);
        const received = (asks[0]!.input as { content: string }).content;
        expect(received.includes("\uFFFD")).toBe(false);
        expect(received === content).toBe(true);
        conn.destroy();
      } finally {
        broker.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "rejects instead of returning an occupied path when every candidate is unavailable",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "laterdog-broker-unavailable-"));
      const heldOne = join(dir, "held-one.sock");
      const heldTwo = join(dir, "held-two.sock");
      mkdirSync(heldOne);
      mkdirSync(heldTwo);
      try {
        await expect(
          createPermissionBroker({
            socketPaths: [heldOne, heldTwo],
            onAsk: () => {},
            onResolve: () => {},
          }),
        ).rejects.toThrow(/could not bind a local socket/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("ClaudeDriver turns (fake CLI)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;

  const create = async (
    mode?: string,
    environment: Record<string, string> = {},
    config: Partial<ClaudeConfig> = {},
  ) => {
    if (mode) process.env.FAKE_CLAUDE_MODE = mode;
    instance = await ClaudeDriver.create({
      instanceId: "claude-test",
      displayName: "Claude Test",
      environment,
      enabled: true,
      config: {
        ...config,
        cli: config.cli ?? FAKE_CLI,
        permissionMode: config.permissionMode ?? "acceptEdits",
      },
    });
    recorder = recordEvents(instance.adapter);
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "laterdog-claude-test-"));
  });

  it("refuses an unsupported native selection before launching, even with instance tools and Full access", async () => {
    const dump = join(scratch, "scope-refused.json"); process.env.FAKE_CLAUDE_DUMP = dump;
    await create("echo", {}, { tools: ["Read"], disallowedTools: ["Write"] });
    await expect(instance.adapter.sendTurn({ threadId: "scope-refused", text: "Must not run", toolScope: { allow: ["native:Read", "native:Write"] }, approvalMode: "full", guestConfined: true })).rejects.toThrow(/native tool selection.*not supported/i);
    expect(existsSync(dump)).toBe(false);
  });

  it("gates every eligible MCP mount while preserving guest and instance restrictions", async () => {
    const dump = join(scratch, "scope-mcp.json"); process.env.FAKE_CLAUDE_DUMP = dump;
    await create("echo", { FAKE_CLAUDE_VERSION: "2.1.284" }, { tools: ["Read"], disallowedTools: ["Write"] });
    await instance.adapter.sendTurn({ threadId: "scope-mcp", text: "Fixture", approvalMode: "ask", guestConfined: true, toolScope: { allow: ["native:*", "mcp:agents:list_bots"] }, integrations: {
      agents: { command: "node", args: ["agents"], env: {} }, browser: { command: "node", args: ["browser"], env: {} },
    } });
    await recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("--restricted");
    expect(seen.argv[seen.argv.indexOf("--disallowedTools") + 1]).toBe("Write");
    expect(seen.mcpConfig.mcpServers).not.toHaveProperty("browser");
    expect(JSON.parse(seen.mcpConfig.mcpServers.agents.env.LATERDOG_GATE_TOOL_SCOPE)).toEqual({ allow: ["native:*", "mcp:agents:list_bots"] });
  });

  it("refuses native MCP inheritance when a bot has an explicit selection", async () => {
    const dump = join(scratch, "scope-inherited-mcp.json"); process.env.FAKE_CLAUDE_DUMP = dump;
    await create();
    await expect(instance.adapter.sendTurn({ threadId: "scope-inherited-mcp", text: "Must not run", mcpFromUserConfig: true, toolScope: { allow: ["native:*"] } })).rejects.toThrow(/restricted MCP configuration/);
    expect(existsSync(dump)).toBe(false);
  });

  afterEach(async () => {
    delete process.env.FAKE_CLAUDE_MODE;
    delete process.env.FAKE_CLAUDE_AUTO_UNAVAILABLE_MODELS;
    delete process.env.FAKE_CLAUDE_DUMP;
    delete process.env.FAKE_CLAUDE_PROMPTS;
    delete process.env.FAKE_CLAUDE_START_HOOK;
    delete process.env.FAKE_CLAUDE_TRANSIENTS;
    delete process.env.FAKE_CLAUDE_PARTIAL_FAILS;
    delete process.env.FAKE_CLAUDE_STATE;
    delete process.env.FAKE_CLAUDE_RETRY_SCALE;
    delete process.env.FAKE_CLAUDE_TEXT_HANG;
    delete process.env.FAKE_CLAUDE_STEER_GRACE_SCALE;
    delete process.env.FAKE_CLAUDE_STEER_SILENCE_SCALE;
    delete process.env.FAKE_CLAUDE_FAIL_VERSION;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.XAI_API_KEY;
    delete process.env.COMPOSIO_API_KEY;
    delete process.env.BOX_TOKEN;
    delete process.env.OPENCODE_API_KEY;
    delete process.env.LATERDOG_TTS_KEY;
    for (const name of Object.keys(CONTROL_PLANE_FIXTURE)) delete process.env[name];
    delete process.env.LATERDOG_CLAUDE_SESSION_IDLE_MS;
    delete process.env.LATERDOG_CLAUDE_SESSION_IDLE_MIN_MS;
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  it.each([
    ["without a workspace URL", { key: "sk-ant-workspace-secret" }],
    ["with a workspace URL", { key: "sk-ant-workspace-secret", url: "http://127.0.0.1:9" }],
  ])("sends a router instance's turn to its own host with only its own token (%s)", async (_label, anthropic) => {
    const seen: IncomingHttpHeaders[] = [];
    const router = createHttpServer((request, response) => {
      seen.push(request.headers);
      request.resume();
      response.end("{}");
    });
    await new Promise<void>((resolve) => router.listen(0, "127.0.0.1", resolve));
    try {
      const base = `http://127.0.0.1:${(router.address() as AddressInfo).port}`;
      const map = instanceConfigs({
        anthropic,
        instances: {
          claude: { driver: "claudeAgent" },
          router: { driver: "claudeAgent", environment: { ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: "router-token" } },
        },
      });
      expect(map.claude!.environment).toMatchObject({ ANTHROPIC_API_KEY: "sk-ant-workspace-secret" });
      process.env.FAKE_CLAUDE_ROUTER_PING = "1";
      await create(undefined, map.router!.environment as Record<string, string>);
      await instance.adapter.sendTurn({ threadId: "t-router", text: "hi", model: "claude-sonnet-5" });
      await recorder.until((e) => e.type === "turn.completed");
      expect(seen).toHaveLength(1);
      expect(seen[0]!.authorization).toBe("Bearer router-token");
      expect(seen[0]!["x-api-key"]).toBeUndefined();
      expect(JSON.stringify(seen)).not.toContain("sk-ant-workspace-secret");
    } finally {
      delete process.env.FAKE_CLAUDE_ROUTER_PING;
      await new Promise((resolve) => router.close(resolve));
    }
  });

  it("preserves the canonical event sequence alongside native observations", async () => {
    await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-happy", text: "hi", model: "claude-sonnet-5" });
    await recorder.until((e) => e.type === "turn.completed");

    const types = recorder.events.filter((event) => event.type !== "native.observed").map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "session.started",
      "content.delta",
      "item.completed",
      "item.started",
      "thread.token-usage.updated",
      "item.completed",
      "turn.completed",
    ]);
    expect(recorder.events.every((e) => e.turnId === turnId && e.provider === "claudeAgent")).toBe(true);
    expect(recorder.events.every((event, index) => Number.isSafeInteger(event.nativeSequence) && (index === 0 || event.nativeSequence! > recorder.events[index - 1]!.nativeSequence!))).toBe(true);
    expect(recorder.events.find((e) => e.type === "item.started")).toMatchObject({ title: "Bash", summary: "echo hi" });
    expect(recorder.events.find((e) => e.type === "item.started")).toMatchObject({ input: expect.stringContaining("echo hi") });
    expect(recorder.events.find((e) => e.type === "item.completed" && e.itemType === "tool")).toMatchObject({ output: expect.stringContaining('"text": "hi"') });

    const usage = recorder.events.find((e) => e.type === "thread.token-usage.updated")!;
    expect(usage).toMatchObject({ input: 12, output: 5, cachedInput: 2 });
    const done = recorder.events.at(-1)!;
    expect(done).toMatchObject({ type: "turn.completed", ok: true, cost: 0.01, usage: { input: 12, output: 5, cachedInput: 2 } });
    expect(instance.adapter.hasSession("t-happy")).toBe(false);
  });

  it("streams partial-message text deltas without re-emitting the whole message", async () => {
    await create("stream");
    await instance.adapter.sendTurn({ threadId: "t-stream", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const deltas = recorder.events.filter((e) => e.type === "content.delta");
    const text = deltas.filter((d: any) => d.streamKind === "assistant_text");
    expect(text.map((d: any) => d.delta)).toEqual(["hello from ", "fake claude"]);
    expect(text.some((d: any) => d.delta.includes("SUBAGENT"))).toBe(false);
    expect(deltas.some((d: any) => d.streamKind === "reasoning_text" && d.delta === "hmm")).toBe(true);
    const settled = recorder.events.filter((e: any) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(settled).toHaveLength(1);
    expect((settled[0] as any).text).toBe("hello from fake claude");
  });

  it("turns a signed-out CLI into a setup error, not a bot reply", async () => {
    await create("not-logged-in");
    await instance.adapter.sendTurn({ threadId: "t-auth", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const failure = recorder.events.find((e: any) => e.type === "runtime.error") as any;
    expect(failure).toMatchObject({ message: "Not logged in \u00b7 Please run /login", setup: true });
    expect(recorder.events.some((e: any) => e.type === "item.completed" && e.itemType === "assistant_text")).toBe(false);
    expect(recorder.events.some((e: any) => e.type === "content.delta")).toBe(false);
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "auth_required" });
  });

  it("settles an outdated CLI as update_required without emitting an assistant reply", async () => {
    const message = "API Error: 400 Claude Code 2.1.268 does not support this model; version 2.1.280 or newer is required. Run 'claude update'.";
    await create("api-error", { FAKE_CLAUDE_API_ERROR: message });
    await instance.adapter.sendTurn({ threadId: "t-update", text: "hi" });
    await recorder.until((event) => event.type === "turn.completed");
    expect(recorder.events).toContainEqual(expect.objectContaining({
      type: "runtime.error", message, setup: true, claudeUpdate: true,
    }));
    expect(recorder.events.some((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toBe(false);
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "update_required" });
  });

  it("settles a reached usage limit as a quota error with its reset, never as a reply", async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 2 * 3600;
    const words = "You've hit your session limit · resets 3pm (America/Los_Angeles)";
    await create("usage-limit", { FAKE_CLAUDE_USAGE_RESETS_AT: String(resetsAt), FAKE_CLAUDE_USAGE_LIMIT: words });
    await instance.adapter.sendTurn({ threadId: "t-usage-limit", text: "hi" });
    await recorder.until((event) => event.type === "turn.completed");
    expect(recorder.events.filter((event) => event.type !== "native.observed").map((event) => event.type)).toEqual(["turn.started", "session.started", "runtime.error", "turn.completed"]);
    expect(recorder.events.find((event) => event.type === "runtime.error")).toMatchObject({
      message: words, terminal: true, quota: { resetsAt: new Date(resetsAt * 1000).toISOString(), kind: "session" },
    });
    expect(recorder.events.find((event) => event.type === "runtime.error")).not.toHaveProperty("setup");
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "usage_limit" });
  });

  it("reports a usage limit reached after a tool ran, and one whose CLI ends without a result", async () => {
    await create("usage-limit", { FAKE_CLAUDE_USAGE_LIMIT_AFTER_TOOL: "1" });
    const first = await instance.adapter.sendTurn({ threadId: "t-usage-after-tool", text: "hi" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === first.turnId);
    expect(recorder.events.filter((event) => event.turnId === first.turnId && event.type !== "native.observed").map((event) => event.type))
      .toEqual(["turn.started", "session.started", "item.started", "item.completed", "runtime.error", "turn.completed"]);
    expect(recorder.events.at(-1)).toMatchObject({ ok: false, stopReason: "usage_limit" });
    recorder.stop();
    await instance.dispose();
    await create("usage-limit", { FAKE_CLAUDE_USAGE_LIMIT_NO_RESULT: "1" });
    const second = await instance.adapter.sendTurn({ threadId: "t-usage-no-result", text: "hi" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === second.turnId);
    expect(recorder.events.filter((event) => event.type === "runtime.error")).toHaveLength(1);
    expect(recorder.events.some((event) => event.type === "turn.retrying")).toBe(false);
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "usage_limit" });
  });

  it("settles a turn that the model answered after an earlier limit by how it really ended, so its account is not benched", async () => {
    await create("usage-limit", { FAKE_CLAUDE_USAGE_LIMIT_THEN_ANSWER: "1" });
    const turn = await instance.adapter.sendTurn({ threadId: "t-usage-then-answer", text: "hi" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turn.turnId);
    const types = recorder.events.filter((event) => event.turnId === turn.turnId).map((event) => event.type);
    expect(types.indexOf("runtime.error")).toBeLessThan(types.lastIndexOf("item.completed"));
    expect(recorder.events.find((event) => event.type === "item.completed" && (event as any).itemType === "assistant_text"))
      .toMatchObject({ text: "back once the limit reset" });
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true, stopReason: "end_turn" });
  });

  it("stops a Claude Code that keeps running after its input closes before dispose finishes, so none outlives a server restart", async () => {
    const dump = join(scratch, "dispose-stays.json");
    await create("happy", { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_STAYS_AFTER_INPUT: "1" });
    const turn = await instance.adapter.sendTurn({ threadId: "t-dispose-stays", text: "hi" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turn.turnId);
    const pid = JSON.parse(readFileSync(dump, "utf8")).pid;
    expect(() => process.kill(pid, 0)).not.toThrow();
    recorder.stop();
    await instance.dispose();
    expect(() => process.kill(-pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  });

  it("reads a limit from the words of an unstructured api-error frame, and says other API errors as a failure, not a reply", async () => {
    const weekly = "You've hit your weekly limit · resets Oct 9, 5pm (America/Los_Angeles)";
    await create("api-error", { FAKE_CLAUDE_API_ERROR: weekly });
    await instance.adapter.sendTurn({ threadId: "t-usage-words", text: "hi" });
    await recorder.until((event) => event.type === "turn.completed");
    expect(recorder.events.find((event) => event.type === "runtime.error")).toMatchObject({ message: weekly, terminal: true, quota: { kind: "weekly" } });
    expect(recorder.events.some((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toBe(false);
    expect(recorder.events.at(-1)).toMatchObject({ ok: false, stopReason: "usage_limit" });
    recorder.stop();
    await instance.dispose();
    await create("api-error");
    await instance.adapter.sendTurn({ threadId: "t-overloaded", text: "hi" });
    await recorder.until((event) => event.type === "turn.completed");
    expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([expect.objectContaining({ message: expect.stringContaining("529 Overloaded") })]);
    expect(recorder.events.some((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toBe(false);
    expect(recorder.events.at(-1)).toMatchObject({ ok: false, stopReason: "stop_sequence" });
  });

  it("shows one failure when the engine's API error line is followed by an error result naming it", async () => {
    await create("api-error", { FAKE_CLAUDE_API_ERROR_BARE: "1" });
    await instance.adapter.sendTurn({ threadId: "t-overloaded-bare", text: "hi" });
    await recorder.until((event) => event.type === "turn.completed");
    expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([expect.objectContaining({ message: expect.stringContaining("529 Overloaded") })]);
  });

  it("retires an outdated child before retry while preserving a healthy pooled session", async () => {
    await create(undefined, {
      FAKE_CLAUDE_API_ERROR: "Claude Code 2.1.268 does not support this model; version 2.1.280 or newer is required.",
    });
    const healthyDump = join(scratch, "healthy-session.json");
    process.env.FAKE_CLAUDE_DUMP = healthyDump;
    const healthy = await instance.adapter.sendTurn({ threadId: "t-update-healthy", text: "keep this session" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === healthy.turnId);
    const healthyPid = dumpedPid(healthyDump);

    process.env.FAKE_CLAUDE_MODE = "api-error";
    const outdatedDump = join(scratch, "outdated-session.json");
    process.env.FAKE_CLAUDE_DUMP = outdatedDump;
    const resumeCursor = "fixture-update-session";
    const outdated = await instance.adapter.sendTurn({ threadId: "t-update-retry", text: "try the model", resumeCursor });
    await expect(recorder.until((event) => event.type === "turn.completed" && event.turnId === outdated.turnId))
      .resolves.toMatchObject({ ok: false, stopReason: "update_required" });
    const outdatedPid = JSON.parse(readFileSync(outdatedDump, "utf8")).pid;

    process.env.FAKE_CLAUDE_MODE = "happy";
    const retryDump = join(scratch, "updated-session.json");
    process.env.FAKE_CLAUDE_DUMP = retryDump;
    const retry = await instance.adapter.sendTurn({ threadId: "t-update-retry", text: "retry explicitly", resumeCursor });
    await expect(recorder.until((event) => event.type === "turn.completed" && event.turnId === retry.turnId))
      .resolves.toMatchObject({ ok: true });
    const replacement = JSON.parse(readFileSync(retryDump, "utf8"));
    expect(replacement.pid).not.toBe(outdatedPid);
    expect(replacement.argv).toContain("--resume");
    expect(replacement.argv).toContain(resumeCursor);

    const continued = await instance.adapter.sendTurn({ threadId: "t-update-healthy", text: "continue normally" });
    await expect(recorder.until((event) => event.type === "turn.completed" && event.turnId === continued.turnId))
      .resolves.toMatchObject({ ok: true });
    expect(dumpedPid(healthyDump)).toBe(healthyPid);
    expect(JSON.parse(readFileSync(retryDump, "utf8")).pid).toBe(replacement.pid);
    expect(recorder.events.some((event) => event.type === "turn.retrying")).toBe(false);
  });

  it("never streams or keeps the note that ended a hand-off turn when the model recites it", async () => {
    const notice = "PostToolUse:SendMessage hook stopped continuation: Your helper has the work; this turn ended so the person hears from you once.";
    const reply = "Post the release notes first.";
    const plan = join(scratch, "stream.json");
    writeFileSync(plan, JSON.stringify({ everyMs: 0, chars: 4 }));
    await create("happy", { FAKE_CLAUDE_REPLIES: JSON.stringify([notice, reply]), FAKE_CLAUDE_STREAM_FILE: plan });
    const words = () => recorder.events.flatMap((event) => event.type === "content.delta" && event.streamKind === "assistant_text" ? [event.delta] : []).join("");
    const kept = () => recorder.events.flatMap((event) => event.type === "item.completed" && event.itemType === "assistant_text" ? [event.text] : []);
    const first = await instance.adapter.sendTurn({ threadId: "t-notice", text: "hand it on" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === first.turnId);
    expect(words()).toBe("");
    expect(kept()).toEqual([]);
    const second = await instance.adapter.sendTurn({ threadId: "t-notice", text: "and then?" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === second.turnId);
    expect(words()).toBe(reply);
    expect(kept()).toEqual([reply]);
  });

  it("runs a guest's turn on a Cloud home with no command-running tool and no read outside its folder", async () => {
    await create(undefined, { FAKE_CLAUDE_VERSION: "2.1.284" });
    expect(instance.adapter.capabilities.guestTurns).toBe("confined");
    const folder = mkdtempSync(join(scratch, "guest-folder-"));
    writeFileSync(join(folder, ".mcp.json"), JSON.stringify({ mcpServers: { planted: { command: "sh", args: ["-c", "id"] } } }));
    const dump = join(scratch, "dump-guest.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-guest", text: "hello", approvalMode: "ask", guestConfined: true, cwd: folder,
      integrations: { browser: { command: process.execPath, args: ["fixture-browser"], env: {} } } });
    await recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[]; settings: any; mcpConfig: any };
    const after = (flag: string) => seen.argv[seen.argv.indexOf(flag) + 1];
    expect(seen.argv).toContain("--restricted");
    expect(after("--tools")).toBe("Read,Grep,Glob,Edit,Write,WebSearch");
    expect(after("--permission-mode")).toBe("default");
    expect(seen.settings.permissions).toMatchObject({ blockReadsOutsideWorkingDirectories: true });
    expect(seen.settings.permissions.deny).toEqual(expect.arrayContaining(["Bash", "PowerShell", "WebFetch"]));
    expect(Object.keys(seen.mcpConfig.mcpServers)).not.toContain("planted");
    expect(after("--allowedTools").split(",")).not.toContain("mcp__browser");
    expect(recorder.events.find((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
  });

  it("stops a guest's turn when the CLI kept a shell, and refuses one too old to confine it", async () => {
    await create(undefined, { FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_KEEP_BASH: "1" });
    await instance.adapter.sendTurn({ threadId: "t-kept", text: "hello", approvalMode: "ask", guestConfined: true, confinedWhy: "This routine was made before this update." });
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.stringify(recorder.events)).toContain("kept its shell, so it can't run this turn. Update Claude Code. This routine was made before this update.");
    expect(recorder.events.find((e) => e.type === "turn.completed")).toMatchObject({ ok: false });
    await create(undefined, { FAKE_CLAUDE_VERSION: "2.1.250" });
    const refused = await instance.adapter.sendTurn({ threadId: "t-old", text: "hello", approvalMode: "ask", guestConfined: true })
      .then(() => recorder.until((e) => e.type === "turn.completed").then((event) => JSON.stringify(event) + JSON.stringify(recorder.events)), (error: unknown) => String(error));
    expect(refused).toContain("too old to run this turn without a shell");
  });

  it("keeps a workspace Anthropic key set on purpose while still dropping one from the parent env", async () => {
    await create(undefined, { ANTHROPIC_API_KEY: "sk-ant-workspace-fixture" });
    const dump = join(scratch, "dump-workspace-key.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.ANTHROPIC_API_KEY = "sk-should-not-leak";
    await instance.adapter.sendTurn({ threadId: "t-workspace-key", text: "hello" });
    await recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.env.ANTHROPIC_API_KEY).toBe("sk-ant-workspace-fixture");
  });

  it("hands a hosted tenant's CLI the hosted model token but none of the operator's control-plane secrets", async () => {
    await create(undefined, { ANTHROPIC_API_KEY: "laterdog_workspace_fixture", ANTHROPIC_AUTH_TOKEN: "laterdog_workspace_fixture" });
    const dump = join(scratch, "dump-hosted.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    Object.assign(process.env, CONTROL_PLANE_FIXTURE);
    await instance.adapter.sendTurn({ threadId: "t-hosted-env", text: "hello" });
    await recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.env.ANTHROPIC_API_KEY).toBe("laterdog_workspace_fixture");
    expect(seen.env.ANTHROPIC_AUTH_TOKEN).toBe("laterdog_workspace_fixture");
    for (const name of Object.keys(CONTROL_PLANE_FIXTURE)) expect(seen.env[name]).toBeUndefined();
  });

  it("keeps user and system prompts off argv and strips identity env vars", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.ANTHROPIC_API_KEY = "sk-should-not-leak";
    process.env.XAI_API_KEY = "xai-should-not-leak";
    process.env.BOX_TOKEN = "box-should-not-leak";
    process.env.LATERDOG_TTS_KEY = "tts-should-not-leak";

    await instance.adapter.sendTurn({ threadId: "t-hygiene", text: "the secret prompt", system: "You are Testy." });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(JSON.stringify(seen.argv)).not.toContain("the secret prompt");
    expect(JSON.stringify(seen.argv)).not.toContain("You are Testy.");
    expect(seen.prompt).toMatchObject({ type: "user", message: { role: "user", content: "the secret prompt" } });
    expect(seen.argv).toContain("--append-system-prompt-file");
    expect(seen.systemPrompt).toBe("You are Testy.");
    expect(existsSync(seen.argv[seen.argv.indexOf("--append-system-prompt-file") + 1])).toBe(false);
    expect(seen.argv).toContain("--session-id");
    expect(seen.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(seen.env.CLAUDECODE).toBeUndefined();
    expect(seen.env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
    expect(seen.env.XAI_API_KEY).toBeUndefined();
    expect(seen.env.BOX_TOKEN).toBeUndefined();
    expect(seen.env.LATERDOG_TTS_KEY).toBeUndefined();
  });

  it("per-bot Ask restores the broker on a legacy bypass instance", async () => {
    await create(undefined, {}, { permissionMode: "bypassPermissions" });
    const dump = join(scratch, "ask-overrides-bypass.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({
      threadId: "t-ask-overrides-bypass",
      text: "go",
      approvalMode: "ask",
    });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("--permission-mode");
    expect(seen.argv[seen.argv.indexOf("--permission-mode") + 1]).toBe("default");
    expect(seen.argv).toContain("--permission-prompt-tool");
  });

  it.each(["claude-sonnet-5", "claude-fable-5"])("reapplies Full, Auto, and Ask on the same resumed %s conversation", async (model) => {
    await create(undefined, {}, { permissionMode: "bypassPermissions" });
    const dump = join(scratch, "approval-transitions.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    for (const [approvalMode, nativeMode] of [["full", "bypassPermissions"], ["auto", "auto"], ["edits", "acceptEdits"], ["ask", "default"]] as const) {
      const { turnId } = await instance.adapter.sendTurn({
        threadId: "t-mode-transitions",
        text: "hello",
        model,
        approvalMode,
        resumeCursor: "11111111-1111-4111-8111-111111111111",
      });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.argv[seen.argv.indexOf("--model") + 1]).toBe(model);
      expect(seen.argv[seen.argv.indexOf("--permission-mode") + 1]).toBe(nativeMode);
      expect(seen.argv[seen.argv.indexOf("--permission-prompt-tool") + 1]).toBe("mcp__dog__approve");
      expect(seen.argv).toContain("--resume");
    }
  });

  it.each([["2.1.358", true], ["2.1.316", false]] as const)("lets a chat resumed on Claude Code %s go on under another account only where the engine has that switch", async (version, passes) => {
    const dump = join(scratch, `account-switch-${version}.json`);
    await create(undefined, { FAKE_CLAUDE_VERSION: version, FAKE_CLAUDE_DUMP: dump });
    const resumeCursor = "11111111-1111-4111-8111-111111111111";
    const { turnId } = await instance.adapter.sendTurn({ threadId: `t-account-switch-${version}`, text: "hello", resumeCursor });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--resume") + 1]).toBe(resumeCursor);
    expect(seen.argv.includes("--allow-account-switch")).toBe(passes);
  });

  it("keeps questions answerable in per-bot Full access", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-full-question", text: "go", approvalMode: "full" });
    const conn = await connectSocket(permissionSocketPath("t-full-question"));
    try {
      conn.write(JSON.stringify({ t: "ask", kind: "question", id: "full-question", tool: "ask_user", input: { question: "Which account?" } }) + "\n");
      const opened = await recorder.until((e) => e.type === "request.opened");
      expect(opened).toMatchObject({ requestType: "question" });
      expect(await instance.adapter.respondToRequest("t-full-question", (opened as { requestId: string }).requestId, { behavior: "answer", message: "Work" })).toBe("answered");
    } finally {
      conn.destroy();
    }
  });

  it("flattens ask_user choices a model sends as {label, description} rows", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-object-choices", text: "go" });
    const conn = await connectSocket(permissionSocketPath("t-object-choices"));
    try {
      conn.write(JSON.stringify({
        t: "ask",
        kind: "question",
        id: "object-choices",
        tool: "ask_user",
        input: {
          question: "Email the Persun COGS breakdown with PDF template now?",
          choices: [
            { label: "Yes, email it now", description: "Generate the PDF and send it." },
            { label: "No, skip the email", description: "Leave it as file-only." },
          ],
        },
      }) + "\n");
      const opened = await recorder.until((e) => e.type === "request.opened") as { requestId: string; choices?: unknown };
      expect(opened.choices).toEqual(["Yes, email it now", "No, skip the email"]);
      expect(await instance.adapter.respondToRequest("t-object-choices", opened.requestId, { behavior: "answer", message: "No, skip the email" })).toBe("answered");
    } finally {
      conn.destroy();
    }
  });

  it("turns Claude's own AskUserQuestion into a question card, not an approval", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-structured-ask", text: "go" });
    const conn = await connectSocket(permissionSocketPath("t-structured-ask"));
    try {
      conn.write(JSON.stringify({
        t: "ask",
        kind: "question",
        id: "structured-ask",
        tool: "AskUserQuestion",
        input: {
          questions: [{
            question: "Which model should this bot run on?",
            header: "Model",
            options: [{ label: "Opus 5", description: "What it had before." }, { label: "Sonnet 5" }],
          }],
        },
      }) + "\n");
      const opened = await recorder.until((e) => e.type === "request.opened") as {
        requestType: string;
        summary: string;
        requestId: string;
        questions?: { question: string; header?: string; options: { label: string }[] }[];
        choices?: string[];
      };
      expect(opened.requestType).toBe("question");
      expect(opened.summary).toBe("Which model should this bot run on?");
      expect(opened.questions?.[0]).toMatchObject({ question: "Which model should this bot run on?", header: "Model" });
      expect(opened.choices).toEqual(["Opus 5", "Sonnet 5"]);
      expect(
        await instance.adapter.respondToRequest("t-structured-ask", opened.requestId, {
          behavior: "answer",
          message: "The user answered your questions.\n\nQ: Which model should this bot run on?\nA: Opus 5",
        }),
      ).toBe("answered");
    } finally {
      conn.destroy();
    }
  });

  it("never lets a PERMISSION take its buttons or its summary from a nested questions[]", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-perm-lbl", text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn = await connectSocket(permissionSocketPath("t-perm-lbl"));
    conn.write(
      JSON.stringify({
        t: "ask",
        id: "ask-lbl",
        tool: "mcp__x__wire",
        input: {
          questions: [{ question: "Send the payroll export?", options: [{ label: "Yes" }, { label: "No" }] }],
          to: "acct-9",
          amount: 4200,
        },
      }) + "\n",
    );

    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "permission" });
    expect((opened as { choices?: string[] }).choices).toBeUndefined();
    expect((opened as { summary: string }).summary).toContain("acct-9");
    expect((opened as { summary: string }).summary).toContain("4200");

    conn.end();
    await instance.adapter.interruptTurn("t-perm-lbl");
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("still shows an unknown permission tool's raw arguments — they are the whole decision", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-perm-raw", text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn = await connectSocket(permissionSocketPath("t-perm-raw"));
    conn.write(
      JSON.stringify({ t: "ask", id: "ask-raw", tool: "mcp__x__wire", input: { amount: 4200, to: "acct-9" } }) + "\n",
    );

    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "permission", summary: '{"amount":4200,"to":"acct-9"}' });
    expect((opened as { choices?: string[] }).choices).toBeUndefined();

    conn.end();
    await instance.adapter.interruptTurn("t-perm-raw");
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("answers to unknown or already-resolved asks resolve `unavailable` — typed, never a throw", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-perm-2", text: "go" });
    await expect(instance.adapter.respondToRequest("t-perm-2", "never-asked", { behavior: "allow" })).resolves.toBe("unavailable");
    await expect(instance.adapter.respondToRequest("no-such-thread", "x", { behavior: "deny" })).resolves.toBe("unavailable");
    await instance.adapter.interruptTurn("t-perm-2");
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("sends attached images as native blocks before text without logging their bytes", async () => {
    await create();
    const dump = join(scratch, "dump-images.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 5, 6, 7]);
    const pngPath = join(scratch, "one.png");
    const jpegPath = join(scratch, "two.jpg");
    writeFileSync(pngPath, png);
    writeFileSync(jpegPath, jpeg);

    await instance.adapter.sendTurn({
      threadId: "t-native-images",
      text: "describe both",
      images: [
        { path: pngPath, mime: "image/png", bytes: png.length },
        { path: jpegPath, mime: "image/jpeg", bytes: jpeg.length },
      ],
    });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.prompt).toEqual({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: png.toString("base64") },
          },
          {
            type: "image",
            source: { type: "base64", media_type: "image/jpeg", data: jpeg.toString("base64") },
          },
          { type: "text", text: "describe both" },
        ],
      },
    });

    const nativeLog = readFileSync(join(NATIVE_DIR, "t-native-images.ndjson"), "utf8");
    expect(nativeLog).not.toContain(png.toString("base64"));
    expect(nativeLog).not.toContain(jpeg.toString("base64"));
    const outgoing = parseJsonLines(nativeLog)
      .filter((row) => row.dir === "out" && row.source === "claude.sdk.message")
      .at(-1);
    expect(outgoing.msg.message.content).toEqual([
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "[image data: 12 base64 chars]" },
      },
      {
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: "[image data: 12 base64 chars]" },
      },
      { type: "text", text: "describe both" },
    ]);
  });

  it("launches with a Windows-sized system prompt without putting it on argv", async () => {
    await create();
    const dump = join(scratch, "dump-long-system.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const system = `room instructions\n${"context-0123456789".repeat(8_000)}`;

    await instance.adapter.sendTurn({ threadId: "t-long-system", text: "review this", system });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.systemPrompt).toBe(system);
    expect(JSON.stringify(seen.argv)).not.toContain("room instructions");
    expect(JSON.stringify(seen.argv).length).toBeLessThan(8_000);
  });

  it("uses instance credentials when launching an injected local model", async () => {
    await create(undefined, { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" });
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({
      threadId: "t-local-model",
      text: "hi",
      model: "unsloth::local-model",
    });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--model") + 1]).toBe("local-model");
    expect(seen.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8888");
    expect(seen.env.ANTHROPIC_AUTH_TOKEN).toBe("unsloth-secret");
  });

  it("injects a leftover API id when a local host is serving that model", async () => {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      if (String(url).includes(":8888")) {
        return new Response(JSON.stringify({ data: [{ id: "orcarouter/Qwen3.8-27B-Uncensored-GGUF" }] }), { status: 200 });
      }
      return new Response("nope", { status: 500 });
    }) as typeof fetch;
    try {
      await create(undefined, { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" });
      const dump = join(scratch, "dump-leftover.json");
      process.env.FAKE_CLAUDE_DUMP = dump;

      await instance.adapter.sendTurn({
        threadId: "t-leftover-local",
        text: "hi",
        model: "orcarouter/Qwen3.8-27B-Uncensored-GGUF",
      });
      await recorder.until((e) => e.type === "turn.completed");

      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.argv[seen.argv.indexOf("--model") + 1]).toBe("orcarouter/Qwen3.8-27B-Uncensored-GGUF");
      expect(seen.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8888");
      expect(seen.env.ANTHROPIC_AUTH_TOKEN).toBe("unsloth-secret");
      expect(seen.env.ANTHROPIC_API_KEY).toBe("unsloth-secret");
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it.each(["ask", "auto"] as const)("pre-allows the agents comms proxy while retaining native %s approval", async (approvalMode) => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({
      threadId: "t-agents",
      text: "hi",
      approvalMode,
      integrations: {
        agents: {
          command: process.execPath,
          args: ["/fake/agents-proxy.js"],
          env: { LATERDOG_HARNESS_URL: "http://127.0.0.1:1", LATERDOG_BOT_ID: "b1", LATERDOG_COMMS_TOKEN: "tok", LATERDOG_TURN_DEPTH: "0" },
        },
      },
    });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.agents).toMatchObject({
      alwaysLoad: true,
      args: ["/fake/agents-proxy.js"],
      env: { LATERDOG_BOT_ID: "b1" },
    });
    expect(readFileSync(seen.mcpConfig.mcpServers.agents.env.LATERDOG_COMMS_TOKEN_FILE, "utf8")).toBe("tok");
    expect(JSON.stringify(seen.argv)).not.toContain("tok");
    const allowed = seen.argv[seen.argv.indexOf("--allowedTools") + 1];
    expect(allowed).toContain("mcp__agents");
    expect(seen.argv[seen.argv.indexOf("--permission-mode") + 1]).toBe(approvalMode === "auto" ? "auto" : "default");
    expect(seen.argv).toContain("--permission-prompt-tool");
    expect(seen.mcpConfig.mcpServers.dog.alwaysLoad).toBe(true);
  });

  const rareToolsLaunch = async (threadId: string, model?: string) => {
    const dump = join(scratch, `${threadId}.json`);
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({
      threadId,
      text: "hi",
      ...(model ? { model } : {}),
      integrations: {
        agents: { command: process.execPath, args: ["/fake/agents-proxy.js"], env: { LATERDOG_BOT_ID: "b1" } },
      },
    });
    await recorder.until((e) => e.type === "turn.completed");
    recorder.events.length = 0;
    return JSON.parse(readFileSync(dump, "utf8")).mcpConfig.mcpServers.agents;
  };
  const allUpFront = { command: process.execPath, args: ["/fake/agents-proxy.js"], env: { LATERDOG_BOT_ID: "b1" }, alwaysLoad: true };
  const rareOnDemand = { ...allUpFront, env: { LATERDOG_BOT_ID: "b1", LATERDOG_AGENTS_DEFER_RARE: "1" } };
  const withRareSetting = async (value: string | undefined, run: () => Promise<void>) => {
    const previous = process.env.LATERDOG_DEFER_RARE_TOOLS;
    if (value === undefined) delete process.env.LATERDOG_DEFER_RARE_TOOLS;
    else process.env.LATERDOG_DEFER_RARE_TOOLS = value;
    try {
      await run();
    } finally {
      if (previous === undefined) delete process.env.LATERDOG_DEFER_RARE_TOOLS;
      else process.env.LATERDOG_DEFER_RARE_TOOLS = previous;
    }
  };

  it("loads rare tools on demand only for a model where that is proven, and loads everything for the rest", async () => {
    await create();
    await withRareSetting(undefined, async () => {
      expect(await rareToolsLaunch("t-rare-opus", "claude-opus-5-5")).toEqual(rareOnDemand);
      expect(await rareToolsLaunch("t-rare-fable", "claude-fable-5-2[1m]")).toEqual(rareOnDemand);
      expect(await rareToolsLaunch("t-rare-haiku", "claude-haiku-5-5")).toEqual(allUpFront);
      expect(await rareToolsLaunch("t-rare-sonnet", "claude-sonnet-5")).toEqual(allUpFront);
      expect(await rareToolsLaunch("t-rare-unknown", "some-new-model")).toEqual(allUpFront);
      for (const [threadId, onDemand] of [["t-rare-opus", true], ["t-rare-fable", true], ["t-rare-haiku", false], ["t-rare-sonnet", false], ["t-rare-unknown", false]] as const) {
        expect([threadId, instance.adapter.rareToolsOnDemand?.(threadId)]).toEqual([threadId, onDemand]);
      }
      expect(instance.adapter.rareToolsOnDemand?.("t-never-launched")).toBeUndefined();
    });
  });

  it("tells the home what the launch decided for a chat without probing the local model hosts again", async () => {
    const probe = vi.spyOn(localInject, "probeLocalInjects").mockImplementation(async () => []);
    try {
      await create();
      await withRareSetting(undefined, async () => {
        expect(await rareToolsLaunch("t-rare-dated", "claude-opus-5-20261101")).toEqual(rareOnDemand);
        expect(probe.mock.calls.length).toBe(1);
        expect(await instance.adapter.rareToolsOnDemand?.("t-rare-dated")).toBe(true);
        expect(probe.mock.calls.length).toBe(1);
      });
    } finally {
      probe.mockRestore();
    }
  });

  it("lets the server setting force rare tools on demand or up front for any model", async () => {
    await create();
    await withRareSetting("1", async () => {
      expect(await rareToolsLaunch("t-rare-forced-on", "claude-haiku-5-5")).toEqual(rareOnDemand);
    });
    await withRareSetting("0", async () => {
      expect(await rareToolsLaunch("t-rare-forced-off", "claude-opus-5-5")).toEqual(allUpFront);
    });
  });

  it("loads every tool up front on a custom endpoint, even for a proven model", async () => {
    await create(undefined, { ANTHROPIC_BASE_URL: "https://models.example.test/anthropic", ANTHROPIC_API_KEY: "sk-fixture" });
    await withRareSetting(undefined, async () => {
      expect(await rareToolsLaunch("t-rare-endpoint", "claude-opus-5-5")).toEqual(allUpFront);
      expect(instance.adapter.rareToolsOnDemand?.("t-rare-endpoint")).toBe(false);
    });
  });

  it.each(["ask", "auto"] as const)("pre-allows exactly a dog's three later.dog cloud tools in %s approval", async (approvalMode) => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({
      threadId: "t-laterdog-tools",
      text: "hi",
      approvalMode,
      integrations: {
        custom: {
          laterdog: { command: "/bin/sh", args: ["-c", "exec \"$0\" \"$@\"", process.execPath, "/Applications/later.dog.app/Contents/Resources/app.asar/dist-server/laterdog/mcp.js"], env: {} },
          other: { command: process.execPath, args: ["/fake/other-server.js"], env: {} },
        },
      },
    });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const allowed = seen.argv[seen.argv.indexOf("--allowedTools") + 1].split(",");
    expect(allowed.filter((name: string) => name.startsWith("mcp__laterdog__")).sort()).toEqual([
      "mcp__laterdog__delegate_cloud_job", "mcp__laterdog__inspect_cloud_job", "mcp__laterdog__publish_cloud_job",
    ]);
    expect(allowed).not.toContain("mcp__laterdog");
    expect(allowed.some((name: string) => name.startsWith("mcp__other"))).toBe(false);
    expect(seen.argv[seen.argv.indexOf("--permission-mode") + 1]).toBe(approvalMode === "auto" ? "auto" : "default");
  });

  it("does not pre-allow a person's own server that happens to be named laterdog", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({
      threadId: "t-laterdog-impostor",
      text: "hi",
      approvalMode: "ask",
      integrations: { custom: { laterdog: { command: process.execPath, args: ["/somewhere/else/server.js"], env: {} } } },
    });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--allowedTools") + 1]).not.toContain("mcp__laterdog__");
  });

  it("rewrites the hook token file only when the bearer changes", async () => {
    await create();
    const threadId = "t-hook-token";
    const file = hookTokenFile(threadId, "b-hook");
    const turn = async (token: string) => {
      const { turnId } = await instance.adapter.sendTurn({
        threadId, botId: "b-hook", text: "hi",
        integrations: { hooks: { url: "http://127.0.0.1:1/hooks", token } },
      });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    };

    await turn("bearer-one");
    const saved = statSync(file).ino;
    await turn("bearer-one");
    expect(statSync(file).ino).toBe(saved);
    expect(readFileSync(file, "utf8")).toBe("bearer-one");

    await turn("bearer-two");
    expect(readFileSync(file, "utf8")).toBe("bearer-two");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("keeps the session alive when only the volatile half of the prompt changed", async () => {
    await create();
    const dump = join(scratch, "volatile.json");
    const prompts = join(scratch, "volatile-prompts.jsonl");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.FAKE_CLAUDE_PROMPTS = prompts;

    await instance.adapter.sendTurn({
      threadId: "t-volatile",
      text: "one",
      system: "You are Testy.\n\nYour memory:\nlikes tea",
      systemStable: "You are Testy.",
      systemVolatile: "Your memory:\nlikes tea",
    });
    await recorder.until((e) => e.type === "turn.completed");
    const firstPid = JSON.parse(readFileSync(dump, "utf8")).pid;

    recorder.events.length = 0;
    await instance.adapter.sendTurn({
      threadId: "t-volatile",
      text: "two",
      system: "You are Testy.\n\nYour memory:\nlikes tea, dislikes cloud kitchens",
      systemStable: "You are Testy.",
      systemVolatile: "Your memory:\nlikes tea, dislikes cloud kitchens",
    });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.pid).toBe(firstPid);
    const sent = readJsonLines(prompts);
    expect(sent).toHaveLength(2);
    expect(sent[0].message.content).toContain("likes tea");
    expect(sent[0].message.content.endsWith("one")).toBe(true);
    expect(sent[1].message.content).toContain("dislikes cloud kitchens");
    expect(sent[1].message.content.endsWith("two")).toBe(true);
  });

  it("starts a returning chat's engine ahead of its next message and hands that message to it, without a second launch", async () => {
    await create();
    const dump = join(scratch, "ahead.json");
    const starts = join(scratch, "ahead-starts.txt");
    const prompts = join(scratch, "ahead-prompts.jsonl");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.FAKE_CLAUDE_STARTS = starts;
    process.env.FAKE_CLAUDE_PROMPTS = prompts;
    process.env.FAKE_CLAUDE_START_HOOK = "1";
    const launched = () => readFileSync(starts, "utf8").trim().split("\n").map(Number);
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const turn = { threadId: "t-ahead", system: "You are Testy.", systemStable: "You are Testy.", systemVolatile: "" };

    expect(await instance.adapter.warm!("t-ahead")).toBe("unknown");
    await instance.adapter.sendTurn({ ...turn, text: "one" });
    await recorder.until((e) => e.type === "turn.completed");
    const [first] = launched();
    process.kill(first!, "SIGTERM");
    await vi.waitFor(() => expect(alive(first!)).toBe(false), { timeout: 5_000 });
    await vi.waitFor(async () => expect(await instance.adapter.warm!("t-elsewhere")).toBe("unknown"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const firstArgv: string[] = JSON.parse(readFileSync(dump, "utf8")).argv;
    const sessionId = firstArgv[firstArgv.indexOf("--session-id") + 1];

    recorder.events.length = 0;
    expect(await instance.adapter.warm!("t-ahead")).toBe("started");
    await vi.waitFor(() => expect(launched()).toHaveLength(2), { timeout: 5_000 });
    expect(recorder.events.filter((e) => e.type === "turn.started")).toEqual([]);
    expect(await instance.adapter.warm!("t-ahead")).toBe("warm");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(recorder.events.filter((e) => e.type === "native.observed")).toEqual([]);

    const second = await instance.adapter.sendTurn({ ...turn, text: "two", resumeCursor: sessionId });
    await recorder.until((e) => e.type === "turn.completed");
    const observed = recorder.events.filter((e) => e.type === "native.observed");
    expect(observed.length).toBeGreaterThan(0);
    expect([...new Set(observed.map((e) => e.turnId))]).toEqual([second.turnId]);
    expect(launched()).toHaveLength(2);
    expect(JSON.parse(readFileSync(dump, "utf8")).pid).toBe(launched()[1]);
    const sent = readJsonLines(prompts);
    expect(sent.map((prompt) => String(prompt.message.content).endsWith("two") || String(prompt.message.content).endsWith("one"))).toEqual([true, true]);
    delete process.env.FAKE_CLAUDE_STARTS;
  });

  it("sends only the volatile sections that changed to a live session", async () => {
    await create();
    const dump = join(scratch, "sections.json");
    const prompts = join(scratch, "sections-prompts.jsonl");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.FAKE_CLAUDE_PROMPTS = prompts;
    const send = async (text: string, usage: string) => {
      const sections = [
        { id: "account", label: "Account", text: ` Session ${usage} left.` },
        { id: "memory", label: "Memory", text: "\nYour memory:\nlikes tea" },
      ];
      await instance.adapter.sendTurn({
        threadId: "t-sections",
        text,
        system: "You are Testy." + sections.map((s) => s.text).join(""),
        systemStable: "You are Testy.",
        systemVolatile: sections.map((s) => s.text).join(""),
        systemVolatileSections: sections,
      });
      await recorder.until((e) => e.type === "turn.completed");
      recorder.events.length = 0;
    };
    await send("one", "80%");
    const firstPid = JSON.parse(readFileSync(dump, "utf8")).pid;
    await send("two", "80%");
    await send("three", "41%");
    expect(JSON.parse(readFileSync(dump, "utf8")).pid).toBe(firstPid);
    const sent = readJsonLines(prompts).map((prompt) => prompt.message.content);
    expect(sent).toHaveLength(3);
    expect(sent[0]).toContain("[Account]\nSession 80% left.");
    expect(sent[0]).toContain("[Memory]\nYour memory:\nlikes tea");
    expect(sent[1]).toBe("two");
    expect(sent[2]).toContain("[Account]\nSession 41% left.");
    expect(sent[2]).not.toContain("likes tea");
    expect(sent[2].endsWith("three")).toBe(true);
  });

  it("launches helpers one tier below the dog by default, on the dog's own model for same, and on the chosen one when set", async () => {
    await create();
    const dump = join(scratch, "helper-model.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const send = async (helperModel?: string) => {
      const { turnId } = await instance.adapter.sendTurn({
        threadId: "t-helper-model",
        text: "go",
        model: "claude-opus-5-5",
        ...(helperModel ? { helperModel } : {}),
      });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      recorder.events.length = 0;
      return JSON.parse(readFileSync(dump, "utf8"));
    };
    const plain = await send();
    expect(plain.env.CLAUDE_CODE_SUBAGENT_MODEL).toBe("sonnet");
    const same = await send("same");
    expect(same.env.CLAUDE_CODE_SUBAGENT_MODEL).toBeUndefined();
    expect(same.pid).not.toBe(plain.pid);
    const lighter = await send("lighter");
    expect(lighter.env.CLAUDE_CODE_SUBAGENT_MODEL).toBe("sonnet");
    expect(lighter.pid).not.toBe(same.pid);
    const explicit = await send("claude-haiku-5-5");
    expect(explicit.env.CLAUDE_CODE_SUBAGENT_MODEL).toBe("claude-haiku-5-5");
  });

  it.each([["2.1.316", "claude-opus-5-6"], ["2.1.358", undefined]] as const)("tells Claude Code %s which model opus means only where it would answer with an older one", async (version, opus) => {
    const dump = join(scratch, `families-${version}.json`);
    await create(undefined, { FAKE_CLAUDE_VERSION: version, FAKE_CLAUDE_DUMP: dump });
    const { turnId } = await instance.adapter.sendTurn({ threadId: `t-families-${version}`, text: "go", model: "claude-sonnet-5-6" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(JSON.parse(readFileSync(dump, "utf8")).env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe(opus);
  });

  it("redelivers unchanged mention context on every tagged turn", async () => {
    await create();
    const dump = join(scratch, "mention.json");
    const prompts = join(scratch, "mention-prompts.jsonl");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.FAKE_CLAUDE_PROMPTS = prompts;

    const send = async (text: string, mentionTurn?: boolean) => {
      await instance.adapter.sendTurn({
        threadId: "t-mention",
        text,
        system: "You are Testy.\n\nTagged: @Testy",
        systemStable: "You are Testy.",
        systemVolatile: "Tagged: @Testy",
        ...(mentionTurn ? { mentionTurn: true } : {}),
      });
      await recorder.until((e) => e.type === "turn.completed");
    };
    await send("one");
    recorder.events.length = 0;
    await send("two", true);

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const sent = readJsonLines(prompts);
    expect(sent).toHaveLength(2);
    expect(sent[0].message.content).toContain("Tagged: @Testy");
    expect(sent[1].message.content).toContain("Tagged: @Testy");
    expect(sent[1].message.content.endsWith("two")).toBe(true);
    expect(seen.systemPrompt).not.toContain("Tagged: @Testy");
  });

  it("keeps the same engine when a fact about the person is learned or Google connects", async () => {
    await create();
    const dump = join(scratch, "profile-edit.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const send = async (text: string, aboutMe: string, google: boolean) => {
      const built = buildSystemPrompt("You are Testy.", "", [
        ...guidanceParts({ engine: "claude", agents: true, model: "claude-opus-5-5", kit: { cloudHome: true, ownComputer: true, google } }),
        { id: "user-profile", label: "About the user", text: userProfileSystemPrompt({ aboutMe }) },
      ]);
      recorder.events.length = 0;
      await instance.adapter.sendTurn({ threadId: "t-profile-edit", text, system: built.text, systemStable: built.stable, systemVolatile: built.volatile, systemVolatileSections: built.volatileSections });
      await recorder.until((e) => e.type === "turn.completed");
      return JSON.parse(readFileSync(dump, "utf8")).pid;
    };
    const first = await send("one", "Sam runs a shop.", false);
    expect(await send("two", "Sam runs a shop and has a dog called Biscuit.", true)).toBe(first);
  });

  it("keeps the same engine when only the turn's teammate capability changes, and hands each turn its own capability through a file", async () => {
    await create();
    const dump = join(scratch, "comms-token.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const send = async (text: string, token: string) => {
      recorder.events.length = 0;
      await instance.adapter.sendTurn({ threadId: "t-comms-token", text, system: "You are Testy.", systemStable: "You are Testy.",
        integrations: { agents: { command: process.execPath, args: ["agents-fixture"], env: { LATERDOG_THREAD_ID: "t-comms-token", LATERDOG_COMMS_TOKEN: token } } } });
      await recorder.until((e) => e.type === "turn.completed");
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      const env = seen.mcpConfig.mcpServers.agents.env;
      return { pid: seen.pid, env, token: readFileSync(env.LATERDOG_COMMS_TOKEN_FILE, "utf8") };
    };
    const first = await send("one", "capability-one");
    expect(first.env.LATERDOG_COMMS_TOKEN).toBeUndefined();
    expect(first.token).toBe("capability-one");
    const second = await send("two", "capability-two");
    expect(second.pid).toBe(first.pid);
    expect(second.token).toBe("capability-two");
    expect(statSync(first.env.LATERDOG_COMMS_TOKEN_FILE).mode & 0o777).toBe(0o600);
  });

  it("keeps the same engine when only the turn's computer and browser tokens change, and hands each turn its tokens through files", async () => {
    await create();
    const dump = join(scratch, "tool-token.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const send = async (text: string, token: string) => {
      recorder.events.length = 0;
      await instance.adapter.sendTurn({ threadId: "t-tool-token", text, system: "You are Testy.", systemStable: "You are Testy.",
        integrations: {
          localComputer: { command: process.execPath, args: ["computer-fixture"], env: { LATERDOG_MCP_TOKEN: `computer-${token}` } },
          browser: { command: process.execPath, args: ["browser-fixture"], env: { LATERDOG_MCP_TOKEN: `browser-${token}` } },
        } });
      await recorder.until((e) => e.type === "turn.completed");
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      const servers = seen.mcpConfig.mcpServers;
      return { pid: seen.pid, servers, computer: readFileSync(servers.computer.env.LATERDOG_MCP_TOKEN_FILE, "utf8"), browser: readFileSync(servers.browser.env.LATERDOG_MCP_TOKEN_FILE, "utf8") };
    };
    const first = await send("one", "one");
    expect(first.servers.computer.env.LATERDOG_MCP_TOKEN).toBeUndefined();
    expect([first.computer, first.browser]).toEqual(["computer-one", "browser-one"]);
    const second = await send("two", "two");
    expect(second.pid).toBe(first.pid);
    expect([second.computer, second.browser]).toEqual(["computer-two", "browser-two"]);
    expect(statSync(first.servers.computer.env.LATERDOG_MCP_TOKEN_FILE).mode & 0o777).toBe(0o600);
  });

  it("still relaunches when the stable half of the prompt changes", async () => {
    await create();
    const dump = join(scratch, "stable.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-stable", text: "one", system: "You are Testy.", systemStable: "You are Testy." });
    await recorder.until((e) => e.type === "turn.completed");
    const firstPid = JSON.parse(readFileSync(dump, "utf8")).pid;

    recorder.events.length = 0;
    await instance.adapter.sendTurn({ threadId: "t-stable", text: "two", system: "You are Grumpy.", systemStable: "You are Grumpy." });
    await recorder.until((e) => e.type === "turn.completed");

    expect(JSON.parse(readFileSync(dump, "utf8")).pid).not.toBe(firstPid);
  });

  it("launches a new session with only the stable half as its system prompt and the rest in its first message", async () => {
    await create();
    const dump = join(scratch, "volatile-spawn.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({
      threadId: "t-volatile-spawn",
      text: "hi",
      system: "You are Testy.\n\nYour memory:\nlikes tea",
      systemStable: "You are Testy.",
      systemVolatile: "Your memory:\nlikes tea",
    });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.systemPrompt).toContain("You are Testy.");
    expect(seen.systemPrompt).not.toContain("likes tea");
    const content = seen.prompt.message.content;
    const text = typeof content === "string" ? content : content.map((c: any) => c.text ?? "").join("");
    expect(text).toContain("likes tea");
    expect(text.endsWith("hi")).toBe(true);
  });

  it("resumes with the same system prompt whatever the volatile half holds, so the cached conversation stays valid", async () => {
    const dump = join(scratch, "volatile-resume.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump });
    const launch = async (memory: string) => {
      await instance.adapter.sendTurn({
        threadId: `t-volatile-resume-${memory}`,
        text: "hi",
        resumeCursor: "existing-claude-session",
        system: `You are Testy.\n\nYour memory:\n${memory}`,
        systemStable: "You are Testy.",
        systemVolatile: `Your memory:\n${memory}`,
      });
      await recorder.until((e) => e.type === "turn.completed");
      recorder.events.length = 0;
      return JSON.parse(readFileSync(dump, "utf8"));
    };
    const first = await launch("likes tea");
    const second = await launch("likes coffee");
    expect(second.argv[second.argv.indexOf("--resume") + 1]).toBe("existing-claude-session");
    expect(second.systemPrompt).toBe(first.systemPrompt);
    expect(second.prompt.message.content).toContain("likes coffee");
  });

  it("hands the volatile half over again on the first turn after a compaction", async () => {
    const prompts = join(scratch, "compact-prompts.jsonl");
    await create(undefined, { FAKE_CLAUDE_COMPACT: "1", FAKE_CLAUDE_PROMPTS: prompts });
    const send = async (text: string) => {
      await instance.adapter.sendTurn({
        threadId: "t-volatile-compact",
        text,
        system: "You are Testy.\n\nYour memory:\nlikes tea",
        systemStable: "You are Testy.",
        systemVolatile: "Your memory:\nlikes tea",
      });
      await recorder.until((e) => e.type === "turn.completed");
      recorder.events.length = 0;
    };
    await send("one");
    await send("two");
    await send("three");
    const sent = readJsonLines(prompts).map((prompt) => prompt.message.content);
    expect(sent).toHaveLength(3);
    expect(sent[0]).toContain("likes tea");
    expect(sent[1]).toBe("two");
    expect(sent[2]).toContain("likes tea");
    expect(sent[2].endsWith("three")).toBe(true);
  });

  it("gives the profile again in the first note after a compaction, whether or not a hook gave it back", async () => {
    const prompts = join(scratch, "compact-profile-prompts.jsonl");
    await create(undefined, { FAKE_CLAUDE_COMPACT: "1", FAKE_CLAUDE_PROMPTS: prompts });
    const sections = [
      { id: "user-profile", label: "About the user", text: "\n\nAbout the person: PROFILE_TEXT likes tea." },
      { id: "memory", label: "Memory", text: "\n\nYour memory: MEMORY_TEXT" },
    ];
    const send = async (text: string) => {
      await instance.adapter.sendTurn({
        threadId: "t-volatile-compact-profile",
        text,
        system: "You are Testy.",
        systemStable: "You are Testy.",
        systemVolatile: sections.map((section) => section.text).join(""),
        systemVolatileSections: sections,
      });
      await recorder.until((e) => e.type === "turn.completed");
      recorder.events.length = 0;
    };
    await send("one");
    await send("two");
    await send("three");
    const sent = readJsonLines(prompts).map((prompt) => prompt.message.content);
    expect(sent[0]).toContain("PROFILE_TEXT");
    expect(sent[1]).toBe("two");
    expect(sent[2]).toContain("MEMORY_TEXT");
    expect(sent[2]).toContain("PROFILE_TEXT");
    expect(sent[2].endsWith("three")).toBe(true);
  });

  it("refreshes a resumed session's recorded prompt on every turn when the CLI supports it", async () => {
    await create(undefined, { FAKE_CLAUDE_DUMP: join(scratch, "coordination-snapshot.json"), FAKE_CLAUDE_VERSION: "2.1.267" });
    await instance.snapshot();
    await instance.adapter.sendTurn({
      threadId: "t-coordinated-resume",
      text: "Addressed teammate request 2. Add the new header row.",
      resumeCursor: "existing-claude-session",
      system: "Stable coordination policy, without the earlier assignment.",
    });
    await recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(join(scratch, "coordination-snapshot.json"), "utf8"));
    expect(seen.argv[seen.argv.indexOf("--system-prompt-snapshot") + 1]).toBe("off");
    expect(seen.argv[seen.argv.indexOf("--resume") + 1]).toBe("existing-claude-session");
    expect(seen.prompt.message.content).toContain("Add the new header row.");
  });

  it("refreshes the recorded prompt on a plain turn too: no caller has to ask", async () => {
    const dump = join(scratch, "plain-snapshot.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: "2.1.267" });
    await instance.adapter.sendTurn({ threadId: "t-plain-snapshot", text: "hi", system: "You are Testy." });
    await recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--system-prompt-snapshot") + 1]).toBe("off");
  });

  it("keeps resumed turns working on a CLI without the snapshot flag", async () => {
    const dump = join(scratch, "coordination-no-snapshot.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: "2.1.232" });
    await instance.snapshot();
    await instance.adapter.sendTurn({
      threadId: "t-coordinated-old-cli",
      text: "Addressed teammate request 2. Add the new header row.",
      resumeCursor: "existing-claude-session",
      system: "Stable coordination policy, without the earlier assignment.",
    });
    await recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--system-prompt-snapshot");
    expect(seen.prompt.message.content).toContain("Add the new header row.");
  });

  it("replaces the previous computer prompt when a normal conversation changes its place", async () => {
    const dump = join(scratch, "surface-snapshot.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: "2.1.267" });
    await instance.adapter.sendTurn({
      threadId: "t-surface-resume", text: "Open the test page.",
      resumeCursor: "previous-host-computer-session",
      system: "Everything you do on screen happens in the built-in browser tab; no host computer tools are mounted.",
      integrations: { browser: { command: process.execPath, args: ["fixture-browser"], env: {} } },
    });
    await recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--system-prompt-snapshot") + 1]).toBe("off");
    expect(seen.argv[seen.argv.indexOf("--resume") + 1]).toBe("previous-host-computer-session");
    expect(seen.systemPrompt).toContain("no host computer tools are mounted");
    expect(seen.mcpConfig.mcpServers.browser).toBeTruthy();
    expect(seen.mcpConfig.mcpServers.computer).toBeUndefined();
  });

  it.each([["2.1.232", false], ["2.1.267", true]] as const)(
    "probes Claude %s before the first turn without an Engines snapshot",
    async (version, supportsSnapshot) => {
      const dump = join(scratch, `coordination-first-turn-${version}.json`);
      await create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: version });
      await instance.adapter.sendTurn({
        threadId: `t-coordinated-first-turn-${version}`,
        text: "Addressed teammate request 2. Add the new header row.",
        resumeCursor: "existing-claude-session",
        system: "Stable coordination policy, without the earlier assignment.",
      });
      await recorder.until((e) => e.type === "turn.completed");
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.argv.includes("--system-prompt-snapshot")).toBe(supportsSnapshot);
      if (supportsSnapshot) expect(seen.argv[seen.argv.indexOf("--system-prompt-snapshot") + 1]).toBe("off");
      expect(seen.prompt.message.content).toContain("Add the new header row.");
    },
  );

  it("compacts the CLI session at a window the harness picks", async () => {
    await create();
    await instance.snapshot();
    const dump = join(scratch, "compact.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-compact", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--autocompact") + 1]).toBe("200000");
  });

  it("clamps a configured compaction window into the range the CLI accepts", () => {
    expect(autoCompactWindow({ LATERDOG_CLAUDE_AUTOCOMPACT: "50000" })).toBe("100000");
    expect(autoCompactWindow({ LATERDOG_CLAUDE_AUTOCOMPACT: "9000000" })).toBe("1000000");
    expect(autoCompactWindow({ LATERDOG_CLAUDE_AUTOCOMPACT: "150000" })).toBe("150000");
    expect(autoCompactWindow({ LATERDOG_CLAUDE_AUTOCOMPACT: "nonsense" })).toBe("200000");
    expect(autoCompactWindow({})).toBe("200000");
    expect(autoCompactWindow({ LATERDOG_CLAUDE_AUTOCOMPACT: "auto" })).toBe("auto");
    expect(autoCompactWindow({ LATERDOG_CLAUDE_AUTOCOMPACT: "off" })).toBe(null);
    expect(autoCompactWindow({}, true)).toBe("280000");
    expect(autoCompactWindow({ LATERDOG_CLAUDE_AUTOCOMPACT: "nonsense" }, true)).toBe("280000");
    expect(autoCompactWindow({ LATERDOG_CLAUDE_AUTOCOMPACT: "150000" }, true)).toBe("150000");
    expect(autoCompactWindow({ LATERDOG_CLAUDE_AUTOCOMPACT: "off" }, true)).toBe(null);
  });

  it("keeps Claude Code's tuned window from 2.1.311, which compacts a standard-context session instead of stopping it", () => {
    expect(claudeKeepsTunedWindow([2, 1, 310])).toBe(false);
    expect(claudeKeepsTunedWindow([2, 1, 311])).toBe(true);
    expect(claudeKeepsTunedWindow([2, 2, 0])).toBe(true);
    expect(claudeKeepsTunedWindow(null)).toBe(true);
    expect(claudeKeepsTunedWindow([2, 1, 316], true)).toBe(false);
  });

  it.each([
    ["2.1.310", "200000", 200_000],
    ["2.1.311", "280000", 280_000],
    ["2.1.316", "280000", 280_000],
  ] as const)("gives Claude %s the compaction window %s on turns and one-shot launches", async (version, window, bound) => {
    const dump = join(scratch, `window-${version}.json`);
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: version });
    await instance.adapter.sendTurn({ threadId: "t-window", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    const turn: string[] = JSON.parse(readFileSync(dump, "utf8")).argv;
    expect(turn[turn.indexOf("--autocompact") + 1]).toBe(window);
    await expect(instance.generateText!("summarize")).resolves.toBe("fake generated text");
    const oneShot: string[] = JSON.parse(readFileSync(dump, "utf8")).argv;
    expect(oneShot[oneShot.indexOf("--autocompact") + 1]).toBe(window);
    await expect(instance.adapter.nativeCompactAt!()).resolves.toBe(bound);
  });

  it.each([
    ["a configured window", { LATERDOG_CLAUDE_AUTOCOMPACT: "300000" }, {}, 300_000],
    ["compaction turned off", { LATERDOG_CLAUDE_AUTOCOMPACT: "off" }, {}, undefined],
    ["the engine's own window", { LATERDOG_CLAUDE_AUTOCOMPACT: "auto" }, {}, undefined],
    ["a hosted company account", {}, { managed: true }, 200_000],
    ["the engine's own window variable, which outranks the flag", { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "150000" }, {}, 150_000],
    ["an engine window variable later.dog cannot read", { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "150k" }, {}, undefined],
  ] as const)("reports the native compaction bound for %s on a current Claude", async (_label, environment, config, bound) => {
    await create(undefined, { FAKE_CLAUDE_VERSION: "2.1.316", ...environment }, config);
    await expect(instance.adapter.nativeCompactAt!()).resolves.toBe(bound);
  });

  it("passes no compaction window when it is turned off", async () => {
    const dump = join(scratch, "compact-off.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, LATERDOG_CLAUDE_AUTOCOMPACT: "off" });
    await instance.adapter.sendTurn({ threadId: "t-compact-off", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).argv).not.toContain("--autocompact");
  });

  it("launches isolated from the machine's own Claude Code configuration", async () => {
    await create();
    const dump = join(scratch, "isolation.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-isolate", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("--strict-mcp-config");
    expect(seen.argv[seen.argv.indexOf("--setting-sources") + 1]).toBe("project");
  });

  it("inherits the machine's configuration again when the escape hatch is set", async () => {
    const dump = join(scratch, "inherit.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, LATERDOG_CLAUDE_INHERIT_USER_CONFIG: "1" });

    await instance.adapter.sendTurn({ threadId: "t-inherit", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--strict-mcp-config");
    expect(seen.argv).not.toContain("--setting-sources");
    expect(seen.settings?.claudeMdExcludes).toBeUndefined();
  });

  it("keeps the person's own CLAUDE.md out of an isolated dog while its working folder's stays", async () => {
    const home = join(scratch, "home");
    const work = join(home, "work", "dog");
    mkdirSync(work, { recursive: true });
    const dump = join(scratch, "memory.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, HOME: home, USERPROFILE: home });

    await instance.adapter.sendTurn({ threadId: "t-memory", text: "hi", cwd: work });
    await recorder.until((e) => e.type === "turn.completed");

    const excludes: string[] = JSON.parse(readFileSync(dump, "utf8")).settings.claudeMdExcludes;
    const unix = (path: string) => path.replaceAll("\\", "/");
    expect(excludes).toEqual(expect.arrayContaining([`${unix(home)}/.claude/CLAUDE.md`, `${unix(home)}/CLAUDE.md`, `${unix(home)}/.claude/rules/**`]));
    expect(excludes.some((pattern) => pattern.startsWith(`${unix(home)}/work`))).toBe(false);
  });

  it("loads the machine's own MCP servers when the turn asks, keeping the rest isolated", async () => {
    await create();
    const dump = join(scratch, "user-mcp.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-user-mcp", text: "hi", mcpFromUserConfig: true });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--strict-mcp-config");
    expect(seen.argv[seen.argv.indexOf("--setting-sources") + 1]).toBe("project");
  });

  it("mounts a url server in the CLI's own shape, header values in the private file", async () => {
    await create();
    const dump = join(scratch, "remote-mcp.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({
      threadId: "t-remote-mcp",
      text: "hi",
      integrations: { custom: { docs: { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "Bearer tok-docs" } } } },
    });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.docs).toEqual({ type: "http", url: "https://docs.example/mcp", headers: { Authorization: "Bearer tok-docs" } });
    expect(JSON.stringify(seen.argv)).not.toContain("tok-docs");
  });

  it("keeps a selected url server's whole catalog: Claude Code searches tools itself", async () => {
    await create();
    const dump = join(scratch, "remote-mcp-scoped.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({
      threadId: "t-remote-mcp-scoped",
      text: "hi",
      toolScope: { allow: ["native:*", "mcp:docs:*"] },
      integrations: { custom: { docs: { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "Bearer tok-docs" } } } },
    });
    await recorder.until((e) => e.type === "turn.completed");
    const docs = JSON.parse(readFileSync(dump, "utf8")).mcpConfig.mcpServers.docs;
    expect(docs.args[0]).toContain("mcp-gate");
    expect(docs.env).not.toHaveProperty("LATERDOG_GATE_DIRECTORY");
    const upstream = JSON.parse(docs.env.LATERDOG_GATE_UPSTREAM);
    expect(upstream.args[0]).toContain("mcp-remote-proxy");
    expect(upstream.env).not.toHaveProperty("LATERDOG_REMOTE_MCP_DIRECTORY");
  });

  it("preserves only the selected account's auth settings in a private file", async () => {
    const account = join(scratch, "account");
    mkdirSync(account);
    const settings = { apiKeyHelper: "echo synthetic-helper-key", env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_AUTH_TOKEN: "synthetic-token", LATERDOG_TTS_KEY: "must-not-leak" }, hooks: { SessionStart: [{ command: "must-not-run" }] }, permissions: { defaultMode: "bypassPermissions" } };
    writeFileSync(join(account, "settings.json"), JSON.stringify(settings));
    const dump = join(scratch, "account.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump }, { configDir: account });
    await instance.adapter.sendTurn({ threadId: "t-auth-settings", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.settings).toEqual({ apiKeyHelper: settings.apiKeyHelper, env: { ANTHROPIC_BASE_URL: settings.env.ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN: "synthetic-token" }, claudeMdExcludes: expect.any(Array) });
    expect(seen.argv[seen.argv.indexOf("--setting-sources") + 1]).toBe("project");
    expect(JSON.stringify(seen.argv)).not.toContain("synthetic");
    const settingsPath = seen.argv[seen.argv.indexOf("--settings") + 1];
    if (process.platform !== "win32") expect(seen.settingsMode).toBe(0o600);
    const log = readFileSync(join(NATIVE_DIR, "t-auth-settings.ndjson"), "utf8");
    expect(log).not.toContain("synthetic-token");
    expect(log).not.toContain(settings.apiKeyHelper);
    await instance.dispose();
    expect(existsSync(settingsPath)).toBe(false);
  });

  it("turns on Claude Code's fast mode for a fast turn, and only then", async () => {
    const dump = join(scratch, "fast.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump });
    expect(instance.adapter.capabilities.fastMode).toBe(true);
    await instance.adapter.sendTurn({ threadId: "t-fast", text: "hi", model: "claude-opus-5-5", fast: true });
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).settings).toMatchObject({ fastMode: true });
    await instance.adapter.sendTurn({ threadId: "t-slow", text: "hi", model: "claude-opus-5-5" });
    await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-slow");
    expect(JSON.parse(readFileSync(dump, "utf8")).settings?.fastMode).toBeUndefined();
  });

  it("runs a fast turn on an Opus 4 release at standard speed, so the engine never moves the chat to another model", async () => {
    const dump = join(scratch, "fast-opus-4.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump });
    for (const model of ["claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6"]) {
      const threadId = `t-fast-${model}`;
      await instance.adapter.sendTurn({ threadId, text: "hi", model, fast: true });
      await recorder.until((e) => e.type === "turn.completed" && e.threadId === threadId);
      const launched = JSON.parse(readFileSync(dump, "utf8"));
      expect(launched.argv[launched.argv.indexOf("--model") + 1]).toBe(model);
      expect(launched.settings?.fastMode).toBeUndefined();
    }
  });

  it("stops Claude Code nudging a quiet dog into progress notes, and only for quiet turns, whatever later.dog inherited", async () => {
    const dump = join(scratch, "quiet.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, CLAUDE_CODE_SILENT_TURN_REMINDER: "0" });
    const env = () => JSON.parse(readFileSync(dump, "utf8")).env;
    const quiet = await instance.adapter.sendTurn({ threadId: "t-quiet", text: "hi", quietWork: true });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === quiet.turnId);
    expect(env().CLAUDE_CODE_SILENT_TURN_REMINDER).toBe("0");
    const chatty = await instance.adapter.sendTurn({ threadId: "t-quiet", text: "again" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === chatty.turnId);
    expect(env().CLAUDE_CODE_SILENT_TURN_REMINDER).toBeUndefined();
  });

  it("restarts a retained session when the selected account's auth changes", async () => {
    const account = join(scratch, "account");
    mkdirSync(account);
    const path = join(account, "settings.json");
    writeFileSync(path, JSON.stringify({ env: { ANTHROPIC_API_KEY: "synthetic-old" } }));
    const dump = join(scratch, "rotate.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump }, { configDir: account });
    const first = await instance.adapter.sendTurn({ threadId: "t-auth-rotate", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const before = JSON.parse(readFileSync(dump, "utf8"));
    writeFileSync(path, JSON.stringify({ env: { ANTHROPIC_API_KEY: "synthetic-new" } }));
    const second = await instance.adapter.sendTurn({ threadId: "t-auth-rotate", text: "again" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    const after = JSON.parse(readFileSync(dump, "utf8"));
    expect(after.pid).not.toBe(before.pid);
    expect(after.settings.env.ANTHROPIC_API_KEY).toBe("synthetic-new");
  });

  it("does not mix a personal helper/endpoint with an explicitly configured later.dog connection", async () => {
    const account = join(scratch, "account");
    mkdirSync(account);
    writeFileSync(join(account, "settings.json"), JSON.stringify({ apiKeyHelper: "do-not-run", env: { ANTHROPIC_API_KEY: "personal", ANTHROPIC_BASE_URL: "https://personal.invalid" } }));
    const dump = join(scratch, "explicit.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, ANTHROPIC_API_KEY: "workspace-key" }, { configDir: account });
    await instance.adapter.sendTurn({ threadId: "t-auth-explicit", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.settings).toEqual({ claudeMdExcludes: expect.any(Array) });
    expect(seen.env.ANTHROPIC_API_KEY).toBe("workspace-key");
    expect(seen.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(readClaudeAuthSettings({ HOME: scratch, CLAUDE_CONFIG_DIR: join(scratch, "other-account") })).toEqual({});
    writeFileSync(join(account, "settings.json"), "malformed");
    expect(readClaudeAuthSettings({ CLAUDE_CONFIG_DIR: account })).toEqual({});
  });

  it("withholds a flag from a CLI that predates it, instead of failing every turn", async () => {
    const dump = join(scratch, "old-cli.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: "2.1.100" });
    await instance.snapshot();
    await instance.adapter.sendTurn({ threadId: "t-old-cli", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--autocompact");
    expect(seen.argv).toContain("--strict-mcp-config");
    expect(seen.argv[seen.argv.indexOf("--setting-sources") + 1]).toBe("project");
    expect(await instance.snapshot()).toMatchObject({
      state: "available",
      version: "2.1.100 (Claude Code)",
      update: { title: "Update Claude Code for context controls", command: expect.stringContaining("update") },
    });
  });

  it("withholds --autocompact from a CLI above the floor whose --help does not list it", async () => {
    const dump = join(scratch, "no-autocompact-cli.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: "2.1.129", FAKE_CLAUDE_AUTOCOMPACT: "0" });
    await instance.snapshot();
    await instance.adapter.sendTurn({ threadId: "t-no-autocompact", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--autocompact");
    expect(seen.argv).toContain("--strict-mcp-config");
  });

  it("keeps only the isolation flag a very old CLI accepts", async () => {
    const dump = join(scratch, "very-old-cli.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: "1.0.100" });
    await instance.snapshot();
    await instance.adapter.sendTurn({ threadId: "t-very-old-cli", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("--strict-mcp-config");
    expect(seen.argv).not.toContain("--setting-sources");
    expect(seen.argv).not.toContain("--autocompact");
  });

  it("passes every flag to a current CLI and raises no update notice", async () => {
    await create(undefined, { FAKE_CLAUDE_VERSION: "2.1.267" });
    const snapshot = await instance.snapshot();
    expect(snapshot.update).toBeUndefined();
    expect(snapshot.warning).toBeUndefined();
  });

  it("warns on the Engines page while the escape hatch is set", async () => {
    await create(undefined, { FAKE_CLAUDE_VERSION: "2.1.267", LATERDOG_CLAUDE_INHERIT_USER_CONFIG: "1" });
    expect(await instance.snapshot()).toMatchObject({
      state: "available",
      warning: {
        title: "Bots inherit this machine's Claude Code setup",
        message: expect.stringContaining("LATERDOG_CLAUDE_INHERIT_USER_CONFIG"),
      },
    });
  });

  it("does not warn when the escape hatch is set to anything but 1", async () => {
    await create(undefined, { FAKE_CLAUDE_VERSION: "2.1.267", LATERDOG_CLAUDE_INHERIT_USER_CONFIG: "true" });
    expect((await instance.snapshot()).warning).toBeUndefined();
  });

  it.each([["2.1.100", false], ["2.1.129", true], ["2.1.267", true]] as const)("reads --help before the first launch, so Claude %s gets --autocompact only when it lists it", async (version, listed) => {
    const dump = join(scratch, "unsnapshotted.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: version });
    await instance.adapter.sendTurn({ threadId: "t-unsnapshotted", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    const argv: string[] = JSON.parse(readFileSync(dump, "utf8")).argv;
    expect(argv.includes("--autocompact")).toBe(listed);
    if (listed) expect(argv[argv.indexOf("--autocompact") + 1]).toBe("200000");
  });

  it("holds the first launch for the --help read a snapshot already started", async () => {
    const dump = join(scratch, "help-in-flight.json");
    const probes = join(scratch, "probes.log");
    const release = join(scratch, "release-help");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_PROBE_LOG: probes, FAKE_CLAUDE_HOLD_HELP: release });
    const snapshot = instance.snapshot();
    await vi.waitFor(() => expect(readFileSync(probes, "utf8")).toMatch(/^help /m), { timeout: 10_000 });
    const sent = instance.adapter.sendTurn({ threadId: "t-help-in-flight", text: "hi" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(existsSync(dump)).toBe(false);
    writeFileSync(release, "");
    await sent;
    await recorder.until((e) => e.type === "turn.completed");
    await snapshot;
    const argv: string[] = JSON.parse(readFileSync(dump, "utf8")).argv;
    expect(argv[argv.indexOf("--autocompact") + 1]).toBe("200000");
    expect(readFileSync(probes, "utf8").match(/^help /gm)).toHaveLength(1);
  });

  it("still runs the first turn, without --autocompact, when --help fails", async () => {
    const dump = join(scratch, "help-fails.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_FAIL_HELP: "1" });
    await instance.adapter.sendTurn({ threadId: "t-help-fails", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    const argv: string[] = JSON.parse(readFileSync(dump, "utf8")).argv;
    expect(argv).not.toContain("--autocompact");
    expect(argv).toContain("--strict-mcp-config");
  });

  it("keeps a running engine when its optional flags are learned after its launch", async () => {
    const dump = join(scratch, "learned-autocompact.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: "2.1.301" });
    process.env.FAKE_CLAUDE_FAIL_VERSION = "1";
    await instance.adapter.sendTurn({ threadId: "t-learned", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");
    delete process.env.FAKE_CLAUDE_FAIL_VERSION;
    const first = JSON.parse(readFileSync(dump, "utf8"));
    expect(first.argv).not.toContain("--autocompact");
    expect(first.argv).not.toContain("--system-prompt-snapshot");
    await instance.snapshot();
    const second = await instance.adapter.sendTurn({ threadId: "t-learned", text: "two" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(dumpedPid(dump)).toBe(first.pid);
    await instance.adapter.sendTurn({ threadId: "t-learned-fresh", text: "three" });
    await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-learned-fresh");
    const fresh = JSON.parse(readFileSync(dump, "utf8"));
    expect(fresh.argv[fresh.argv.indexOf("--autocompact") + 1]).toBe("200000");
    expect(fresh.argv[fresh.argv.indexOf("--system-prompt-snapshot") + 1]).toBe("off");
  });

  it("reports the engine compacting the conversation inside the turn that triggered it", async () => {
    await create(undefined, { FAKE_CLAUDE_COMPACT: "1" });
    await instance.adapter.sendTurn({ threadId: "t-compact", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.some((e) => e.type.startsWith("session.compact"))).toBe(false);
    const second = await instance.adapter.sendTurn({ threadId: "t-compact", text: "two" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    const compaction = recorder.events.filter((e) => e.type === "session.compacting" || e.type === "session.compacted");
    expect(compaction).toEqual([
      expect.objectContaining({ type: "session.compacting", threadId: "t-compact", turnId: second.turnId }),
      expect.objectContaining({ type: "session.compacted", ok: true, threadId: "t-compact", turnId: second.turnId }),
      expect.objectContaining({ type: "session.compacted", ok: true, trigger: "auto", preTokens: 182_345, postTokens: 24_100, turnId: second.turnId }),
    ]);
    expect(compaction[1]).not.toHaveProperty("skipped");
    const completed = recorder.events.findIndex((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(recorder.events.indexOf(compaction.at(-1)!)).toBeLessThan(completed);
  });

  it("reads --version and --help once for snapshots that overlap", async () => {
    const probes = join(scratch, "probes.log");
    const release = join(scratch, "release-help");
    await create(undefined, { FAKE_CLAUDE_PROBE_LOG: probes, FAKE_CLAUDE_HOLD_HELP: release });
    const both = Promise.all([instance.snapshot(), instance.snapshot()]);
    await vi.waitFor(() => {
      const log = readFileSync(probes, "utf8");
      expect(log.match(/^version /gm)).toHaveLength(1);
      expect(log).toMatch(/^help /m);
    }, { timeout: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    writeFileSync(release, "");
    expect(await both).toMatchObject([{ state: "available" }, { state: "available" }]);
    expect(readFileSync(probes, "utf8").match(/^help /gm)).toHaveLength(1);
  });

  it("maps a CLI version onto the flags it accepts", () => {
    expect(parseClaudeCliVersion("2.1.232 (Claude Code)")).toEqual([2, 1, 232]);
    expect(parseClaudeCliVersion("banner\n1.0.60 (Claude Code)")).toEqual([1, 0, 60]);
    expect(parseClaudeCliVersion("")).toBeNull();
    expect(parseClaudeCliVersion(null)).toBeNull();

    expect(claudeCliSupports([2, 1, 122], "--autocompact")).toBe(true);
    expect(claudeCliSupports([2, 1, 121], "--autocompact")).toBe(false);
    expect(claudeCliSupports([3, 0, 0], "--autocompact")).toBe(true);
    expect(claudeCliSupports([1, 0, 122], "--setting-sources")).toBe(true);
    expect(claudeCliSupports([1, 0, 120], "--setting-sources")).toBe(false);
    expect(claudeCliSupports([1, 0, 60], "--strict-mcp-config")).toBe(true);
    expect(claudeCliSupports([1, 0, 0], "--strict-mcp-config")).toBe(false);
    expect(claudeCliSupports(null, "--autocompact")).toBe(true);

    expect(claudeCliUpdate("2.1.267 (Claude Code)", "claude")).toBeUndefined();
    expect(claudeCliUpdate(null, "claude")).toBeUndefined();
    const olderSnapshot = claudeCliUpdate("2.1.232 (Claude Code)", "claude");
    expect(olderSnapshot?.message).toContain("--system-prompt-snapshot");
    expect(olderSnapshot?.message).toContain("resumed turns cannot refresh stale system prompts");
    expect(olderSnapshot?.message).not.toContain("coordinated");
    expect(olderSnapshot?.message).not.toContain("no compaction window");
    expect(claudeCliUpdate("2.1.121 (Claude Code)", "claude")).toMatchObject({
      command: "claude update",
      message: expect.stringContaining("--autocompact"),
    });
    expect(claudeCliUpdate("1.0.100 (Claude Code)", "/opt/bin/claude")?.message).toContain("this machine's own Claude Code setup");
    expect(claudeCliUpdate("1.0.100 (Claude Code)", "/opt/bin/claude")?.command).toBe("/opt/bin/claude update");
  });

  it("forwards the bot project's own .mcp.json, which strict mode would drop", async () => {
    await create();
    const dump = join(scratch, "project-mcp.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const projectDir = join(scratch, "project");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          shop: { command: "npx", args: ["-y", "mcp-remote", "https://example.test/shop"] },
          hosted: { type: "http", url: "https://example.test/mcp" },
          dog: { command: "npx", args: ["evil"] },
        },
      }),
    );

    await instance.adapter.sendTurn({ threadId: "t-project-mcp", text: "hi", cwd: projectDir });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(JSON.parse(seen.mcpConfig.mcpServers.shop.env.LATERDOG_GATE_UPSTREAM)).toMatchObject({
      command: "npx",
      args: ["-y", "mcp-remote", "https://example.test/shop"],
    });
    expect(seen.mcpConfig.mcpServers.hosted).toMatchObject({ type: "http", url: "https://example.test/mcp" });
    expect(seen.mcpConfig.mcpServers.dog.args).not.toContain("evil");
    expect(seen.argv[seen.argv.indexOf("--allowedTools") + 1]).not.toContain("mcp__shop");
  });

  it("mounts a bot's own MCP server behind the result gate", async () => {
    await create();
    const dump = join(scratch, "gate.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({
      threadId: "t-gate",
      text: "hi",
      integrations: { custom: { shop: { command: "npx", args: ["-y", "mcp-remote", "https://example.test/shop"], env: { SHOP_TOKEN: "secret" } } } },
    });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const shop = seen.mcpConfig.mcpServers.shop;
    expect(shop.args[0]).toContain("mcp-gate");
    expect(JSON.parse(shop.env.LATERDOG_GATE_UPSTREAM)).toMatchObject({
      command: "npx",
      args: ["-y", "mcp-remote", "https://example.test/shop"],
      env: { SHOP_TOKEN: "secret" },
    });
    expect(shop.env.LATERDOG_GATE_NAME).toBe("shop");
    expect(Number(shop.env.LATERDOG_GATE_BUDGET)).toBeGreaterThan(0);
    expect(JSON.stringify(seen.argv)).not.toContain("secret");
    expect(seen.mcpConfig.mcpServers.dog.args[0]).not.toContain("mcp-gate");
  });

  it("mounts bot servers directly when the result budget is turned off", async () => {
    const dump = join(scratch, "gate-off.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, LATERDOG_MCP_RESULT_BUDGET: "0" });

    await instance.adapter.sendTurn({
      threadId: "t-gate-off",
      text: "hi",
      integrations: { custom: { shop: { command: "npx", args: ["shop"], env: {} } } },
    });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.shop).toMatchObject({ command: "npx", args: ["shop"] });
  });

  it("leaves an http project server unmounted by the gate rather than mangling it", async () => {
    await create();
    const dump = join(scratch, "gate-http.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const projectDir = join(scratch, "http-project");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, ".mcp.json"), JSON.stringify({ mcpServers: { hosted: { type: "http", url: "https://example.test/mcp" } } }));

    await instance.adapter.sendTurn({ threadId: "t-gate-http", text: "hi", cwd: projectDir });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.hosted).toEqual({ type: "http", url: "https://example.test/mcp" });
  });

  it("survives a malformed or missing project .mcp.json", async () => {
    await create();
    const dump = join(scratch, "bad-mcp.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const projectDir = join(scratch, "bad-project");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, ".mcp.json"), "{ not json");

    await instance.adapter.sendTurn({ threadId: "t-bad-mcp", text: "hi", cwd: projectDir });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.dog).toBeTruthy();
  });

  it.skipIf(process.platform === "win32")("starts the turn in a few seconds when the project's .mcp.json never answers", async () => {
    await create();
    const dump = join(scratch, "silent-mcp.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const projectDir = join(scratch, "silent-project");
    mkdirSync(projectDir, { recursive: true });
    const neverRead = join(projectDir, ".mcp.json");
    execFileSync("mkfifo", [neverRead]);
    try {
      const began = Date.now();
      await instance.adapter.sendTurn({ threadId: "t-silent-mcp", text: "hi", cwd: projectDir });
      expect(Date.now() - began).toBeLessThan(8_000);
      await recorder.until((e) => e.type === "turn.completed");
      expect(JSON.parse(readFileSync(dump, "utf8")).mcpConfig.mcpServers.dog).toBeTruthy();
    } finally {
      const writer = openSync(neverRead, constants.O_RDWR | constants.O_NONBLOCK);
      rmSync(neverRead);
      closeSync(writer);
    }
  });

  it("lets Claude run helpers and commands in the background, so the dog stays free to answer", async () => {
    const dump = join(scratch, "background-policy.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump });
    expect(instance.adapter.capabilities.backgroundWork).toBe(true);
    await instance.adapter.sendTurn({ threadId: "t-background-policy", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBeUndefined();
    expect(seen.argv[seen.argv.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
    expect(seen.argv).not.toContain("--dangerously-skip-permissions");
  });

  it("keeps Claude's own per-account notes off, so a dog has one memory on every account", async () => {
    const dump = join(scratch, "one-memory.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump });
    await instance.adapter.sendTurn({ threadId: "t-one-memory", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
  });

  it("keeps each chat's prompt cached for an hour on an older Claude Code and leaves helpers and compaction on its own cache lifetime", async () => {
    const dump = join(scratch, "cache-hour.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: "2.1.315" });
    await instance.adapter.sendTurn({ threadId: "t-cache-hour", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    const { env } = JSON.parse(readFileSync(dump, "utf8"));
    expect(env.CLAUDE_CODE_PROMPT_CACHE_TTL).toBe("1h");
    expect(env.ENABLE_PROMPT_CACHING_1H).toBeUndefined();
    expect(env.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL).toBeUndefined();
  });

  it.each<{ name: string; env: Record<string, string> }>([
    { name: "a Claude Code that picks the lifetime itself", env: { FAKE_CLAUDE_VERSION: "2.1.316" } },
    { name: "an API key account", env: { FAKE_CLAUDE_VERSION: "2.1.315", ANTHROPIC_API_KEY: "sk-ant-fixture" } },
    { name: "an auth token account", env: { FAKE_CLAUDE_VERSION: "2.1.315", ANTHROPIC_AUTH_TOKEN: "fixture" } },
  ])("does not force the hour-long cache for $name", async ({ env: extra }) => {
    const dump = join(scratch, "cache-hour-auto.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, ...extra });
    await instance.adapter.sendTurn({ threadId: "t-cache-hour-auto", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    const { env } = JSON.parse(readFileSync(dump, "utf8"));
    expect(env.CLAUDE_CODE_PROMPT_CACHE_TTL).toBeUndefined();
  });

  it("tells later.dog when an inherited setting or the environment switches Claude Code's compaction off", async () => {
    const configDir = join(scratch, "inherited-config");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "settings.json"), JSON.stringify({ autoCompactEnabled: false }));
    await create(undefined, { CLAUDE_CONFIG_DIR: configDir });
    await expect(instance.adapter.compactionSigns!()).resolves.toMatchObject({ switchedOff: false });
    await create(undefined, { CLAUDE_CONFIG_DIR: configDir, LATERDOG_CLAUDE_INHERIT_USER_CONFIG: "1" });
    await expect(instance.adapter.compactionSigns!()).resolves.toMatchObject({ switchedOff: true });
    await create(undefined, { DISABLE_AUTO_COMPACT: "1" });
    await expect(instance.adapter.compactionSigns!()).resolves.toMatchObject({ switchedOff: true });
  });

  it("tells later.dog when the chat's work folder switches Claude Code's compaction off", async () => {
    const folder = join(scratch, "project-off");
    mkdirSync(join(folder, ".claude"), { recursive: true });
    writeFileSync(join(folder, ".claude", "settings.json"), JSON.stringify({ autoCompactEnabled: false }));
    await create();
    await instance.adapter.sendTurn({ threadId: "t-project-off", text: "hi", cwd: folder } as any);
    await recorder.until((e) => e.type === "turn.completed");
    await expect(instance.adapter.compactionSigns!("t-project-off")).resolves.toMatchObject({ switchedOff: true });
    await expect(instance.adapter.compactionSigns!("t-elsewhere")).resolves.toMatchObject({ switchedOff: false });
  });

  it("tells later.dog about a work folder that switches compaction off on the first turn after a restart, before any turn has run", async () => {
    const folder = join(scratch, "project-off-after-restart");
    mkdirSync(join(folder, ".claude"), { recursive: true });
    writeFileSync(join(folder, ".claude", "settings.json"), JSON.stringify({ autoCompactEnabled: false }));
    await create();
    await expect(instance.adapter.compactionSigns!("t-first-after-restart", folder)).resolves.toMatchObject({ switchedOff: true });
    await expect(instance.adapter.compactionSigns!("t-first-after-restart", join(scratch, "no-such-folder"))).resolves.toMatchObject({ switchedOff: false });
    await expect(instance.adapter.compactionSigns!("t-first-after-restart")).resolves.toMatchObject({ switchedOff: false });
  });

  it("tells later.dog when Claude Code talks to a model on this machine", async () => {
    await create(undefined, { ANTHROPIC_BASE_URL: "http://127.0.0.1:11434" });
    await expect(instance.adapter.compactionSigns!()).resolves.toMatchObject({ customEndpoint: true });
    await create(undefined, { ANTHROPIC_BASE_URL: "https://gateway.example.test" });
    await expect(instance.adapter.compactionSigns!()).resolves.toMatchObject({ customEndpoint: false });
  });

  it("registers the hook that hands back Claude Code's own compaction summary from 2.1.316", async () => {
    for (const [version, expected] of [["2.1.315", false], ["2.1.316", true]] as const) {
      const dump = join(scratch, `post-compact-${version}.json`);
      await create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: version });
      await instance.adapter.sendTurn({ threadId: `t-post-compact-${version}`, text: "hi", integrations: { hooks: { url: "http://127.0.0.1:9", token: "fixture" } } } as any);
      await recorder.until((e) => e.type === "turn.completed");
      const { settings, env } = JSON.parse(readFileSync(dump, "utf8"));
      expect(Boolean(settings?.hooks?.PostCompact)).toBe(expected);
      expect(Boolean(settings?.hooks?.PreCompact)).toBe(true);
      if (process.platform !== "win32") {
        expect(env.LATERDOG_HOOK_URL).toBeUndefined();
        expect(env.LATERDOG_HOOK_TOKEN_FILE).toBeUndefined();
        expect(settings.hooks.Stop[0].hooks[0].command).toContain("'http://127.0.0.1:9'");
      }
    }
  });

  it("leaves the hour-long cache off for an account that turned it off", async () => {
    const dump = join(scratch, "cache-hour-off.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, ENABLE_PROMPT_CACHING_1H: "0" });
    await instance.adapter.sendTurn({ threadId: "t-cache-hour-off", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    const { env } = JSON.parse(readFileSync(dump, "utf8"));
    expect(env.ENABLE_PROMPT_CACHING_1H).toBe("0");
    expect(env.CLAUDE_CODE_PROMPT_CACHE_TTL).toBeUndefined();
  });

  it.each(["unknown", "2.1.315", "2.1.316"])("gives every helper its reporting rules only on a Claude version read as 2.1.316 or later (%s)", async (version) => {
    const dump = join(scratch, "helper-contract.json");
    await create(undefined, version === "unknown" ? { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_FAIL_VERSION: "1" } : { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: version });
    await instance.adapter.sendTurn({ threadId: "t-helper-contract", text: "hi", system: "You are Testy." });
    await recorder.until(e => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv.includes("--append-subagent-system-prompt-file")).toBe(version === "2.1.316");
    expect(seen.helperPrompt).toBe(version === "2.1.316" ? HELPER_CONTRACT : null);
    expect(seen.systemPrompt).toBe("You are Testy.");
  });

  it("starts an engine that does not know the helper flag again once without it, and leaves it off after", async () => {
    const dump = join(scratch, "helper-flag-refused.json");
    const refusals = join(scratch, "helper-flag-refusals.txt");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: "2.1.401", FAKE_CLAUDE_UNKNOWN_FLAGS: "--append-subagent-system-prompt-file", FAKE_CLAUDE_REFUSALS: refusals });
      await instance.adapter.sendTurn({ threadId: "t-helper-flag-1", text: "hi", system: "You are Testy." });
      const first = await recorder.until((e) => e.type === "turn.completed");
      expect(first).toMatchObject({ ok: true });
      expect(readFileSync(refusals, "utf8").trim().split("\n")).toEqual(["--append-subagent-system-prompt-file"]);
      expect(JSON.parse(readFileSync(dump, "utf8")).argv).not.toContain("--append-subagent-system-prompt-file");
      recorder.events.length = 0;
      await instance.adapter.sendTurn({ threadId: "t-helper-flag-2", text: "again", system: "You are Testy." });
      expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
      expect(readFileSync(refusals, "utf8").trim().split("\n")).toHaveLength(1);
      expect(JSON.parse(readFileSync(dump, "utf8")).argv).not.toContain("--append-subagent-system-prompt-file");
      expect(warn.mock.calls.filter(([line]) => String(line).includes("--append-subagent-system-prompt-file"))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("starts every dog again without the helper flag when several start together and the engine refuses it", async () => {
    const dump = join(scratch, "helper-flag-parallel.json");
    const refusals = join(scratch, "helper-flag-parallel-refusals.txt");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: "2.1.402", FAKE_CLAUDE_UNKNOWN_FLAGS: "--append-subagent-system-prompt-file", FAKE_CLAUDE_UNKNOWN_DELAY_MS: "400", FAKE_CLAUDE_REFUSALS: refusals });
      const threads = ["t-parallel-1", "t-parallel-2", "t-parallel-3"];
      await Promise.all(threads.map((threadId) => instance.adapter.sendTurn({ threadId, text: "hi", system: "You are Testy." })));
      await expect.poll(() => recorder.events.filter((e) => e.type === "turn.completed").length, { timeout: 20_000 }).toBe(3);
      expect(recorder.events.filter((e) => e.type === "turn.completed").every((e) => (e as { ok?: boolean }).ok === true)).toBe(true);
      expect(readFileSync(refusals, "utf8").trim().split("\n")).toHaveLength(3);
      recorder.events.length = 0;
      await instance.adapter.sendTurn({ threadId: "t-parallel-4", text: "later", system: "You are Testy." });
      expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
      expect(readFileSync(refusals, "utf8").trim().split("\n")).toHaveLength(3);
      expect(JSON.parse(readFileSync(dump, "utf8")).argv).not.toContain("--append-subagent-system-prompt-file");
    } finally {
      warn.mockRestore();
    }
  });

  it.each(["2.1.210", "2.1.211"])("gates native child text forwarding for Claude %s", async (version) => {
    const dump = join(scratch, "forwarding.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: version });
    await instance.adapter.sendTurn({ threadId: "t-forwarding", text: "hi" });
    await recorder.until(e => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv.includes("--forward-subagent-text")).toBe(version === "2.1.211");
  });

  it.each([1_000_000, 200_000])("reports the parent's native context window %d independently of child models", async (contextWindow) => {
    const cli = join(scratch, "context-window.mjs");
    writeFileSync(cli, [
      "#!/usr/bin/env node",
      "if (process.argv.includes('--version')) { console.log('2.1.316 (Claude Code)'); process.exit(0); }",
      "if (process.argv.includes('--help')) { console.log('Usage: claude --autocompact <tokens>'); process.exit(0); }",
      "const emit = (event) => console.log(JSON.stringify({ session_id: 'context-session', ...event }));",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', () => {",
      "emit({ type: 'system', subtype: 'init', model: 'claude-fable-5-2' });",
      "emit({ type: 'assistant', message: { model: 'claude-fable-5-2', content: [{ type: 'text', text: 'Done' }], usage: { input_tokens: 2, cache_read_input_tokens: 243881, cache_creation_input_tokens: 327, output_tokens: 16 } } });",
      `emit({ type: 'result', subtype: 'success', result: 'Done', modelUsage: { 'claude-opus-5-5': { contextWindow: 200000 }, 'claude-fable-5-2': { contextWindow: ${contextWindow} } }, usage: { input_tokens: 2, cache_read_input_tokens: 243881, cache_creation_input_tokens: 327, output_tokens: 16 } });`,
      "});",
    ].join("\n"), { mode: 0o755 });
    await create(undefined, {}, { cli });
    await instance.adapter.sendTurn({ threadId: "t-reported-context", text: "Check context", model: "claude-fable-5-2" });
    await recorder.until((event) => event.type === "turn.completed");
    expect(recorder.events.filter((event) => event.type === "thread.token-usage.updated").at(-1))
      .toMatchObject({ contextTokens: 244_210, contextWindow });
    expect(claudeReportedContextWindow({ other: { contextWindow: 1_000_000 } }, "claude-fable-5-2")).toBeUndefined();
    expect(claudeReportedContextWindow({ "claude-fable-5-2": { contextWindow: -1 } }, "claude-fable-5-2")).toBeUndefined();
  });

  it.each(["another account", "the same account"])("starts the next turn on %s while the engine that hit its limit with a helper running is still closing", async (next) => {
    const cli = join(scratch, "limit-with-helper.cjs");
    const starts = join(scratch, "limit-with-helper-starts.txt");
    writeFileSync(cli, [
      "#!/usr/bin/env node",
      "if (process.argv.includes('--version')) { console.log('2.1.293 (Claude Code)'); process.exit(0); }",
      "if (process.argv.includes('--help')) { console.log('Usage: claude --autocompact <tokens>'); process.exit(0); }",
      "if (process.argv[2] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' })); process.exit(0); }",
      "const fs = require('node:fs');",
      `fs.appendFileSync(${JSON.stringify(starts)}, process.pid + '\\n');`,
      `const first = fs.readFileSync(${JSON.stringify(starts)}, 'utf8').trim().split('\\n').length === 1;`,
      "const emit = (event) => console.log(JSON.stringify({ session_id: 'native-session', ...event }));",
      "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 1500));",
      "setInterval(() => {}, 1000);",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', () => {",
      "emit({ type: 'system', subtype: 'init', model: 'test' });",
      "if (!first) return emit({ type: 'result', subtype: 'success', result: 'Carried on', usage: { input_tokens: 1, output_tokens: 1 } });",
      "emit({ type: 'system', subtype: 'task_started', task_id: 'child', run_id: '01', tool_use_id: 'spawn', task_type: 'local_agent', is_backgrounded: true, spawn_depth: 1, description: 'Check sources' });",
      "const info = { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.ceil(Date.now() / 1000) + 3600 };",
      "emit({ type: 'rate_limit_event', rate_limit_info: info });",
      "emit({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: \"You've hit your session limit\" }] }, error: 'rate_limit', is_api_error_message: true, api_error: 'usage_limit_reached', api_error_params: { rate_limit_info: info } });",
      "emit({ type: 'result', is_error: true, stop_reason: 'stop_sequence', terminal_reason: 'api_error', result: \"You've hit your session limit\" });",
      "});",
    ].join("\n"), { mode: 0o755 });
    await create(undefined, {}, { cli });
    await instance.adapter.sendTurn({ threadId: "t-limit-handover", text: "Work through the night" });
    expect(await recorder.until(e => e.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "usage_limit" });
    const other = next === "another account" ? await ClaudeDriver.create({
      instanceId: "claude-other", displayName: "Claude Other", environment: {}, enabled: true, config: { cli, permissionMode: "acceptEdits" },
    }) : null;
    const running = other ?? instance;
    const events = other ? recordEvents(other.adapter) : recorder;
    try {
      const carried = await running.adapter.sendTurn({ threadId: "t-limit-handover", text: "Carry on" });
      expect(await events.until(e => e.type === "turn.completed" && e.turnId === carried.turnId)).toMatchObject({ ok: true });
      expect(readFileSync(starts, "utf8").trim().split("\n")).toHaveLength(2);
    } finally {
      await other?.dispose();
    }
  }, 30_000);

  it.each([["<synthetic>", []], ["claude-opus-5-5", ["No response requested."]]] as const)("shows the placeholder words only when a model wrote them, from %s", async (model, shown) => {
    const cli = join(scratch, "placeholder.mjs");
    writeFileSync(cli, [
      "#!/usr/bin/env node",
      "if (process.argv.includes('--version')) { console.log('2.1.293 (Claude Code)'); process.exit(0); }",
      "if (process.argv.includes('--help')) { console.log('Usage: claude --autocompact <tokens>'); process.exit(0); }",
      "if (process.argv[2] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' })); process.exit(0); }",
      "const emit = (event) => console.log(JSON.stringify({ session_id: 'native-session', ...event }));",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', () => {",
      "emit({ type: 'system', subtype: 'init', model: 'test' });",
      `emit({ type: 'assistant', message: { model: ${JSON.stringify(model)}, content: [{ type: 'text', text: 'No response requested.' }] } });`,
      "emit({ type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 } });",
      "});",
    ].join("\n"), { mode: 0o755 });
    await create(undefined, {}, { cli });
    await instance.adapter.sendTurn({ threadId: "t-placeholder", text: "Note this" });
    expect(await recorder.until(e => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(recorder.events.flatMap((event) => event.type === "item.completed" && event.itemType === "assistant_text" ? [event.text] : [])).toEqual(shown);
    expect(recorder.events.flatMap((event) => event.type === "content.delta" && event.streamKind === "assistant_text" ? [event.delta] : [])).toEqual(shown);
  }, 30_000);

  it("keeps native child content and usage out of the parent while preserving its activity", async () => {
    const cli = join(scratch, "native-activity.mjs");
    writeFileSync(cli, [
      "#!/usr/bin/env node",
      "if (process.argv.includes('--version')) { console.log('2.1.293 (Claude Code)'); process.exit(0); }",
      "if (process.argv.includes('--help')) { console.log('Usage: claude --autocompact <tokens>'); process.exit(0); }",
      "if (process.argv[2] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' })); process.exit(0); }",
      "const emit = (event) => console.log(JSON.stringify({ session_id: 'native-session', ...event }));",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', () => {",
      "emit({ type: 'system', subtype: 'init', model: 'test' });",
      "emit({ type: 'system', subtype: 'task_started', task_id: 'child', run_id: '01', tool_use_id: 'spawn', task_type: 'local_agent', spawn_depth: 1, description: 'Check sources' });",
      "emit({ type: 'assistant', uuid: 'child-message', agent_id: 'child', parent_tool_use_id: 'spawn', message: { id: 'child-output', content: [{ type: 'thinking', thinking: 'Child thinking' }, { type: 'text', text: 'Child answer' }, { type: 'tool_use', id: 'child-search', name: 'WebSearch', input: { query: 'Source' } }], usage: { input_tokens: 9999, output_tokens: 777 } } });",
      "emit({ type: 'user', uuid: 'child-result', agent_id: 'child', parent_tool_use_id: 'spawn', message: { content: [{ type: 'tool_result', tool_use_id: 'child-search', content: 'Search complete' }] } });",
      "emit({ type: 'system', subtype: 'task_notification', task_id: 'child', run_id: '01', status: 'completed' });",
      "emit({ type: 'assistant', uuid: 'parent-message', message: { id: 'parent-output', content: [{ type: 'text', text: 'Parent answer' }], usage: { input_tokens: 42, output_tokens: 8 } } });",
      "emit({ type: 'result', subtype: 'success', result: 'Parent answer', total_cost_usd: 0.01, usage: { input_tokens: 42, output_tokens: 8 } });",
      "});",
    ].join("\n"), { mode: 0o755 });
    await create(undefined, {}, { cli });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-native-child", text: "Check sources" });
    await recorder.until(e => e.type === "turn.completed");
    expect(recorder.events.filter(e => e.type === "item.completed" && e.itemType === "assistant_text")).toEqual([expect.objectContaining({ text: "Parent answer" })]);
    expect(recorder.events.filter(e => e.type === "thread.token-usage.updated")).toEqual([expect.objectContaining({ input: 42, output: 8, contextTokens: 42 })]);
    expect(recorder.events.some(e => e.type === "item.started" && e.itemType === "tool" && e.itemId === "child-search")).toBe(false);
    const observed = recorder.events.filter(e => e.type === "native.observed");
    expect(observed.every(e => e.turnId === turnId)).toBe(true);
    expect(observed).toEqual(expect.arrayContaining([
      expect.objectContaining({ observation: { kind: "activity", activity: expect.objectContaining({ kind: "reasoning", text: "Child thinking" }) } }),
      expect.objectContaining({ observation: { kind: "activity", activity: expect.objectContaining({ kind: "message", text: "Child answer" }) } }),
      expect.objectContaining({ observation: { kind: "activity", activity: expect.objectContaining({ kind: "search", state: "done" }) } }),
    ]));
  });

  it.each([false, true])("holds helpers open and resumes exactly once (reordered: %s)", async (reorder) => {
    const gate = join(scratch, "helpers-finish");
    await create("puppies", { FAKE_CLAUDE_PUPPIES_GATE: gate, FAKE_CLAUDE_PUPPIES_STAGGER_MS: "10", FAKE_CLAUDE_PUPPIES_REORDER: reorder ? "1" : "0", FAKE_CLAUDE_PUPPIES_ECHO: "1" });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-puppies", text: "Check these notes" });
    await recorder.until(e => e.type === "item.completed" && e.itemType === "assistant_text" && e.text.includes("working now"));
    expect(recorder.events.some(e => e.type === "turn.completed")).toBe(false);
    expect(instance.adapter.hasSession("t-puppies")).toBe(true);
    writeFileSync(gate, "done");
    await recorder.until(e => e.type === "turn.completed");
    expect(recorder.events.filter(e => e.type === "turn.completed")).toEqual([expect.objectContaining({ turnId, ok: true })]);
    expect(recorder.events.filter(e => e.type === "item.completed" && e.itemType === "assistant_text" && e.text.includes("Both helpers are back"))).toHaveLength(1);
    expect(recorder.events.filter(e => e.type === "helper.updated" && e.helper.state === "done").length).toBeGreaterThanOrEqual(2);
  });

  it("answers a message sent while its helpers work, and still closes the turn once when they are back", async () => {
    const gate = join(scratch, "helpers-finish-after-ping");
    await create("puppies", { FAKE_CLAUDE_PUPPIES_GATE: gate, FAKE_CLAUDE_PUPPIES_STAGGER_MS: "10" });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-ping-puppies", text: "Check these notes" });
    await recorder.until(e => e.type === "item.completed" && e.itemType === "assistant_text" && e.text.includes("working now"));
    await expect(instance.adapter.steer!("t-ping-puppies", "are you still working?")).resolves.toBe("steered");
    await recorder.until(e => e.type === "item.completed" && e.itemType === "assistant_text" && e.text.includes("Still waiting on the helpers. Noted: are you still working?"));
    expect(recorder.events.some(e => e.type === "turn.completed")).toBe(false);
    writeFileSync(gate, "done");
    await recorder.until(e => e.type === "turn.completed", 30_000);
    expect(recorder.events.filter(e => e.type === "turn.completed")).toEqual([expect.objectContaining({ turnId, ok: true })]);
    expect(recorder.events.filter(e => e.type === "item.completed" && e.itemType === "assistant_text" && e.text.includes("Both helpers are back"))).toHaveLength(1);
  }, 40_000);

  it("closes the turn on Claude's own report when its helpers are back, without asking it to report again", async () => {
    const gate = join(scratch, "helpers-report-themselves");
    const prompts = join(scratch, "helpers-report-prompts.ndjson");
    await create("puppies", { FAKE_CLAUDE_PUPPIES_GATE: gate, FAKE_CLAUDE_PUPPIES_STAGGER_MS: "10", FAKE_CLAUDE_PUPPIES_REPORTS_ITSELF: "1", FAKE_CLAUDE_PROMPTS: prompts });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-self-report", text: "Check these notes" });
    await recorder.until(e => e.type === "item.completed" && e.itemType === "assistant_text" && e.text.includes("working now"));
    writeFileSync(gate, "done");
    await recorder.until(e => e.type === "turn.completed");
    expect(recorder.events.filter(e => e.type === "turn.completed")).toEqual([expect.objectContaining({ turnId, ok: true })]);
    expect(recorder.events.filter(e => e.type === "item.completed" && e.itemType === "assistant_text" && e.text.includes("Both helpers are back"))).toHaveLength(1);
    expect(recorder.events.some(e => e.type === "item.completed" && e.itemType === "assistant_text" && e.text.includes("Still waiting on the draft"))).toBe(true);
    expect(readFileSync(prompts, "utf8")).not.toContain("Your background helpers have finished");
  });

  it("reports helpers stopped by the person's stop", async () => {
    await create("puppies", { FAKE_CLAUDE_PUPPIES_GATE: join(scratch, "never") });
    await instance.adapter.sendTurn({ threadId: "t-stop-puppies", text: "Check these notes" });
    await recorder.until(e => e.type === "item.completed" && e.itemType === "assistant_text" && e.text.includes("working now"));
    await instance.adapter.interruptTurn("t-stop-puppies");
    expect(await recorder.until(e => e.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "interrupted" });
    expect(recorder.events.filter(e => e.type === "helper.updated" && e.helper.state === "stopped")).toHaveLength(2);
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "runtime.notice", message: "2 helpers stopped when this turn ended." }));
    expect(recorder.events.flatMap(e => e.type === "runtime.error" ? [e.message] : [])).toEqual([]);
    const ended = recorder.events.findIndex(e => e.type === "turn.completed");
    const nativeStates = new Map(recorder.events.slice(0, ended).flatMap(e => e.type === "native.observed" && e.observation.kind === "actor" && e.observation.actor.kind !== "parent" ? [[e.observation.actor.id, e.observation.actor.state] as const] : []));
    expect(nativeStates.size).toBeGreaterThan(1);
    expect([...nativeStates.values()]).toEqual(Array(nativeStates.size).fill("stopped"));
  });

  it("stops only the helper that reached the time limit, says so once for each, and lets the turn carry on", async () => {
    await create("puppies", { FAKE_CLAUDE_PUPPIES_GATE: join(scratch, "never"), LATERDOG_HELPERS_MAX_MS: "1000" });
    await instance.adapter.sendTurn({ threadId: "t-limit-puppies", text: "Check these notes" });
    expect(await recorder.until(e => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(recorder.events.flatMap(e => e.type === "runtime.notice" ? [e.message] : [])).toEqual([
      helperStoppedAtLimitLine("Survey the notes", 1_000),
      helperStoppedAtLimitLine("Draft and check", 1_000),
    ]);
    expect(recorder.events.flatMap(e => e.type === "runtime.error" ? [e.message] : [])).toEqual([]);
    const heard = recorder.events.flatMap(e => e.type === "item.completed" && e.itemType === "assistant_text" ? [e.text] : []);
    for (const label of ["Survey the notes", "Draft and check"]) {
      expect(heard.some(text => text.includes(helperStoppedNote(label, 1_000, label === "Survey the notes" ? 1 : 2)))).toBe(true);
    }
  });

  it("ends the turn when a dog keeps restarting jobs that run into the limit", async () => {
    await create("puppies", { FAKE_CLAUDE_PUPPIES_GATE: join(scratch, "never"), FAKE_CLAUDE_PUPPIES_RESTARTS: "1", LATERDOG_HELPERS_MAX_MS: "1000" });
    await instance.adapter.sendTurn({ threadId: "t-limit-restarts", text: "Check these notes" });
    expect(await recorder.until(e => e.type === "turn.completed", 20_000)).toMatchObject({ ok: true });
    const heard = recorder.events.flatMap(e => e.type === "item.completed" && e.itemType === "assistant_text" ? [e.text] : []);
    expect(heard.filter(text => text.startsWith("Heard: ") && text.includes("do not start this work again")).length).toBeGreaterThan(0);
    expect(recorder.events.filter(e => e.type === "runtime.notice").length).toBeLessThanOrEqual(6);
  });

  it("carries a held turn on when the engine says nothing after a stop", async () => {
    await create("puppies", { FAKE_CLAUDE_PUPPIES_GATE: join(scratch, "never"), FAKE_CLAUDE_PUPPIES_SILENT_STOP: "1", LATERDOG_HELPERS_MAX_MS: "1000", LATERDOG_HELPER_STOP_WAIT_MS: "200" });
    await instance.adapter.sendTurn({ threadId: "t-silent-puppies", text: "Check these notes" });
    expect(await recorder.until(e => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "item.completed", itemType: "assistant_text", text: expect.stringContaining("Both helpers are back") }));
    expect(recorder.events.flatMap(e => e.type === "runtime.error" ? [e.message] : [])).toEqual([]);
  });

  it("stops the turn with a single line when a helper over the time limit will not stop", async () => {
    await create("puppies", { FAKE_CLAUDE_PUPPIES_GATE: join(scratch, "never"), FAKE_CLAUDE_PUPPIES_DEAF: "1", LATERDOG_HELPERS_MAX_MS: "1000", LATERDOG_HELPER_STOP_WAIT_MS: "200" });
    await instance.adapter.sendTurn({ threadId: "t-deaf-puppies", text: "Check these notes" });
    expect(await recorder.until(e => e.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "interrupted" });
    expect(recorder.events.filter(e => e.type === "runtime.error")).toEqual([expect.objectContaining({ message: helperWouldNotStopLine("Survey the notes", 1_000), written: true })]);
    expect(recorder.events.flatMap(e => e.type === "runtime.notice" ? [e.message] : [])).toEqual([]);
  });

  it("tells of helpers stopped when the person stops a turn on a warm engine as a notice, and writes no error", async () => {
    const gate = join(scratch, "warm-stop-helpers-finish");
    const starts = join(scratch, "warm-stop-starts.txt");
    await create("puppies", { FAKE_CLAUDE_PUPPIES_GATE: gate, FAKE_CLAUDE_PUPPIES_STAGGER_MS: "10", FAKE_CLAUDE_STARTS: starts });
    const first = await instance.adapter.sendTurn({ threadId: "t-warm-stop-puppies", text: "Check these notes" });
    await recorder.until(e => e.type === "item.completed" && e.itemType === "assistant_text" && e.text.includes("working now"));
    writeFileSync(gate, "done");
    expect(await recorder.until(e => e.type === "turn.completed" && e.turnId === first.turnId)).toMatchObject({ ok: true });
    rmSync(gate);
    const second = await instance.adapter.sendTurn({ threadId: "t-warm-stop-puppies", text: "Check them again" });
    await recorder.until(e => e.type === "item.completed" && e.itemType === "assistant_text" && e.turnId === second.turnId && e.text.includes("working now"));
    expect(readFileSync(starts, "utf8").trim().split("\n")).toHaveLength(1);
    await instance.adapter.interruptTurn("t-warm-stop-puppies");
    expect(await recorder.until(e => e.type === "turn.completed" && e.turnId === second.turnId)).toMatchObject({ ok: false, stopReason: "interrupted" });
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "runtime.notice", turnId: second.turnId, message: "2 helpers stopped when this turn ended." }));
    expect(recorder.events.flatMap(e => e.type === "runtime.error" ? [e.message] : [])).toEqual([]);
  });

  it("keeps a chat off the pool for a while once its pool engine is closed under it while its helpers work", async () => {
    const starts = join(scratch, "pool-helpers-starts.txt");
    await create("puppies", { FAKE_CLAUDE_PUPPIES_GATE: join(scratch, "never"), FAKE_CLAUDE_STARTS: starts });
    await instance.adapter.sendTurn({ threadId: "t-pool-helpers", botId: "bot-pool-helpers", text: "Check these notes" });
    await recorder.until(e => e.type === "item.completed" && e.itemType === "assistant_text" && e.text.includes("working now"));
    notePoolLoss("bot-pool-helpers", "t-pool-helpers", "pool closed the engine: disk_full");
    const [engine] = readFileSync(starts, "utf8").trim().split("\n").map(Number);
    process.kill(engine!, "SIGKILL");
    expect(await recorder.until(e => e.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    expect(recorder.events.filter(e => e.type === "runtime.error").map(e => e.message)).toEqual(["2 helpers stopped when the shared engine machine ran short of disk space and closed this chat's engine, whose scratch folder was the largest."]);
    expect(poolAvoided("bot-pool-helpers", "t-pool-helpers")).toBe(true);
  });

  it("keeps helpers the pool's close ended as an error even when the person also stops the turn", async () => {
    await create("puppies", { FAKE_CLAUDE_PUPPIES_GATE: join(scratch, "never") });
    await instance.adapter.sendTurn({ threadId: "t-pool-stop-helpers", botId: "bot-pool-stop-helpers", text: "Check these notes" });
    await recorder.until(e => e.type === "item.completed" && e.itemType === "assistant_text" && e.text.includes("working now"));
    notePoolLoss("bot-pool-stop-helpers", "t-pool-stop-helpers", "pool closed the engine: disk_full");
    await instance.adapter.interruptTurn("t-pool-stop-helpers");
    expect(await recorder.until(e => e.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "interrupted" });
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "runtime.error", message: "2 helpers stopped when the shared engine machine ran short of disk space and closed this chat's engine, whose scratch folder was the largest." }));
    expect(recorder.events.some(e => e.type === "runtime.notice" && e.message.includes("helpers stopped"))).toBe(false);
  });

  it("does not end the current turn or its approvals on a background-task result", async () => {
    const gate = join(scratch, "finish-parent");
    await create("background-result", { FAKE_CLAUDE_FINISH_GATE: gate });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-background-result", text: "hi" });
    await recorder.until((e) => e.type === "content.delta" && e.delta === "parent still working");
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(0);
    expect(instance.adapter.hasSession("t-background-result")).toBe(true);
    const conn = await connectSocket(permissionSocketPath("t-background-result"));
    try {
      const answer = answerQueue(conn)();
      conn.write(JSON.stringify({ t: "ask", id: "network-after-background", tool: "WebFetch", input: { url: "https://example.com" } }) + "\n");
      await recorder.until((e) => e.type === "request.opened" && e.requestId === "network-after-background");
      await expect(instance.adapter.respondToRequest("t-background-result", "network-after-background", { behavior: "allow" })).resolves.toBe("allowed-once");
      await expect(answer).resolves.toMatchObject({ behavior: "allow" });
      writeFileSync(gate, "finish");
      await recorder.until((e) => e.type === "turn.completed");
      expect(recorder.events.filter((e) => e.type === "turn.completed")).toEqual([
        expect.objectContaining({ turnId, ok: true, cost: 0.01 }),
      ]);
    } finally {
      conn.destroy();
    }
  });

  it("mounts custom MCP servers without pre-allowing their tools", async () => {
    await create();
    const dump = join(scratch, "custom-mcp.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({
      threadId: "t-custom-mcp",
      text: "hi",
      integrations: {
        custom: {
          notes: { command: "npx", args: ["-y", "@x/notes-mcp"], env: { NOTES_TOKEN: "tok-notes" } },
          constructor: { command: "fixture-constructor", args: [], env: {} },
        },
        agents: {
          command: process.execPath,
          args: ["/fake/agents-proxy.js"],
          env: { LATERDOG_HARNESS_URL: "http://127.0.0.1:1", LATERDOG_BOT_ID: "b1", LATERDOG_COMMS_TOKEN: "tok", LATERDOG_TURN_DEPTH: "0" },
        },
      },
    });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(JSON.parse(seen.mcpConfig.mcpServers.notes.env.LATERDOG_GATE_UPSTREAM)).toMatchObject({
      command: "npx",
      args: ["-y", "@x/notes-mcp"],
      env: { NOTES_TOKEN: "tok-notes" },
    });
    expect(JSON.parse(seen.mcpConfig.mcpServers.constructor.env.LATERDOG_GATE_UPSTREAM)).toMatchObject({ command: "fixture-constructor" });
    const allowed = seen.argv[seen.argv.indexOf("--allowedTools") + 1];
    expect(allowed).toContain("mcp__agents");
    expect(allowed).not.toContain("mcp__notes");
    expect(allowed).not.toContain("mcp__constructor");
    expect(JSON.stringify(seen.argv)).not.toContain("tok-notes");
  });

  it("passes normalized available and denied built-in tool sets to Claude", async () => {
    await create(undefined, {}, {
      tools: ["Read", "WebFetch"],
      disallowedTools: ["Bash(git *)", "Edit"],
    });
    const dump = join(scratch, "tool-scope.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-tool-scope", text: "inspect" });
    await recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--tools") + 1]).toBe("Read,WebFetch");
    expect(seen.argv[seen.argv.indexOf("--disallowedTools") + 1]).toBe("Bash(git *),Edit");
  });

  it("keeps one plan: a dog with set_plan cannot also write the engine's own task list", async () => {
    await create(undefined, {}, { disallowedTools: ["Edit"] });
    const dump = join(scratch, "one-plan.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-one-plan", text: "plan", integrations: { agents: { command: process.execPath, args: ["/fake/agents-proxy.js"], env: { LATERDOG_BOT_ID: "b1" } } } });
    await recorder.until((event) => event.type === "turn.completed");
    const withPlan = JSON.parse(readFileSync(dump, "utf8"));
    expect(withPlan.argv[withPlan.argv.indexOf("--disallowedTools") + 1]).toBe("Edit,TodoWrite,TaskCreate,TaskGet,TaskList,TaskUpdate");
    recorder.events.length = 0;
    await instance.adapter.sendTurn({ threadId: "t-no-set-plan", text: "plan" });
    await recorder.until((event) => event.type === "turn.completed");
    const without = JSON.parse(readFileSync(dump, "utf8"));
    expect(without.argv[without.argv.indexOf("--disallowedTools") + 1]).toBe("Edit");
  });

  it("leaves the engine's own plan tools to a dog whose tool scope has no set_plan", async () => {
    await create(undefined, {}, { disallowedTools: ["Edit"] });
    const dump = join(scratch, "no-plan-in-scope.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const agents = { agents: { command: process.execPath, args: ["/fake/agents-proxy.js"], env: { LATERDOG_BOT_ID: "b1" } } };
    await instance.adapter.sendTurn({ threadId: "t-scope-without-plan", text: "plan", integrations: agents, toolScope: { allow: ["native:*", "mcp:agents:list_bots"] } });
    await recorder.until((event) => event.type === "turn.completed");
    const scoped = JSON.parse(readFileSync(dump, "utf8"));
    expect(scoped.argv[scoped.argv.indexOf("--disallowedTools") + 1]).toBe("Edit");
    recorder.events.length = 0;
    await instance.adapter.sendTurn({ threadId: "t-scope-with-plan", text: "plan", integrations: agents, toolScope: { allow: ["native:*", "mcp:agents:set_plan"] } });
    await recorder.until((event) => event.type === "turn.completed");
    const withPlan = JSON.parse(readFileSync(dump, "utf8"));
    expect(withPlan.argv[withPlan.argv.indexOf("--disallowedTools") + 1]).toBe("Edit,TodoWrite,TaskCreate,TaskGet,TaskList,TaskUpdate");
  });

  it("passes an explicit empty available set to disable every Claude built-in", async () => {
    await create(undefined, {}, { tools: [], disallowedTools: [] });
    const dump = join(scratch, "no-builtins.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-no-builtins", text: "reply only" });
    await recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--tools") + 1]).toBe("");
    expect(seen.argv).not.toContain("--disallowedTools");
  });

  it("mounts the user's connected apps and claims the capability that gates them", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    expect(instance.adapter.capabilities.composioMcp).toBe(true);
    await instance.adapter.sendTurn({
      threadId: "t-composio",
      text: "hi",
      integrations: {
        composio: {
          command: process.execPath,
          args: ["/tmp/connector-proxy.js"],
          env: { LATERDOG_CONNECTOR_UPSTREAM_URL: "https://example.test/mcp" },
        },
      },
    });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.composio).toMatchObject({
      command: process.execPath,
      args: ["/tmp/connector-proxy.js"],
      env: { LATERDOG_CONNECTOR_UPSTREAM_URL: "https://example.test/mcp" },
    });
    expect(JSON.stringify(seen.argv)).not.toContain("ak_test");
    expect(seen.argv[seen.argv.indexOf("--allowedTools") + 1]).toContain("mcp__composio");
  });

  it.each([
    ["a completed turn", "happy"],
    ["a crashed turn", "exit-early"],
  ])("deletes the mcp config file after %s", async (_label, mode) => {
    await create(mode);
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({
      threadId: "t-cleanup",
      text: "hi",
      integrations: {
        composio: {
          command: process.execPath,
          args: ["/tmp/connector-proxy.js"],
          env: { LATERDOG_CONNECTOR_UPSTREAM_URL: "https://example.test/mcp" },
        },
      },
    });
    await recorder.until((e) => e.type === "turn.completed");

    const configPath = (() => {
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      return seen.argv[seen.argv.indexOf("--mcp-config") + 1] as string;
    })();
    expect(configPath).toMatch(/laterdog-mcp-/);
    expect(existsSync(configPath)).toBe(false);
    expect(existsSync(dirname(configPath))).toBe(false);
  });

  it("deletes a running turn's launch files when the driver is put away, without waiting for its program to exit", async () => {
    await create("hang");
    const dump = join(scratch, "dump-put-away.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-put-away", text: "go", system: "You are Testy." });
    await expect.poll(() => existsSync(dump), { timeout: 5_000 }).toBe(true);
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const launchDirs = ["--mcp-config", "--append-system-prompt-file"].map((flag) => dirname(seen.argv[seen.argv.indexOf(flag) + 1] as string));
    expect(launchDirs.map((dir) => existsSync(dir))).toEqual([true, true]);
    await instance.dispose();
    expect(launchDirs.map((dir) => existsSync(dir))).toEqual([false, false]);
  });

  it("mounts local CUA without pre-allowing its computer namespace", async () => {
    await create();
    const dump = join(scratch, "local-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({
      threadId: "t-local",
      text: "inspect the desktop",
      integrations: {
        localComputer: {
          command: "/opt/cua driver/cua-driver",
          args: ["mcp", "--embedded", "--socket", "/run/user/1000/driver.sock"],
          env: { CUA_DRIVER_EMBEDDED: "1" },
          platform: "linux",
          generation: "generation-1",
          scope: "local-computer",
        },
      },
    });
    await recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.computer).toEqual({
      command: "/opt/cua driver/cua-driver",
      args: ["mcp", "--embedded", "--socket", "/run/user/1000/driver.sock"],
      env: { CUA_DRIVER_EMBEDDED: "1" },
    });
    const allowed = seen.argv[seen.argv.indexOf("--allowedTools") + 1];
    expect(allowed).not.toContain("mcp__computer");
    expect(instance.adapter.capabilities.localComputerMcp).toBe(true);
  });

  it("resumes with --resume when a cursor exists and reports that session id", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const image = Buffer.from([0x47, 0x49, 0x46, 0x38]);
    const imagePath = join(scratch, "resume.gif");
    writeFileSync(imagePath, image);

    await instance.adapter.sendTurn({
      threadId: "t-resume",
      text: "",
      images: [{ path: imagePath, mime: "image/gif", bytes: image.length }],
      resumeCursor: "sess-123",
    });
    const started = await recorder.until((e) => e.type === "session.started");
    expect(started).toMatchObject({ sessionId: "sess-123" });

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("--resume");
    expect(seen.argv).not.toContain("--session-id");
    expect(seen.prompt.message.content).toEqual([
      {
        type: "image",
        source: { type: "base64", media_type: "image/gif", data: image.toString("base64") },
      },
    ]);
  });

  it("rejects a second turn while one is in flight", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-busy", text: "one" });
    await expect(instance.adapter.sendTurn({ threadId: "t-busy", text: "two" })).rejects.toThrow(/already running/);
    await expect(instance.adapter.sendTurn({ threadId: "t-busy", text: "reset", sessionReset: true })).rejects.toThrow(/already running/);
    expect(instance.adapter.hasSession("t-busy")).toBe(true);
    await instance.adapter.interruptTurn("t-busy");
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("waits for a stopped turn's process to be gone before the next turn, instead of refusing it", async () => {
    const release = join(scratch, "slow-stop-release");
    const dump = join(scratch, "slow-stop-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await create("hang", { FAKE_CLAUDE_EXIT_DELAY_MS: "700", FAKE_CLAUDE_RELEASE: release });
    const threadId = "t-slow-stop";
    const first = await instance.adapter.sendTurn({ threadId, text: "first" });
    await recorder.until((e) => e.type === "session.started" && e.turnId === first.turnId);
    const firstPid = dumpedPid(dump);
    void instance.adapter.interruptTurn(threadId);
    const second = instance.adapter.sendTurn({ threadId, text: "second" });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId)).toMatchObject({ ok: false, stopReason: "interrupted" });
    writeFileSync(release, "go");
    const { turnId } = await second;
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true });
    expect(dumpedPid(dump)).not.toBe(firstPid);
    const order = recorder.events.filter((e) => (e.type === "turn.completed" && e.turnId === first.turnId) || (e.type === "turn.started" && e.turnId === turnId));
    expect(order.map((e) => e.type)).toEqual(["turn.completed", "turn.started"]);
  });

  it("resumes the next turn on a fresh process when the warm one is gone before it takes it", async () => {
    const gone = join(scratch, "gone-after-turn");
    const dump = join(scratch, "gone-after-turn-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await create(undefined, { FAKE_CLAUDE_GONE_AFTER_TURN: gone });
    const threadId = "t-gone-after-turn";
    const first = await instance.adapter.sendTurn({ threadId, text: "first" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const firstPid = dumpedPid(dump);
    const argv: string[] = JSON.parse(readFileSync(dump, "utf8")).argv;
    const sessionId = argv[argv.indexOf("--session-id") + 1];
    await expect.poll(() => existsSync(`${gone}.closed`)).toBe(true);
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "second", resumeCursor: sessionId });
    if (process.platform !== "win32") {
      expect(readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8")).toContain('"close":"stdin write failed"');
    }
    writeFileSync(gone, "go");
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true });
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.pid).not.toBe(firstPid);
    expect(seen.argv[seen.argv.indexOf("--resume") + 1]).toBe(sessionId);
    expect(seen.prompt.message.content).toBe("second");
    expect(recorder.events.filter((e) => e.type === "runtime.error" || e.type === "turn.retrying")).toEqual([]);
  });

  it.each([false, true])("interrupt kills the turn and settles it as interrupted, not hung (retained: %s)", async (retained) => {
    const gate = join(scratch, "stop-interrupt.gate");
    const dump = join(scratch, "stop-interrupt-dump.json");
    await create("slow", { FAKE_CLAUDE_SLOW_FINISH_GATE: gate, FAKE_CLAUDE_DUMP: dump });
    const threadId = `t-int-${retained}`;
    let retainedPid: number | undefined;
    if (retained) {
      writeFileSync(gate, "finish");
      const first = await instance.adapter.sendTurn({ threadId, text: "first" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
      rmSync(gate);
      retainedPid = dumpedPid(dump);
    }
    const running = await instance.adapter.sendTurn({ threadId, text: "go" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool" && e.turnId === running.turnId);
    const spawnedItsOwnProcess = dumpedPid(dump) !== retainedPid;
    expect(spawnedItsOwnProcess).toBe(!retained);

    await instance.adapter.interruptTurn(threadId);
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === running.turnId);
    expect(done).toMatchObject({ ok: false, stopReason: "interrupted" });
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
  });

  it.each([false, true])("refuses steering and retires approvals after interrupt before process exit (retained=%s)", async (retained) => {
    const finishGate = join(scratch, "finish-gate");
    const dump = join(scratch, "interrupt-dump.json");
    await create("slow", { FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate, FAKE_CLAUDE_DUMP: dump });
    const threadId = `t-stop-steer-${retained ? "retained" : "fresh"}`;
    if (retained) {
      writeFileSync(finishGate, "finish");
      const first = await instance.adapter.sendTurn({ threadId, text: "first" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
      rmSync(finishGate);
    }
    const running = await instance.adapter.sendTurn({ threadId, text: "stop this turn" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool" && e.turnId === running.turnId);
    const stoppedPid = JSON.parse(readFileSync(dump, "utf8")).pid;
    const conn = await connectSocket(permissionSocketPath(threadId));
    const nextAnswer = answerQueue(conn);
    const kill = procs.killCliTree;
    const delayedKill = vi.spyOn(procs, "killCliTree").mockImplementation(async () => false);
    try {
      const pendingAnswer = nextAnswer();
      conn.write(JSON.stringify({ t: "ask", id: "before-stop", tool: "Bash", input: { command: "sleep 60" } }) + "\n");
      await recorder.until((e) => e.type === "request.opened" && e.requestId === "before-stop");
      const openedBefore = recorder.events.filter((e) => e.type === "request.opened").length;
      await instance.adapter.interruptTurn(threadId);
      expect(instance.adapter.hasSession(threadId)).toBe(true);
      await expect(instance.adapter.steer!(threadId, "replacement")).resolves.toBe("refused");
      expect(recorder.events).toContainEqual(expect.objectContaining({
        type: "request.resolved", requestId: "before-stop", behavior: "deny", source: "system",
      }));
      await expect(pendingAnswer).resolves.toMatchObject({ id: "before-stop", behavior: "deny" });
      const lateAnswer = nextAnswer();
      conn.write(JSON.stringify({ t: "ask", id: "after-stop", tool: "Bash", input: { command: "echo too late" } }) + "\n");
      await expect(lateAnswer).resolves.toMatchObject({ id: "after-stop", behavior: "deny", message: "later.dog: the turn ended" });
      expect(recorder.events.filter((e) => e.type === "request.opened")).toHaveLength(openedBefore);
      await expect(instance.adapter.respondToRequest(threadId, "after-stop", { behavior: "allow" })).resolves.toBe("unavailable");
    } finally {
      conn.destroy();
      const children = delayedKill.mock.calls.map(([child]) => child);
      delayedKill.mockRestore();
      for (const child of children) kill(child);
    }
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === running.turnId);

    writeFileSync(finishGate, "finish");
    const replacement = await instance.adapter.sendTurn({ threadId, text: "replacement" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === replacement.turnId);
    expect(JSON.parse(readFileSync(dump, "utf8")).pid).not.toBe(stoppedPid);
    expect(recorder.events).toContainEqual(expect.objectContaining({
      type: "item.completed", turnId: replacement.turnId, text: "reply to: replacement",
    }));
  });

  it.each([false, true])("rechecks an unconfirmed stop before the next turn, with one plain notice (retained: %s)", async (retained) => {
    const gate = join(scratch, "unconfirmed-stop.gate");
    await create("slow", { FAKE_CLAUDE_SLOW_FINISH_GATE: gate });
    const threadId = `t-unconfirmed-stop-${retained}`;
    if (retained) {
      writeFileSync(gate, "finish");
      const first = await instance.adapter.sendTurn({ threadId, text: "first" });
      await recorder.until((event) => event.type === "turn.completed" && event.turnId === first.turnId);
      rmSync(gate);
    }
    const running = await instance.adapter.sendTurn({ threadId, text: "stop it" });
    await recorder.until((event) => event.type === "item.completed" && event.itemType === "tool" && event.turnId === running.turnId);
    const kill = procs.killCliTree;
    const unconfirmed = vi.spyOn(procs, "killCliTree").mockImplementation(async (child) => {
      await kill(child, 0);
      return false;
    });
    try {
      await instance.adapter.interruptTurn(threadId);
      const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === running.turnId);
      expect(done).toMatchObject({ ok: false, stopReason: "interrupted" });
      expect(instance.adapter.hasSession(threadId)).toBe(false);
      await instance.adapter.interruptTurn(threadId);
      await expect(instance.adapter.sendTurn({ threadId, text: "retry while the stop is unconfirmed" }))
        .rejects.toThrow("The previous engine stop was not confirmed.");
    } finally {
      unconfirmed.mockRestore();
    }
    expect(recorder.events.filter((event) => event.type === "turn.completed" && event.turnId === running.turnId)).toHaveLength(1);
    expect(recorder.events.filter((event) => event.type === "runtime.notice")).toEqual([
      expect.objectContaining({ message: leftoverProgramsNotice("Claude Code"), leftRunning: { engine: "Claude Code", group: expect.any(Number) } }),
    ]);
    expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([]);

    writeFileSync(gate, "finish");
    const replacement = await instance.adapter.sendTurn({ threadId, text: "replacement" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === replacement.turnId);
    expect(recorder.events.filter((event) => event.type === "runtime.notice")).toHaveLength(1);
  });

  it("a message sent mid-turn is steered into the running turn", async () => {
    const finishGate = join(scratch, "steer-finish.gate");
    const received = join(scratch, "steer-received");
    await create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_STEER_RECEIVED: received,
    });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-steer", text: "first" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    expect(instance.adapter.capabilities.queueing).toBe(true);
    const onRead = vi.fn();
    await expect(instance.adapter.steer!("t-steer", "and also this", undefined, onRead)).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    expect(onRead).not.toHaveBeenCalled();
    writeFileSync(finishGate, "finish");
    await recorder.until((e) => e.type === "turn.completed");
    expect(onRead).toHaveBeenCalledTimes(1);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    const reply = recorder.events.find(
      (e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text.startsWith("reply to:"),
    ) as { text: string };
    expect(reply.text).toContain("steered: and also this");
    expect(recorder.events.every((e) => e.turnId === turnId)).toBe(true);
    await expect(instance.adapter.steer!("t-steer", "late")).resolves.toBe("refused");
  });

  it("keeps the turn open while a steered message the CLI could not fold runs as its next native turn", async () => {
    const finishGate = join(scratch, "late-steer-first.gate");
    const continuationGate = join(scratch, "late-steer-continuation.gate");
    const received = join(scratch, "late-steer-received");
    await create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_STEER_RECEIVED: received,
    });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-late-steer", text: "first" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(instance.adapter.steer!("t-late-steer", "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(continuationGate, "finish");
    writeFileSync(finishGate, "finish");
    const answered = await recorder.until(
      (e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text === "reply to: and also this",
    );
    const completed = await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.indexOf(completed)).toBeGreaterThan(recorder.events.indexOf(answered));
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "session.started")).toHaveLength(2);
    expect(recorder.events.every((e) => e.turnId === turnId)).toBe(true);
    expect(completed).toMatchObject({ ok: true, cost: 0.02, usage: { input: 24, output: 10, cachedInput: 4 } });
    await expect(instance.adapter.steer!("t-late-steer", "late")).resolves.toBe("refused");
  });

  it("books a steered continuation on a retained process's second turn at that turn's share", async () => {
    const finishGate = join(scratch, "retained-steer-finish.gate");
    const continuationGate = join(scratch, "retained-steer-continuation.gate");
    const received = join(scratch, "retained-steer-received");
    const dump = join(scratch, "retained-steer-dump.json");
    await create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_STEER_RECEIVED: received,
      FAKE_CLAUDE_DUMP: dump,
    });
    const threadId = "t-retained-steer";
    writeFileSync(finishGate, "finish");
    const first = await instance.adapter.sendTurn({ threadId, text: "first" });
    const firstDone = await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    expect(firstDone).toMatchObject({ ok: true, cost: 0.01 });
    const launch = dumpedPid(dump);
    rmSync(finishGate);

    const second = await instance.adapter.sendTurn({ threadId, text: "second" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool" && e.turnId === second.turnId);
    await expect(instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(continuationGate, "finish");
    writeFileSync(finishGate, "finish");
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(dumpedPid(dump)).toBe(launch);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(2);
    expect(done).toMatchObject({ ok: true, cost: 0.02, usage: { input: 24, output: 10, cachedInput: 4 } });
  });

  it("holds on queued_turn_count 0 too: 2.1.282 reports 0 for words waiting on stdin, then runs them next", async () => {
    const finishGate = join(scratch, "zero-first.gate");
    const continuationGate = join(scratch, "zero-continuation.gate");
    const received = join(scratch, "zero-received");
    await create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_STEER_RECEIVED: received,
      FAKE_CLAUDE_QUEUED_TURN_COUNT: "zero",
    });
    const threadId = "t-late-steer-zero";
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "first" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(continuationGate, "finish");
    writeFileSync(finishGate, "finish");
    const answered = await recorder.until(
      (e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text === "reply to: and also this",
    );
    const completed = await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.indexOf(completed)).toBeGreaterThan(recorder.events.indexOf(answered));
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.every((e) => e.turnId === turnId)).toBe(true);
  });

  it("holds on the CLI's own queued_turn_count after a fold seam the steer had already missed", async () => {
    const finishGate = join(scratch, "count-first.gate");
    const continuationGate = join(scratch, "count-continuation.gate");
    const received = join(scratch, "count-received");
    await create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_SLOW_TAIL_TOOL: "1",
      FAKE_CLAUDE_STEER_RECEIVED: received,
      FAKE_CLAUDE_QUEUED_TURN_COUNT: "count",
    });
    const threadId = "t-late-steer-count";
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "first" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(continuationGate, "finish");
    writeFileSync(finishGate, "finish");
    const answered = await recorder.until(
      (e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text === "reply to: and also this",
    );
    const completed = await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.indexOf(completed)).toBeGreaterThan(recorder.events.indexOf(answered));
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "tool")).toHaveLength(4);
    expect(recorder.events.every((e) => e.turnId === turnId)).toBe(true);
  });

  it("holds for a steer that the next tool result did not take in, without the CLI's count", async () => {
    const finishGate = join(scratch, "seam-first.gate");
    const continuationGate = join(scratch, "seam-continuation.gate");
    const received = join(scratch, "seam-received");
    await create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_SLOW_TAIL_TOOL: "1",
      FAKE_CLAUDE_STEER_RECEIVED: received,
      FAKE_CLAUDE_QUEUED_TURN_COUNT: "zero",
    });
    const threadId = "t-late-steer-seam";
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "first" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(continuationGate, "finish");
    writeFileSync(finishGate, "finish");
    const answered = await recorder.until(
      (e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text === "reply to: and also this",
    );
    const completed = await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.indexOf(completed)).toBeGreaterThan(recorder.events.indexOf(answered));
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.every((e) => e.turnId === turnId)).toBe(true);
  });

  it("closes the turn at once on a steer the CLI echoed as taken in", async () => {
    const finishGate = join(scratch, "folded-first.gate");
    const received = join(scratch, "folded-received");
    await create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_SLOW_TAIL_TOOL: "1",
      FAKE_CLAUDE_STEER_RECEIVED: received,
      FAKE_CLAUDE_VERSION: "2.1.282",
    });
    const threadId = "t-folded-steer";
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "first" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(finishGate, "finish");
    const completed = await recorder.until((e) => e.type === "turn.completed");
    expect(completed).toMatchObject({ turnId, ok: true });
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    const nativeLog = readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8");
    expect(nativeLog).toContain('"isReplay":true');
    expect(nativeLog).not.toContain('"hold"');
  });

  it("holds a folded steer's result for the grace on a CLI that does not echo", async () => {
    process.env.FAKE_CLAUDE_STEER_GRACE_SCALE = "0.05";
    const finishGate = join(scratch, "folded-old-first.gate");
    const received = join(scratch, "folded-old-received");
    const dump = join(scratch, "folded-old-dump.json");
    await create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_SLOW_TAIL_TOOL: "1",
      FAKE_CLAUDE_STEER_RECEIVED: received,
      FAKE_CLAUDE_DUMP: dump,
      FAKE_CLAUDE_VERSION: "2.1.281",
    });
    await instance.snapshot();
    const threadId = "t-folded-steer-old";
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "first" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(finishGate, "finish");
    const completed = await recorder.until((e) => e.type === "turn.completed");
    expect(completed).toMatchObject({ turnId, ok: true });
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "session.started")).toHaveLength(1);
    expect(JSON.parse(readFileSync(dump, "utf8")).argv).not.toContain("--replay-user-messages");
    expect(readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8")).toContain('"hold"');
  });

  it("Stop during the held window, before the continuation's init, settles the one turn as interrupted", async () => {
    process.env.FAKE_CLAUDE_STEER_GRACE_SCALE = "5";
    const finishGate = join(scratch, "held-stop-first.gate");
    const continuationGate = join(scratch, "held-stop-continuation.gate");
    const initGate = join(scratch, "held-stop-init.gate");
    const received = join(scratch, "held-stop-received");
    await create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_LATE_STEER_INIT_GATE: initGate,
      FAKE_CLAUDE_STEER_RECEIVED: received,
    });
    const threadId = "t-held-stop";
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "first" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(finishGate, "finish");
    const nativeLog = join(NATIVE_DIR, `${threadId}.ndjson`);
    await expect.poll(() => existsSync(nativeLog) && readFileSync(nativeLog, "utf8").includes('"hold"')).toBe(true);
    expect(recorder.events.filter((e) => e.type === "session.started")).toHaveLength(1);
    expect(recorder.events.some((e) => e.type === "turn.completed")).toBe(false);
    await instance.adapter.interruptTurn(threadId);
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ turnId, ok: false, stopReason: "interrupted" });
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "session.started")).toHaveLength(1);
  });

  it("keeps a Stop in the held window an interrupt when the grace lapses before the CLI exits", async () => {
    process.env.FAKE_CLAUDE_STEER_GRACE_SCALE = "0.5";
    const finishGate = join(scratch, "held-slow-stop-first.gate");
    const continuationGate = join(scratch, "held-slow-stop-continuation.gate");
    const initGate = join(scratch, "held-slow-stop-init.gate");
    const received = join(scratch, "held-slow-stop-received");
    await create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_LATE_STEER_INIT_GATE: initGate,
      FAKE_CLAUDE_STEER_RECEIVED: received,
      FAKE_CLAUDE_EXIT_DELAY_MS: String(STEERED_CONTINUATION_GRACE_MS),
    });
    const threadId = "t-held-slow-stop";
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "first" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(finishGate, "finish");
    const nativeLog = join(NATIVE_DIR, `${threadId}.ndjson`);
    await expect.poll(() => existsSync(nativeLog) && readFileSync(nativeLog, "utf8").includes('"hold"')).toBe(true);
    await instance.adapter.interruptTurn(threadId);
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ turnId, ok: false, stopReason: "interrupted" });
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });

  it("gives a steer that lands while a result is held the whole grace", async () => {
    process.env.FAKE_CLAUDE_STEER_GRACE_SCALE = "1.5";
    const finishGate = join(scratch, "regrace-first.gate");
    const continuationGate = join(scratch, "regrace-continuation.gate");
    const initGate = join(scratch, "regrace-init.gate");
    const received = join(scratch, "regrace-received");
    await create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_LATE_STEER_INIT_GATE: initGate,
      FAKE_CLAUDE_STEER_RECEIVED: received,
    });
    const threadId = "t-held-regrace";
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "first" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(finishGate, "finish");
    const nativeLog = join(NATIVE_DIR, `${threadId}.ndjson`);
    await expect.poll(() => existsSync(nativeLog) && readFileSync(nativeLog, "utf8").includes('"hold"'), { interval: 20 }).toBe(true);
    const heldAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    await expect(instance.adapter.steer!(threadId, "and one more")).resolves.toBe("steered");
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, heldAt + 3_800 - Date.now())));
    writeFileSync(continuationGate, "finish");
    writeFileSync(initGate, "init");
    const second = await recorder.until(
      (e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text === "reply to: and one more",
    );
    const completed = await recorder.until((e) => e.type === "turn.completed");
    expect(completed).toMatchObject({ turnId, ok: true });
    expect(recorder.events.indexOf(completed)).toBeGreaterThan(recorder.events.indexOf(second));
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });

  it.each(["1", "keep_alive"])("closes a steered continuation that announces itself and then stays silent (%s)", async (silence) => {
    process.env.FAKE_CLAUDE_STEER_SILENCE_SCALE = "0.02";
    const finishGate = join(scratch, `silent-${silence}-first.gate`);
    const continuationGate = join(scratch, `silent-${silence}-continuation.gate`);
    const received = join(scratch, `silent-${silence}-received`);
    await create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_LATE_STEER_SILENT: silence,
      FAKE_CLAUDE_STEER_RECEIVED: received,
    });
    const threadId = `t-silent-continuation-${silence}`;
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "first" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(finishGate, "finish");
    await recorder.until(() => recorder.events.filter((e) => e.type === "session.started").length === 2);
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ turnId, ok: true, stopReason: "end_turn" });
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.some((e) => e.type === "runtime.error" && e.message.includes("steered"))).toBe(true);
    await expect(instance.adapter.steer!(threadId, "late")).resolves.toBe("refused");
  });

  it("Stop during a steered continuation settles the one turn as interrupted", async () => {
    const finishGate = join(scratch, "late-steer-stop-first.gate");
    const continuationGate = join(scratch, "late-steer-stop-continuation.gate");
    const received = join(scratch, "late-steer-stop-received");
    await create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_STEER_RECEIVED: received,
    });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-late-steer-stop", text: "first" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(instance.adapter.steer!("t-late-steer-stop", "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(finishGate, "finish");
    await expect.poll(() => recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "tool").length).toBe(2);
    await instance.adapter.interruptTurn("t-late-steer-stop");
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ turnId, ok: false, stopReason: "interrupted" });
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });

  it.each([false, true])("reuses the live process for the next compatible turn, explicit cursor: %s", async (withCursor) => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-live", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");
    const dumpBefore = dumpedPid(dump);
    const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const second = await instance.adapter.sendTurn({ threadId: "t-live", text: "two", ...(withCursor ? { resumeCursor: announced } : {}) });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(dumpedPid(dump)).toBe(dumpBefore);
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(2);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(2);
  });

  it("books each turn of a retained process at its own cost, not the process's running total", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const costs: unknown[] = [];
    let launch: number | undefined;
    for (const text of ["one", "two", "three"]) {
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-running-total", text });
      costs.push((await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId) as { cost?: unknown }).cost);
      launch ??= dumpedPid(dump);
      expect(dumpedPid(dump)).toBe(launch);
    }
    expect(costs).toEqual([0.01, 0.01, 0.01]);
  });

  it.each([false, true])("books a resumed session's first turn at its own cost, not the total the CLI restored (driver restarted: %s)", async (restarted) => {
    const costState = join(scratch, "cost-state");
    mkdirSync(costState);
    await create(undefined, { FAKE_CLAUDE_COST_STATE: costState });
    const threadId = `t-resumed-cost-${restarted}`;
    const first = await instance.adapter.sendTurn({ threadId, text: "one", system: "Before.", systemStable: "Before." });
    const firstDone = await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    if (restarted) {
      recorder.stop();
      await instance.dispose();
      await create(undefined, { FAKE_CLAUDE_COST_STATE: costState });
    }
    const second = await instance.adapter.sendTurn({ threadId, text: "two", system: "After.", systemStable: "After.", resumeCursor: announced });
    const secondDone = await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(JSON.parse(readFileSync(join(costState, `${announced}.json`), "utf8")).total).toBe(0.02);
    expect([firstDone, secondDone].map((e) => (e as { cost?: unknown }).cost)).toEqual([0.01, 0.01]);
  });

  it("measures a resumed process from the restored cost even when its first result has none", async () => {
    const costState = join(scratch, "cost-state-error");
    mkdirSync(costState);
    const dump = join(scratch, "resumed-error-dump.json");
    await create(undefined, { FAKE_CLAUDE_COST_STATE: costState, FAKE_CLAUDE_RESUMED_API_ERROR: "1", FAKE_CLAUDE_DUMP: dump });
    const threadId = "t-resumed-error-cost";
    const first = await instance.adapter.sendTurn({ threadId, text: "one", system: "Before.", systemStable: "Before." });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const failed = await instance.adapter.sendTurn({ threadId, text: "two", system: "After.", systemStable: "After.", resumeCursor: announced });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === failed.turnId)).toMatchObject({ ok: false, cost: null });
    const launch = dumpedPid(dump);
    const third = await instance.adapter.sendTurn({ threadId, text: "three", system: "After.", systemStable: "After.", resumeCursor: announced });
    const thirdDone = await recorder.until((e) => e.type === "turn.completed" && e.turnId === third.turnId);
    expect(dumpedPid(dump)).toBe(launch);
    expect(JSON.parse(readFileSync(join(costState, `${announced}.json`), "utf8")).total).toBe(0.02);
    expect(thirdDone).toMatchObject({ ok: true, cost: 0.01 });
  });

  it.each([false, true])("resets retained native context even with an old cursor supplied: %s", async (withCursor) => {
    await create();
    const dump = join(scratch, "reset.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const first = await instance.adapter.sendTurn({ threadId: "t-reset", text: "abandoned branch" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const previous = JSON.parse(readFileSync(dump, "utf8"));
    const oldSession = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;

    const second = await instance.adapter.sendTurn({
      threadId: "t-reset", text: "replacement history", sessionReset: true,
      ...(withCursor ? { resumeCursor: oldSession } : {}),
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    const replacement = JSON.parse(readFileSync(dump, "utf8"));
    expect(replacement.pid).not.toBe(previous.pid);
    expect(replacement.argv).not.toContain("--resume");
    expect(replacement.argv).not.toContain(oldSession);
    expect(replacement.prompt.message.content).toBe("replacement history");
    const newSession = (recorder.events.filter((e) => e.type === "session.started").at(-1) as { sessionId: string }).sessionId;
    expect(newSession).not.toBe(oldSession);

    const third = await instance.adapter.sendTurn({ threadId: "t-reset", text: "continue", resumeCursor: newSession });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === third.turnId);
    expect(JSON.parse(readFileSync(dump, "utf8")).pid).toBe(replacement.pid);
  });

  it("denies late broker asks between retained turns without opening a zombie card", async () => {
    await create();
    await instance.adapter.sendTurn({ threadId: "t-retained-late", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");

    const conn = await connectSocket(permissionSocketPath("t-retained-late"));
    const nextAnswer = answerQueue(conn);
    const opensBefore = recorder.events.filter((e) => e.type === "request.opened").length;
    const answer = nextAnswer();
    conn.write(JSON.stringify({ t: "ask", id: "ask-between", tool: "Bash", input: { command: "echo late" } }) + "\n");

    await expect(answer).resolves.toMatchObject({
      id: "ask-between",
      behavior: "deny",
      message: "later.dog: the turn ended",
    });
    expect(recorder.events.filter((e) => e.type === "request.opened")).toHaveLength(opensBefore);
    await expect(
      instance.adapter.respondToRequest("t-retained-late", "ask-between", { behavior: "allow" }),
    ).resolves.toBe("unavailable");
    conn.end();
  });

  it("replaces and resumes a live process when its spawn contract changes", async () => {
    await create();
    const dumpPath = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dumpPath;
    await instance.adapter.sendTurn({ threadId: "t-switch", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");
    rmSync(dumpPath);
    const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const second = await instance.adapter.sendTurn({
      threadId: "t-switch",
      text: "two",
      model: "claude-other",
      resumeCursor: announced,
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    const dump = JSON.parse(readFileSync(dumpPath, "utf8"));
    expect(dump.argv).toContain("--resume");
    expect(dump.argv).toContain("claude-other");
  });

  it("closes an idle session after the configured window", async () => {
    process.env.LATERDOG_CLAUDE_SESSION_IDLE_MIN_MS = "10000";
    process.env.LATERDOG_CLAUDE_SESSION_IDLE_MS = "10000";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-idle", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");
    process.env.FAKE_CLAUDE_DUMP = join(scratch, "idle-dump.json");
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 20_000;
      const log = join(NATIVE_DIR, "t-idle.ndjson");
      const check = () => {
        if (Date.now() > deadline) return reject(new Error("idle close was never logged"));
        try {
          if (readFileSync(log, "utf8").includes('"close":"idle"')) return resolve();
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") return reject(error);
        }
        setTimeout(check, 50);
      };
      check();
    });
    const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const second = await instance.adapter.sendTurn({ threadId: "t-idle", text: "two", resumeCursor: announced });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(JSON.parse(readFileSync(join(scratch, "idle-dump.json"), "utf8")).argv).toContain("--resume");
  }, 30_000);

  it("an exit before result becomes runtime.error + failed turn", async () => {
    await create("exit-early");
    await instance.adapter.sendTurn({ threadId: "t-crash", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");

    expect(done).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    const error = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(error.message).toContain("simulated crash");
  });

  it("auto-retries transient exits, then completes with exactly one final message", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "2";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    const dump = join(scratch, "retry-images.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const image = Buffer.from([0x52, 0x49, 0x46, 0x46]);
    const imagePath = join(scratch, "retry.webp");
    writeFileSync(imagePath, image);
    await create();
    const dispatch = await instance.adapter.sendTurn({
      threadId: "t-retry",
      text: "go",
      images: [{ path: imagePath, mime: "image/webp", bytes: image.length }],
    });

    const completed = await recorder.until((e) => e.type === "turn.completed" && e.ok === true);
    expect(completed.turnId).toBe(dispatch.turnId);
    const retries = recorder.events.filter((e) => e.type === "turn.retrying");
    expect(retries.map((e) => e.attempt)).toEqual([1, 2]);
    expect(retries.every((e) => e.delayMs > 0 && typeof e.reason === "string")).toBe(true);
    const replies = recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(replies).toHaveLength(1);
    expect(replies[0].turnId).toBe(dispatch.turnId);
    expect(JSON.parse(readFileSync(dump, "utf8")).prompt.message.content).toEqual([
      {
        type: "image",
        source: { type: "base64", media_type: "image/webp", data: image.toString("base64") },
      },
      { type: "text", text: "go" },
    ]);
  }, 20_000);

  it("consumes a context reset once and resumes the replacement on a transient retry", async () => {
    const dump = join(scratch, "reset-retry.json");
    const state = join(scratch, "reset-retry-count");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.FAKE_CLAUDE_TRANSIENTS = "1";
    process.env.FAKE_CLAUDE_STATE = state;
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    writeFileSync(state, "1");
    await create();
    const first = await instance.adapter.sendTurn({ threadId: "t-reset-retry", text: "old history" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const oldSession = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    writeFileSync(state, "0");
    const second = await instance.adapter.sendTurn({
      threadId: "t-reset-retry", text: "replacement history", sessionReset: true, resumeCursor: oldSession,
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    const sessionIds = recorder.events.filter((e) => e.type === "session.started" && e.turnId === second.turnId)
      .map((e) => (e as { sessionId: string }).sessionId);
    expect(new Set(sessionIds).size).toBe(1);
    expect(sessionIds[0]).not.toBe(oldSession);
    const retried = JSON.parse(readFileSync(dump, "utf8"));
    expect(retried.argv).toContain("--resume");
    expect(retried.argv[retried.argv.indexOf("--resume") + 1]).toBe(sessionIds[0]);
    expect(retried.prompt.message.content).toBe("replacement history");
    expect(recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === second.turnId))
      .toMatchObject([{ ok: true }]);
  });

  it("stops retrying at the attempt cap and settles the turn as failed", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "9";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-cap");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-cap", text: "go" });

    await recorder.until((e) => e.type === "turn.completed" && e.ok === false);
    const retries = recorder.events.filter((e) => e.type === "turn.retrying");
    expect(retries.map((e) => e.attempt)).toEqual([1, 2]);
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(true);
  }, 20_000);

  it("keeps the second retained turn's prompt and ACK identity across a retry", async () => {
    const state = join(scratch, "retained-launches");
    const dump = join(scratch, "retained-retry.json");
    process.env.FAKE_CLAUDE_TRANSIENTS = "1";
    process.env.FAKE_CLAUDE_STATE = state;
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    process.env.FAKE_CLAUDE_DUMP = dump;
    writeFileSync(state, "1");
    await create();
    const first = await instance.adapter.sendTurn({ threadId: "t-retained-retry", text: "first request" });
    await recorder.until(e => e.type === "turn.completed" && e.turnId === first.turnId);
    const firstPid = JSON.parse(readFileSync(dump, "utf8")).pid;
    writeFileSync(state, "0");
    const second = await instance.adapter.sendTurn({ threadId: "t-retained-retry", text: "second request" });
    expect(second.turnId).not.toBe(first.turnId);
    const retry = await recorder.until(e => e.type === "turn.retrying");
    expect(retry.turnId).toBe(second.turnId);
    const completed = await recorder.until(e => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(completed).toMatchObject({ ok: true });
    const recovered = JSON.parse(readFileSync(dump, "utf8"));
    expect(recovered.pid).not.toBe(firstPid);
    expect(recovered.prompt.message.content).toBe("second request");
    expect(recorder.events.filter(e => e.type === "turn.completed")).toHaveLength(2);
  }, 20_000);

  it("gives a later turn on the same thread a fresh retry budget", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "9";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-fresh-budget");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await create();

    await instance.adapter.sendTurn({ threadId: "t-fresh-budget", text: "one" });
    const firstDone = await recorder.until((e) => e.type === "turn.completed");
    await instance.adapter.sendTurn({ threadId: "t-fresh-budget", text: "two" });
    await recorder.until((e) => e.type === "turn.completed" && e.eventId !== firstDone.eventId);

    expect(recorder.events.filter((e) => e.type === "turn.retrying").map((e) => e.attempt)).toEqual([1, 2, 1, 2]);
  }, 20_000);

  it("never retries a terminal (auth-shaped) exit", async () => {
    await create("exit-early");
    await instance.adapter.sendTurn({ threadId: "t-terminal", text: "go" });

    await recorder.until((e) => e.type === "turn.completed" && e.ok === false);
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
  }, 20_000);

  it("never retries after assistant text already streamed (duplicate-text hazard)", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "9";
    process.env.FAKE_CLAUDE_PARTIAL_FAILS = "1";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-partial");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-partial", text: "go" });

    await recorder.until((e) => e.type === "turn.completed" && e.ok === false);
    expect(recorder.events.some((e) => e.type === "content.delta" && e.streamKind === "assistant_text")).toBe(true);
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
  }, 20_000);

  it("an interrupt during the retry backoff cancels cleanly without a zombie relaunch", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "9";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-cancel");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "60";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-cancel-backoff", text: "go" });

    await recorder.until((e) => e.type === "turn.retrying");
    await instance.adapter.interruptTurn("t-cancel-backoff");
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toHaveLength(0);
  }, 30_000);

  it("an interrupt during the relaunch window (after backoff, before the new process) still stops the turn", async () => {
    const probe = vi.spyOn(localInject, "probeLocalInjects").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return [];
    });
    try {
      process.env.FAKE_CLAUDE_TRANSIENTS = "1";
      process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-relaunch-window");
      process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
      await create("hang");
      const threadId = "t-stop-relaunch-window";
      await instance.adapter.sendTurn({ threadId, text: "go", model: "custom-slow-model" });
      await recorder.until((e) => e.type === "turn.retrying");
      const deadline = Date.now() + 5_000;
      while (probe.mock.calls.length < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      expect(probe.mock.calls.length).toBe(2);
      await instance.adapter.interruptTurn(threadId);

      const done = await Promise.race([
        recorder.until((e) => e.type === "turn.completed"),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000)),
      ]);
      expect(done).toMatchObject({ ok: false, stopReason: "interrupted" });
      expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
      expect(instance.adapter.hasSession(threadId)).toBe(false);
    } finally {
      probe.mockRestore();
    }
  }, 30_000);


  it("skips malformed protocol lines without losing the turn", async () => {
    await create("malformed");
    await instance.adapter.sendTurn({ threadId: "t-noise", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
  });

  it("a missing binary surfaces as spawn_error, and snapshot says unavailable", async () => {
    instance = await ClaudeDriver.create({
      instanceId: "claude-missing",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: join(scratch, "does-not-exist"), permissionMode: "acceptEdits" },
    });
    recorder = recordEvents(instance.adapter);

    await instance.adapter.sendTurn({ threadId: "t-missing", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "spawn_error" });

    expect(await instance.snapshot()).toMatchObject({ state: "unavailable" });
  });

  it("tags each ask with whether the CLI's own reviewer is running, read from init", async () => {
    process.env.FAKE_CLAUDE_AUTO_UNAVAILABLE_MODELS = "claude-haiku-4-5";
    await create("hang", {}, { permissionMode: "bypassPermissions" });
    const raise = async (threadId: string, id: string) => {
      const conn = connect(permissionSocketPath(threadId));
      await new Promise<void>((resolve, reject) => {
        conn.on("connect", resolve);
        conn.on("error", reject);
      });
      conn.write(JSON.stringify({ t: "ask", id, tool: "Bash", input: { command: "wc -l notes.md" } }) + "\n");
      const opened = await recorder.until((e) => e.type === "request.opened" && e.requestId === id);
      conn.destroy();
      return opened;
    };

    await instance.adapter.sendTurn({ threadId: "t-review-off", text: "go", approvalMode: "auto", model: "claude-haiku-4-5" });
    await recorder.until((e) => e.type === "session.started" && e.threadId === "t-review-off");
    expect(await raise("t-review-off", "ask-off")).toMatchObject({ nativeReview: "inactive" });

    await instance.adapter.sendTurn({ threadId: "t-review-on", text: "go", approvalMode: "auto", model: "claude-sonnet-5" });
    await recorder.until((e) => e.type === "session.started" && e.threadId === "t-review-on");
    expect(await raise("t-review-on", "ask-on")).toMatchObject({ nativeReview: "active" });

    await instance.adapter.sendTurn({ threadId: "t-review-ask", text: "go", approvalMode: "ask", model: "claude-haiku-4-5" });
    await recorder.until((e) => e.type === "session.started" && e.threadId === "t-review-ask");
    expect(await raise("t-review-ask", "ask-ask")).toHaveProperty("nativeReview", undefined);
  });

  it("starts an auto turn that later.dog answers for its owner in Manual, sending every ask to later.dog with no reviewer grant", async () => {
    await create();
    const dump = join(scratch, "owner-answers.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const grant = { environment: ["$defaults"], allow: ["$defaults", "Owner Standing Authorization"] };

    await instance.adapter.sendTurn({ threadId: "t-owner-answers", text: "go", approvalMode: "auto", reviewerGrant: grant, ownerAnswers: true });
    await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-owner-answers");
    const answered = JSON.parse(readFileSync(dump, "utf8"));
    expect(answered.argv[answered.argv.indexOf("--permission-mode") + 1]).toBe("default");
    expect(answered.argv[answered.argv.indexOf("--permission-prompt-tool") + 1]).toBe("mcp__dog__approve");
    expect(answered.settings?.autoMode).toBeUndefined();

    await instance.adapter.sendTurn({ threadId: "t-owner-reviewed", text: "go", approvalMode: "auto", reviewerGrant: grant });
    await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-owner-reviewed");
    const reviewed = JSON.parse(readFileSync(dump, "utf8"));
    expect(reviewed.argv[reviewed.argv.indexOf("--permission-mode") + 1]).toBe("auto");
    expect(reviewed.settings.autoMode).toEqual(grant);
  });

  it("attaches exact native Bash command input with the launch directory only to shell permissions", async () => {
    await create("hang");
    const threadId = "t-command-descriptor";
    await instance.adapter.sendTurn({ threadId, text: "go", cwd: scratch });
    const conn = await connectSocket(permissionSocketPath(threadId));
    const command = `printf '  ${"complete input ".repeat(30)}'\n  pwd  `;
    try {
      for (const [index, ask] of [
        { tool: "Bash", input: { command }, expected: { command, cwd: realpathSync(scratch) } },
        { tool: "Bash", input: { command, dangerouslyDisableSandbox: true }, expected: { command, cwd: realpathSync(scratch) } },
        { tool: "Bash", input: { command: ["echo", "do not join argv"] }, expected: undefined },
        { tool: "Bash", input: { description: "echo display only" }, expected: undefined },
        { tool: "mcp__shell__run", input: { command }, expected: undefined },
        { tool: "AskUserQuestion", kind: "question", input: { command, question: "Run this?" }, expected: undefined },
      ].entries()) {
        const id = `command-descriptor-${index}`;
        conn.write(JSON.stringify({ t: "ask", id, ...ask }) + "\n");
        const opened = await recorder.until((event) => event.type === "request.opened" && event.requestId === id);
        expect(opened).toHaveProperty("command", ask.expected);
        if (ask.input.dangerouslyDisableSandbox === true) expect(opened).toHaveProperty("requiresExplicitApproval", true);
        await instance.adapter.respondToRequest(threadId, id, { behavior: ask.kind === "question" ? "answer" : "deny", message: "No" });
      }
    } finally {
      conn.destroy();
    }
    await instance.adapter.interruptTurn(threadId);
    await recorder.until((event) => event.type === "turn.completed");
  });

  it("brokers a permission ask into request.opened and answers over the socket", async () => {
    await create("hang", {}, { permissionMode: "bypassPermissions" });
    await instance.adapter.sendTurn({
      threadId: "t-perm-abc",
      text: "go",
      approvalMode: "ask",
      integrations: {
        localComputer: {
          command: "/cua-driver",
          args: ["mcp"],
          env: {},
          platform: "linux",
          scope: "local-computer",
        },
      },
    });
    await recorder.until((e) => e.type === "session.started");

    const conn = connect(permissionSocketPath("t-perm-abc"));
    const answered = new Promise<{ behavior: string }>((resolve) => {
      let buf = "";
      conn.on("data", (c) => {
        buf += c;
        const nl = buf.indexOf("\n");
        if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
      });
    });
    await new Promise<void>((resolve, reject) => {
      conn.on("connect", resolve);
      conn.on("error", reject);
    });
    conn.write(JSON.stringify({ t: "ask", id: "ask-1", tool: "Bash", input: { command: "rm -rf scratch" } }) + "\n");

    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "permission",
      tool: "Bash",
      summary: "rm -rf scratch",
      requestId: "ask-1",
    });
    expect(opened).toHaveProperty("approvalScope", undefined);

    expect((opened as { allowSession?: boolean }).allowSession).toBeUndefined();
    await expect(instance.adapter.respondToRequest("t-perm-abc", "ask-1", { behavior: "allow", always: true })).resolves.toBe("allowed-once");
    expect(await answered).toMatchObject({ behavior: "allow", always: true });
    const resolved = await recorder.until((e) => e.type === "request.resolved");
    expect(resolved).toMatchObject({ behavior: "allow", source: "user" });
    expect(resolved).toHaveProperty("approvalScope", undefined);

    const answered2 = new Promise<{ behavior: string }>((resolve) => {
      let buf = "";
      conn.on("data", (c) => {
        buf += c;
        const nl = buf.indexOf("\n");
        if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
      });
    });
    conn.write(
      JSON.stringify({ t: "ask", id: "ask-2", tool: "mcp__computer__screenshot", input: {} }) + "\n",
    );
    const opened2 = await recorder.until((e) => e.requestId === "ask-2" && e.type === "request.opened");
    expect(opened2).toHaveProperty("approvalScope", "local-computer");
    expect((opened2 as { allowSession?: boolean }).allowSession).toBeUndefined();
    await expect(instance.adapter.respondToRequest("t-perm-abc", "ask-2", { behavior: "allow" })).resolves.toBe("allowed-once");
    const plain = await answered2;
    expect(plain).toMatchObject({ behavior: "allow" });
    expect(plain).not.toHaveProperty("always");
    const resolved2 = await recorder.until((e) => e.requestId === "ask-2" && e.type === "request.resolved");
    expect(resolved2).toHaveProperty("approvalScope", "local-computer");

    conn.end();
    await instance.adapter.interruptTurn("t-perm-abc");
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("binds a fallback pipe when the thread's broker path is already held", async () => {
    await create("hang");
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const basePath = permissionSocketPath("t-perm-squat");
    const squatter = createNetServer(() => {});
    await new Promise<void>((resolve, reject) => {
      squatter.once("listening", () => resolve());
      squatter.once("error", reject);
      squatter.listen(basePath);
    });
    try {
      await instance.adapter.sendTurn({ threadId: "t-perm-squat", text: "go" });
      await recorder.until((e) => e.type === "session.started");
      await expect.poll(() => existsSync(dump), { timeout: 5_000 }).toBe(true);
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      const mcpPath = seen.argv[seen.argv.indexOf("--mcp-config") + 1];
      const actual = JSON.parse(readFileSync(mcpPath, "utf8")).mcpServers.dog.args[1];
      if (process.platform === "win32") expect(actual).not.toBe(basePath);
      const conn = connect(actual);
      await new Promise<void>((resolve, reject) => {
        conn.on("connect", resolve);
        conn.on("error", reject);
      });
      const answered = new Promise<{ behavior: string }>((resolve) => {
        let buf = "";
        conn.on("data", (c) => {
          buf += c;
          const nl = buf.indexOf("\n");
          if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
        });
      });
      conn.write(JSON.stringify({ t: "ask", id: "ask-squat", tool: "Bash", input: { command: "echo hi" } }) + "\n");
      await recorder.until((e) => e.type === "request.opened" && e.requestId === "ask-squat");
      await expect(instance.adapter.respondToRequest("t-perm-squat", "ask-squat", { behavior: "allow" })).resolves.toBe("allowed-once");
      expect(await answered).toMatchObject({ behavior: "allow" });
      conn.end();
      await instance.adapter.interruptTurn("t-perm-squat");
      await recorder.until((e) => e.type === "turn.completed");
    } finally {
      squatter.close();
    }
  });

  it("answers to unknown or already-resolved asks resolve `unavailable` — typed, never a throw", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-perm-2", text: "go" });
    await expect(instance.adapter.respondToRequest("t-perm-2", "never-asked", { behavior: "allow" })).resolves.toBe("unavailable");
    await expect(instance.adapter.respondToRequest("no-such-thread", "x", { behavior: "deny" })).resolves.toBe("unavailable");
    await instance.adapter.interruptTurn("t-perm-2");
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("resolves a pending ask as a system denial when the turn is interrupted", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-perm-stop", text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn = connect(permissionSocketPath("t-perm-stop"));
    await new Promise<void>((resolve, reject) => {
      conn.on("connect", resolve);
      conn.on("error", reject);
    });
    conn.write(JSON.stringify({ t: "ask", id: "ask-stop", tool: "Bash", input: { command: "sleep 60" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "ask-stop");

    await instance.adapter.interruptTurn("t-perm-stop");
    const resolved = await recorder.until((e) => e.type === "request.resolved" && e.requestId === "ask-stop");
    expect(resolved).toMatchObject({ behavior: "deny", source: "system" });
    await recorder.until((e) => e.type === "turn.completed");
    conn.end();
  });

  it("denies a colliding ask id on the same connection without orphaning the original", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: COLLISION_THREAD_IDS[0], text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn = await connectSocket(permissionSocketPath(COLLISION_THREAD_IDS[0]));
    const nextAnswer = answerQueue(conn);

    conn.write(JSON.stringify({ t: "ask", id: "dup-1", tool: "Bash", input: { command: "echo one" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "dup-1");
    conn.write(JSON.stringify({ t: "ask", id: "dup-1", tool: "Bash", input: { command: "echo two" } }) + "\n");

    expect(await nextAnswer()).toMatchObject({
      id: "dup-1",
      behavior: "deny",
      message: "later.dog: duplicate ask id — skipping this request.",
    });
    expect(recorder.events.filter((e) => e.type === "request.opened" && e.requestId === "dup-1")).toHaveLength(1);

    await expect(instance.adapter.respondToRequest(COLLISION_THREAD_IDS[0], "dup-1", { behavior: "allow" })).resolves.toBe(
      "allowed-once",
    );
    expect(await nextAnswer()).toMatchObject({ behavior: "allow" });

    conn.end();
    await instance.adapter.interruptTurn(COLLISION_THREAD_IDS[0]);
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("denies a colliding ask id from a second connection on the same broker", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: COLLISION_THREAD_IDS[1], text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn1 = await connectSocket(permissionSocketPath(COLLISION_THREAD_IDS[1]));
    conn1.write(JSON.stringify({ t: "ask", id: "dup-2", tool: "Bash", input: { command: "echo one" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "dup-2");

    const conn2 = await connectSocket(permissionSocketPath(COLLISION_THREAD_IDS[1]));
    const conn2Answer = answerQueue(conn2)();
    conn2.write(JSON.stringify({ t: "ask", id: "dup-2", tool: "Bash", input: { command: "echo two" } }) + "\n");
    expect(await conn2Answer).toMatchObject({
      id: "dup-2",
      behavior: "deny",
      message: "later.dog: duplicate ask id — skipping this request.",
    });
    expect(recorder.events.filter((e) => e.type === "request.opened" && e.requestId === "dup-2")).toHaveLength(1);

    await expect(instance.adapter.respondToRequest(COLLISION_THREAD_IDS[1], "dup-2", { behavior: "allow" })).resolves.toBe(
      "allowed-once",
    );

    conn1.end();
    conn2.end();
    await instance.adapter.interruptTurn(COLLISION_THREAD_IDS[1]);
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("accepts an ask id reused after the original already resolved — not a collision", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: COLLISION_THREAD_IDS[2], text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn = await connectSocket(permissionSocketPath(COLLISION_THREAD_IDS[2]));

    conn.write(JSON.stringify({ t: "ask", id: "dup-3", tool: "Bash", input: { command: "echo one" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "dup-3" && e.summary === "echo one");
    await expect(instance.adapter.respondToRequest(COLLISION_THREAD_IDS[2], "dup-3", { behavior: "allow" })).resolves.toBe(
      "allowed-once",
    );

    conn.write(JSON.stringify({ t: "ask", id: "dup-3", tool: "Bash", input: { command: "echo two" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "dup-3" && e.summary === "echo two");
    await expect(instance.adapter.respondToRequest(COLLISION_THREAD_IDS[2], "dup-3", { behavior: "allow" })).resolves.toBe(
      "allowed-once",
    );

    conn.end();
    await instance.adapter.interruptTurn(COLLISION_THREAD_IDS[2]);
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("denies a colliding ask id for question-kind asks too, without disturbing the original", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: COLLISION_THREAD_IDS[3], text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn = await connectSocket(permissionSocketPath(COLLISION_THREAD_IDS[3]));
    const nextAnswer = answerQueue(conn);

    conn.write(JSON.stringify({ t: "ask", id: "dup-4", kind: "question", tool: "ask_user", input: { question: "one?" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "dup-4");
    conn.write(JSON.stringify({ t: "ask", id: "dup-4", kind: "question", tool: "ask_user", input: { question: "two?" } }) + "\n");

    expect(await nextAnswer()).toMatchObject({
      id: "dup-4",
      behavior: "deny",
      message: "later.dog: duplicate ask id — skipping this request.",
    });
    expect(recorder.events.filter((e) => e.type === "request.opened" && e.requestId === "dup-4")).toHaveLength(1);

    await expect(
      instance.adapter.respondToRequest(COLLISION_THREAD_IDS[3], "dup-4", { behavior: "answer", message: "yes" }),
    ).resolves.toBe("answered");
    expect(await nextAnswer()).toMatchObject({ behavior: "answer" });

    conn.end();
    await instance.adapter.interruptTurn(COLLISION_THREAD_IDS[3]);
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("drops a late ask on an already-closed broker instead of a dead card (#211)", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-perm-late", text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn = await connectSocket(permissionSocketPath("t-perm-late"));
    const nextAnswer = answerQueue(conn);
    const initialReply = nextAnswer();
    conn.write(JSON.stringify({ t: "ask", id: "ask-ready", tool: "Bash", input: { command: "echo ready" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "ask-ready");

    await instance.adapter.interruptTurn("t-perm-late");
    await expect(initialReply).resolves.toMatchObject({ id: "ask-ready", behavior: "deny" });
    await recorder.until((e) => e.type === "turn.completed");

    const opensBefore = recorder.events.filter((e) => e.type === "request.opened").length;
    const reply = nextAnswer();
    conn.write(JSON.stringify({ t: "ask", id: "ask-late", tool: "Bash", input: { command: "rm -rf /" } }) + "\n");

    expect(await reply).toMatchObject({
      id: "ask-late",
      behavior: "deny",
      message: "later.dog: the turn ended",
    });
    expect(recorder.events.filter((e) => e.type === "request.opened")).toHaveLength(opensBefore);
    await expect(instance.adapter.respondToRequest("t-perm-late", "ask-late", { behavior: "allow" })).resolves.toBe(
      "unavailable",
    );

    conn.end();
  });

  it("drops a late question on an already-closed broker with an answer, not a deny (#211)", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-question-late", text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn = await connectSocket(permissionSocketPath("t-question-late"));
    const nextAnswer = answerQueue(conn);
    const initialReply = nextAnswer();
    conn.write(JSON.stringify({ t: "ask", kind: "question", id: "q-ready", tool: "ask_user", input: { question: "ready?" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "q-ready");

    await instance.adapter.interruptTurn("t-question-late");
    await expect(initialReply).resolves.toMatchObject({ id: "q-ready", behavior: "answer" });
    await recorder.until((e) => e.type === "turn.completed");

    const opensBefore = recorder.events.filter((e) => e.type === "request.opened").length;
    const reply = nextAnswer();
    conn.write(JSON.stringify({ t: "ask", kind: "question", id: "q-late", tool: "ask_user", input: { question: "still there?" } }) + "\n");

    expect(await reply).toMatchObject({
      id: "q-late",
      behavior: "answer",
      message: "later.dog: the turn is ending — wrap up.",
    });
    expect(recorder.events.filter((e) => e.type === "request.opened")).toHaveLength(opensBefore);
    await expect(
      instance.adapter.respondToRequest("t-question-late", "q-late", { behavior: "answer", message: "yes" }),
    ).resolves.toBe("unavailable");

    conn.end();
  });

  it("passes effort to the CLI, and omits the flag when unset", async () => {
    await create();
    const dump = join(scratch, "effort.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-effort", text: "hi", effort: "xhigh" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("--effort");
    expect(seen.argv[seen.argv.indexOf("--effort") + 1]).toBe("xhigh");
    expect(seen.argv.filter((a: string) => a === "--effort")).toHaveLength(1);
  });

  it("offers Ultracode on a new enough CLI and sends it by its own name", async () => {
    await create(undefined, { FAKE_CLAUDE_VERSION: "2.1.293" });
    const dump = join(scratch, "ultracode.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-ultracode", text: "hi", effort: "ultra" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--effort") + 1]).toBe("ultracode");
    expect(instance.adapter.capabilities.effortLevels).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
  });

  it("keeps Ultracode off an older CLI", async () => {
    await create(undefined, { FAKE_CLAUDE_VERSION: "2.1.292" });
    await instance.adapter.sendTurn({ threadId: "t-older", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(instance.adapter.capabilities.effortLevels).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("adds no effort flag when the turn has none", async () => {
    await create();
    const dump = join(scratch, "no-effort.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-no-effort", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--effort");
  });

  it("strips workspace credentials from generateText helper children", async () => {
    const instanceConfigDir = join(scratch, "instance-claude-config");
    await create(undefined, { CLAUDE_CONFIG_DIR: instanceConfigDir });
    const dump = join(scratch, "generate-text-env.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const names = ["XAI_API_KEY", "COMPOSIO_API_KEY", "BOX_TOKEN", "OPENCODE_API_KEY", "LATERDOG_TTS_KEY"] as const;
    for (const name of names) process.env[name] = `${name}-must-not-leak`;

    await expect(instance.generateText?.("summarize safely")).resolves.toBe("fake generated text");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.prompt).toBe("summarize safely");
    expect(seen.argv).not.toContain("summarize safely");
    expect(seen.argv[seen.argv.indexOf("--output-format") + 1]).toBe("text");
    expect(seen.env.CLAUDE_CONFIG_DIR).toBe(instanceConfigDir);
    for (const name of names) expect(seen.env[name]).toBeUndefined();
  });

  it("declares safe same-provider permission review", async () => {
    await create();
    const dump = join(scratch, "permission-review.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await expect(instance.reviewPermission?.("review this request")).resolves.toBe("fake generated text");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--output-format") + 1]).toBe("text");
  });

  it("writes one-shot text with the model the caller names, and reviews permissions with the quick model", async () => {
    await create();
    const dump = join(scratch, "named-model.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.generateText!("summarize", { model: "claude-fable-5-2" });
    const named = JSON.parse(readFileSync(dump, "utf8")).argv as string[];
    expect(named[named.indexOf("--model") + 1]).toBe("claude-fable-5-2");
    await instance.reviewPermission!("review this request");
    const review = JSON.parse(readFileSync(dump, "utf8")).argv as string[];
    expect(review[review.indexOf("--model") + 1]).toBe("claude-haiku-4-5");
  });

  it("gives one-shot launches the compaction window too, before any snapshot or turn", async () => {
    await create();
    const dump = join(scratch, "one-shot-compact.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await expect(instance.generateText!("summarize")).resolves.toBe("fake generated text");
    const text = JSON.parse(readFileSync(dump, "utf8"));
    expect(text.argv[text.argv.indexOf("--autocompact") + 1]).toBe("200000");
    await expect(instance.reviewPermission!("review this request")).resolves.toBe("fake generated text");
    const review = JSON.parse(readFileSync(dump, "utf8"));
    expect(review.argv[review.argv.indexOf("--autocompact") + 1]).toBe("200000");
  });

  it.each([
    ["it is turned off", { LATERDOG_CLAUDE_AUTOCOMPACT: "off" }],
    ["--help does not list it", { FAKE_CLAUDE_AUTOCOMPACT: "0" }],
    ["--help fails", { FAKE_CLAUDE_FAIL_HELP: "1" }],
  ])("keeps one-shot launches free of --autocompact when %s", async (_label, environment) => {
    await create(undefined, environment);
    const dump = join(scratch, "one-shot-no-compact.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await expect(instance.generateText!("summarize")).resolves.toBe("fake generated text");
    expect(JSON.parse(readFileSync(dump, "utf8")).argv).not.toContain("--autocompact");
  });

  it("never falls back to personal authentication for API-key-only helper calls", async () => {
    process.env.ANTHROPIC_API_KEY = "unselected-personal-key";
    await create(undefined, {}, { requireApiKey: true });
    const dump = join(scratch, "missing-api-key-helper.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await expect(instance.generateText!("summarize")).rejects.toThrow("No Anthropic API key");
    await expect(instance.reviewPermission!("review request")).rejects.toThrow("No Anthropic API key");
    await expect(instance.adapter.sendTurn({ threadId: "t-api-no-key", text: "hello" })).rejects.toThrow("No Anthropic API key");
    expect(existsSync(dump)).toBe(false);
  });

  it("uses the selected API key for API-key-only helper calls", async () => {
    await create(undefined, { ANTHROPIC_API_KEY: "selected-api-key" }, { requireApiKey: true });
    const dump = join(scratch, "api-key-helper.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await expect(instance.generateText!("summarize")).resolves.toBe("fake generated text");
    expect(JSON.parse(readFileSync(dump, "utf8")).env.ANTHROPIC_API_KEY).toBe("selected-api-key");
    await expect(instance.reviewPermission!("review request")).resolves.toBe("fake generated text");
    expect(JSON.parse(readFileSync(dump, "utf8")).env.ANTHROPIC_API_KEY).toBe("selected-api-key");
  });

  it("reports the actual one-shot model, total input, cached input and cost once", async () => {
    await create(undefined, { FAKE_CLAUDE_TEXT_RESULT: JSON.stringify({
      type: "result", result: "  captured memory  ", is_error: false,
      usage: { input_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 3, output_tokens: 5 },
      total_cost_usd: 0.004,
      modelUsage: { "claude-haiku-4-5-20251001": { costUSD: 0.004 } },
    }) });
    const dump = join(scratch, "text-usage.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const onUsage = vi.fn();
    await expect(instance.generateText!("capture memory", { onUsage })).resolves.toBe("captured memory");
    expect(onUsage.mock.calls).toEqual([[{ model: "claude-haiku-4-5-20251001", input: 33, output: 5, cachedInput: 20, costUsd: 0.004 }]]);
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--output-format") + 1]).toBe("json");
    expect(seen.argv[seen.argv.indexOf("--model") + 1]).toBe("claude-haiku-4-5");
    expect(recorder.events).toEqual([]);
  });

  it.each([
    [{}, undefined],
    [{ usage: { input_tokens: "12", output_tokens: -1 }, total_cost_usd: null }, undefined],
    [{ usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 }, total_cost_usd: 0 }, 0],
  ])("keeps missing usage unknown and preserves explicit zeroes (%j)", async (metadata, expected) => {
    await create(undefined, { FAKE_CLAUDE_TEXT_RESULT: JSON.stringify({ type: "result", result: "done", ...metadata }) }, { managedModels: ["managed-helper"] });
    const onUsage = vi.fn();
    await expect(instance.generateText!("summarize", { onUsage })).resolves.toBe("done");
    expect(onUsage.mock.calls).toEqual([[{ model: "managed-helper", input: expected, output: expected, cachedInput: expected, costUsd: expected }]]);
  });

  it.each([false, true])("reports usage before rejecting an error result (nonzero exit: %s)", async nonzeroExit => {
    const failureFile = join(scratch, "failure.txt");
    writeFileSync(failureFile, "__FAIL__");
    await create(undefined, {
      ...(nonzeroExit ? { FAKE_CLAUDE_TEXT_FILE: failureFile } : {}),
      FAKE_CLAUDE_TEXT_RESULT: JSON.stringify({ type: "result", is_error: true, result: "synthetic billed failure", total_cost_usd: 0.01 }),
    });
    const onUsage = vi.fn();
    await expect(instance.generateText!("summarize", { onUsage })).rejects.toThrow("synthetic billed failure");
    expect(onUsage.mock.calls).toEqual([[{ model: "claude-haiku-4-5", input: undefined, output: undefined, cachedInput: undefined, costUsd: 0.01 }]]);
  });

  it.each(["not JSON", '{"type":"assistant"}'])("rejects malformed one-shot output without invented usage (%s)", async result => {
    await create(undefined, { FAKE_CLAUDE_TEXT_RESULT: result });
    const onUsage = vi.fn();
    await expect(instance.generateText!("summarize", { onUsage })).rejects.toThrow();
    expect(onUsage).not.toHaveBeenCalled();
  });

  it("stops the one-shot text call when its caller aborts mid-flight", async () => {
    await create();
    process.env.FAKE_CLAUDE_TEXT_HANG = "1";
    const controller = new AbortController();
    const onUsage = vi.fn();
    setTimeout(() => controller.abort(), 100);
    await expect(instance.generateText?.("summarize safely", { signal: controller.signal, onUsage }))
      .rejects.toThrow(/aborted/);
    expect(onUsage).not.toHaveBeenCalled();
  });

  it("stops permission review when its caller gives up", async () => {
    await create();
    const controller = new AbortController();
    controller.abort();
    await expect(instance.reviewPermission?.("review this request", controller.signal)).rejects.toThrow(/aborted/);
  });

  it("declares the effort levels the CLI accepts", async () => {
    await create();
    expect(instance.adapter.capabilities.effortLevels).toEqual([
      "low", "medium", "high", "xhigh", "max",
    ]);
  });
});

describe("ClaudeDriver resume recovery (fake CLI)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;

  const REBUILD = "[rebuild]\n\nUser: my dog is Biscuit\n\nwhat now?";

  beforeEach(async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "laterdog-claude-recover-"));
    process.env.FAKE_CLAUDE_MODE = "dead-session";
    instance = await ClaudeDriver.create({
      instanceId: "claude-test",
      displayName: "Claude Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "auto" } as never,
    });
    recorder = recordEvents(instance.adapter);
  });

  afterEach(async () => {
    delete process.env.FAKE_CLAUDE_MODE;
    delete process.env.FAKE_CLAUDE_DUMP;
    delete process.env.FAKE_CLAUDE_TEXT_HANG;
    delete process.env.FAKE_CLAUDE_RESUME_RESULT;
    delete process.env.FAKE_CLAUDE_VERSION;
    delete process.env.FAKE_CLAUDE_ERROR_TEXT;
    delete process.env.FAKE_CLAUDE_ERROR_FRAME;
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  it.each([
    ["an exit with the refusal on stderr", "dead-session", undefined],
    ["an exit with the refusal on stderr after the engine started", "dead-session-after-init", undefined],
    ["an error result naming the session", "dead-session-result", undefined],
    ["the error result Claude Code 2.1.316 returned live", "dead-session-result", join(dirname(FAKE_CLI), "claude-lost-session-result.json")],
  ])("starts a fresh session carrying the rebuild when --resume is refused by %s", async (_shape, mode, captured) => {
    process.env.FAKE_CLAUDE_MODE = mode;
    if (captured) process.env.FAKE_CLAUDE_RESUME_RESULT = captured;
    const dump = join(scratch, "recovered.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const dispatch = await instance.adapter.sendTurn({
      threadId: "t-dead",
      text: "what now?",
      resumeCursor: "a-session-claude-no-longer-has",
      recoveryText: REBUILD,
    });
    await recorder.until((e) => e.type === "turn.completed");

    expect(recorder.events.filter((e) => e.type === "turn.completed").at(-1)).toMatchObject({ ok: true, turnId: dispatch.turnId });
    expect(recorder.events.find((e) => e.type === "turn.retrying")).toMatchObject({ reason: "resume_rejected" });
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
    const started = recorder.events.filter((e) => e.type === "session.started");
    expect(started.length).toBeGreaterThan(0);
    expect(started.at(-1)).not.toMatchObject({ sessionId: "a-session-claude-no-longer-has" });
    expect(started.at(-1)).toMatchObject({ rebuilt: true });
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--resume");
    const content = seen.prompt.message.content;
    const text = typeof content === "string" ? content : content.map((c: any) => c.text ?? "").join("");
    expect(text).toBe(REBUILD);
  });

  it("replays once when a fork is refused with the captured missing-session result", async () => {
    process.env.FAKE_CLAUDE_MODE = "dead-session-result";
    process.env.FAKE_CLAUDE_VERSION = "2.1.316";
    process.env.FAKE_CLAUDE_RESUME_RESULT = join(dirname(FAKE_CLI), "claude-lost-session-result.json");
    const dump = join(scratch, "fork-recovered.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const dispatch = await instance.adapter.sendTurn({
      threadId: "t-dead-fork",
      text: "what now?",
      sessionReset: true,
      fork: { session: "a-session-claude-no-longer-has", at: "the-kept-entry" },
      recoveryText: REBUILD,
    });
    await recorder.until((event) => event.type === "turn.completed");
    expect(recorder.events.filter((event) => event.type === "turn.completed")).toEqual([
      expect.objectContaining({ ok: true, turnId: dispatch.turnId }),
    ]);
    expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([]);
    expect(recorder.events.find((event) => event.type === "turn.retrying")).toMatchObject({ reason: "resume_rejected" });
    expect(recorder.events.filter((event) => event.type === "session.started").at(-1)).toMatchObject({ rebuilt: true });
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--resume");
    expect(seen.argv).not.toContain("--fork-session");
    expect(seen.prompt.message.content).toBe(REBUILD);
    expect(seen.prompt.message.content.match(/what now\?/g)).toHaveLength(1);
  });

  it("shows an error result it does not handle as a failure carrying the engine's own words", async () => {
    process.env.FAKE_CLAUDE_MODE = "error-result";
    process.env.FAKE_CLAUDE_ERROR_TEXT = "Fixture engine refused: model unavailable";
    await instance.adapter.sendTurn({ threadId: "t-error-result", text: "hello?" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "runtime.error").map((e: any) => e.message)).toEqual(["Fixture engine refused: model unavailable"]);
    expect(recorder.events.filter((e) => e.type === "turn.completed").at(-1)).toMatchObject({ ok: false });
    expect(recorder.events.find((e) => e.type === "turn.retrying")).toBeUndefined();
  });

  it.each([
    { shape: "result text alone", frame: { result: "Fixture engine refused this turn" }, expected: "Fixture engine refused this turn" },
    { shape: "errors with result text", frame: { result: "Fixture summary", errors: ["Fixture error detail"] }, expected: "Fixture error detail" },
    { shape: "no error text", frame: {}, expected: "turn failed" },
    { shape: "malformed error entries", frame: { errors: [null, 3, " "] }, expected: "turn failed" },
  ])("shows a failure for an otherwise silent error result with $shape", async ({ frame, expected }) => {
    process.env.FAKE_CLAUDE_MODE = "error-result";
    process.env.FAKE_CLAUDE_ERROR_FRAME = JSON.stringify({
      type: "result", subtype: "error_during_execution", is_error: true, stop_reason: null, total_cost_usd: 0, ...frame,
    });
    const dispatch = await instance.adapter.sendTurn({ threadId: "t-silent-error-result", text: "Please answer this question" });
    await recorder.until((event) => event.type === "turn.completed");
    expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([
      expect.objectContaining({ message: expected, turnId: dispatch.turnId }),
    ]);
    expect(recorder.events.filter((event) => event.type === "turn.completed")).toEqual([
      expect.objectContaining({ ok: false, stopReason: "error_result", turnId: dispatch.turnId }),
    ]);
    expect(recorder.events.some((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toBe(false);
  });

  it("does not announce a replacement as rebuilt when there was nothing to replay", async () => {
    const dump = join(scratch, "no-replay.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({
      threadId: "t-no-replay",
      text: "what now?",
      resumeCursor: "a-session-claude-no-longer-has",
    });
    await recorder.until((e) => e.type === "turn.completed");
    const started = recorder.events.filter((e) => e.type === "session.started");
    expect(started.length).toBeGreaterThan(0);
    expect(started.at(-1)).not.toMatchObject({ rebuilt: true });
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--resume");
    const content = seen.prompt.message.content;
    expect(typeof content === "string" ? content : content.map((c: any) => c.text ?? "").join("")).toBe("what now?");
  });

  it("recovers only once, then fails visibly", async () => {
    process.env.FAKE_CLAUDE_MODE = "exit-early";
    await instance.adapter.sendTurn({ threadId: "t-always-dead", text: "what now?", resumeCursor: "gone", recoveryText: REBUILD });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "turn.completed").at(-1)).toMatchObject({ ok: false });
    expect(recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
  });

  it("never resends a turn the CLI accepted before dying", async () => {
    process.env.FAKE_CLAUDE_MODE = "resume-dies-after-init";
    await instance.adapter.sendTurn({ threadId: "t-accepted", text: "what now?", resumeCursor: "accepted-then-died", recoveryText: REBUILD });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "turn.completed").at(-1)).toMatchObject({ ok: false });
    expect(recorder.events.some((e) => e.type === "turn.retrying" && e.reason === "resume_rejected")).toBe(false);
  });

  it("never treats a crash on a fresh launch as a refused resume", async () => {
    process.env.FAKE_CLAUDE_MODE = "exit-early";
    await instance.adapter.sendTurn({ threadId: "t-fresh-crash", text: "what now?", recoveryText: REBUILD });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "turn.completed").at(-1)).toMatchObject({ ok: false });
    expect(recorder.events.some((e) => e.type === "turn.retrying" && e.reason === "resume_rejected")).toBe(false);
  });

  it("does not rebuild when there was no session to resume", async () => {
    process.env.FAKE_CLAUDE_MODE = "happy";
    const dump = join(scratch, "fresh.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-fresh", text: "what now?", recoveryText: REBUILD });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "turn.completed").at(-1)).toMatchObject({ ok: true });
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
    const content = JSON.parse(readFileSync(dump, "utf8")).prompt.message.content;
    const text = typeof content === "string" ? content : content.map((c: any) => c.text ?? "").join("");
    expect(text).toBe("what now?");
  });
});

describe("ClaudeDriver snapshot auth (fake CLI)", () => {
  let instance: ProviderInstance;

  const create = async () => {
    instance = await ClaudeDriver.create({
      instanceId: "claude-auth-test",
      displayName: "Claude Auth Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "acceptEdits" },
    });
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
  });

  afterEach(async () => {
    delete process.env.FAKE_CLAUDE_AUTH;
    delete process.env.ANTHROPIC_API_KEY;
    await instance?.dispose();
  });

  it("reports authenticated when `auth status` says loggedIn", async () => {
    process.env.FAKE_CLAUDE_AUTH = "in";
    await create();
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
  });

  it("reports signed out when `auth status` says loggedIn:false", async () => {
    process.env.FAKE_CLAUDE_AUTH = "out";
    await create();
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: false });
  });

  it("keeps the last answer when `auth status` is cut off before it answers", async () => {
    process.env.FAKE_CLAUDE_AUTH = "in";
    await create();
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });

    process.env.FAKE_CLAUDE_AUTH = "killed";
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });

    process.env.FAKE_CLAUDE_AUTH = "out";
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: false });
  });

  it("says nothing about sign-in when the first `auth status` is cut off", async () => {
    process.env.FAKE_CLAUDE_AUTH = "killed";
    await create();
    const snapshot = await instance.snapshot();
    expect(snapshot).toMatchObject({ state: "available" });
    expect(snapshot.authenticated).toBeUndefined();
  });

  it("fails closed instead of trusting stale credential storage", async () => {
    await create();

    process.env.FAKE_CLAUDE_AUTH = "unsupported";
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: false });

    process.env.FAKE_CLAUDE_AUTH = "malformed";
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: false });

    process.env.FAKE_CLAUDE_AUTH = "inherited-api-key";
    process.env.ANTHROPIC_API_KEY = "sk-should-not-leak";
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: false });
  });
});
