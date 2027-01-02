import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { AntigravityDriver, resolveAntigravityLegacyModel } from "./antigravity.ts";
import { antigravityProfileDirectory, antigravityTokenPath } from "./antigravity-acp.ts";
import { acpToolPresentation } from "./acp/core.ts";
import { buildTurnDigest } from "../digest.ts";
import { RepeatDetector, callKey } from "../repeat-detector.ts";
import { recordEvents } from "../testing/events.ts";
import { toolIdentity } from "../../shared/tool-name.ts";

const scratch: string[] = [];
afterEach(() => {
  while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
});

function createFakeAgyBinary(dir: string, options: { exitDelayMs?: number; pidFile?: string; logFile?: string } = {}): string {
  const script = join(dir, "fake-agy.mjs");
  const wrapper = join(dir, "fake-agy");
  writeFileSync(script, `
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const pidFile = ${JSON.stringify(options.pidFile ?? "")};
const logFile = ${JSON.stringify(options.logFile ?? "")};
const exitDelayMs = ${Number(options.exitDelayMs ?? 0)};
if (pidFile) writeFileSync(pidFile, String(process.pid));
let currentModel = "gemini-4-neon";
let currentThought = "high";
let currentMode = "default";
const configOptions = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: currentModel,
    options: [
      { value: "gemini-4-neon", name: "Gemini Neon" },
      { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
    ],
  },
  {
    id: "thought_level",
    name: "Thinking Level",
    category: "thought_level",
    type: "select",
    currentValue: currentThought,
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra" },
    ],
  },
  {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: currentMode,
    options: [
      { value: "default", name: "Default" },
      { value: "auto", name: "Auto" },
    ],
  },
];
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (logFile) appendFileSync(logFile, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.6.2" }, agentCapabilities: { promptCapabilities: { image: true } } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: configOptions() } });
    return;
  }
  if (msg.method === "session/set_config_option") {
    if (msg.params.configId === "model") currentModel = msg.params.value;
    if (msg.params.configId === "thought_level") currentThought = msg.params.value;
    if (msg.params.configId === "mode") currentMode = msg.params.value;
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: configOptions() } });
    return;
  }
  if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: currentModel + ":" + currentThought } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
rl.once("close", () => {
  if (exitDelayMs > 0) setTimeout(() => process.exit(0), exitDelayMs);
  else process.exit(0);
});
`);
  writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, { mode: 0o755 });
  return wrapper;
}

describe("Antigravity ACP reliability", () => {
  it("awaits child exit inside dispose before returning", async () => {
    const root = mkdtempSync(join(tmpdir(), "agy-dispose-"));
    scratch.push(root);
    const workDir = join(root, "work");
    const pidFile = join(root, "child.pid");
    const cli = createFakeAgyBinary(root, { exitDelayMs: 250, pidFile });
    const instanceId = `agy-dispose-test-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const profileDir = antigravityProfileDirectory(instanceId, DATA_DIR);
    scratch.push(profileDir);
    mkdirSync(join(profileDir, "antigravity-cli"), { recursive: true, mode: 0o700 });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(antigravityTokenPath(profileDir), JSON.stringify({ token: { refresh_token: "fixture-token" } }), { mode: 0o600 });

    const instance = await AntigravityDriver.create({
      instanceId,
      displayName: "Fixture AGY",
      enabled: true,
      config: { cli, fullAuto: true },
      environment: {},
    });
    const events = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: "t-dispose", cwd: workDir, model: "gemini-4-neon", text: "hi" });
      await events.until((event) => event.type === "turn.completed");
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(() => process.kill(pid, 0)).not.toThrow();
      const began = Date.now();
      await instance.dispose();
      expect(Date.now() - began).toBeGreaterThanOrEqual(200);
      let alive = true;
      try { process.kill(pid, 0); } catch { alive = false; }
      expect(alive).toBe(false);
    } finally {
      events.stop();
    }
  });

  it("maps legacy suffixed AGY models to base model and thought_level without stale-model warnings", async () => {
    expect(resolveAntigravityLegacyModel("gemini-4-neon-high", ["gemini-4-neon"])).toEqual({ model: "gemini-4-neon", variant: "high" });
    expect(resolveAntigravityLegacyModel("claude-opus-5-5-medium", ["claude-opus-5-5"])).toEqual({ model: "claude-opus-5-5", variant: "medium" });
    expect(resolveAntigravityLegacyModel("gemini-3.8-flash-high", ["gemini-4-neon"])).toBeNull();

    const root = mkdtempSync(join(tmpdir(), "agy-legacy-"));
    scratch.push(root);
    const workDir = join(root, "work");
    const logFile = join(root, "rpc.ndjson");
    const cli = createFakeAgyBinary(root, { logFile });
    const instanceId = `agy-legacy-test-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const profileDir = antigravityProfileDirectory(instanceId, DATA_DIR);
    scratch.push(profileDir);
    mkdirSync(join(profileDir, "antigravity-cli"), { recursive: true, mode: 0o700 });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(antigravityTokenPath(profileDir), JSON.stringify({ token: { refresh_token: "fixture-token" } }), { mode: 0o600 });

    const instance = await AntigravityDriver.create({
      instanceId,
      displayName: "Fixture AGY",
      enabled: true,
      config: { cli, fullAuto: true },
      environment: {},
    });
    const events = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: "t-legacy", cwd: workDir, model: "gemini-4-neon-low", text: "hi" });
      await events.until((event) => event.type === "turn.completed");
      expect(events.events.filter((event) => event.type === "runtime.notice")).toEqual([]);
      expect(events.events).toContainEqual(expect.objectContaining({ type: "session.started", model: "gemini-4-neon" }));
      expect(events.events).toContainEqual(expect.objectContaining({ type: "item.completed", text: "gemini-4-neon:low" }));

      events.events.length = 0;
      await instance.adapter.sendTurn({ threadId: "t-legacy-dead", cwd: workDir, model: "gemini-3.8-flash-high", text: "hi" });
      await events.until((event) => event.type === "turn.completed" && event.threadId === "t-legacy-dead");
      expect(events.events.some((event) => event.type === "runtime.notice" && event.message.includes("no longer offers gemini-3.8-flash-high"))).toBe(true);
    } finally {
      events.stop();
      await instance.dispose();
    }
  });

  it("classifies ACP file reads and MCP tools properly and avoids false repeat alarms on distinct long paths", () => {
    const prefix = "../../../../../dev/shm/laterdog-acp-c1e509c7-d003-47df-b628-fdee3bc329b6/providers/antigravity/ea032b4e/antigravity-cli/mcp/laterdog";
    const files = ["publish_cloud_job.json", "run_on_computer.json", "set_plan.json", "list_bots.json", "session_read.json"];
    const detector = new RepeatDetector({ thresholds: [5] });
    const activities = [];

    for (const [index, file] of files.entries()) {
      const fullPath = `/dev/shm/laterdog-acp-c1e509c7-d003-47df-b628-fdee3bc329b6/providers/antigravity/ea032b4e/antigravity-cli/mcp/laterdog/${file}`;
      const presented = acpToolPresentation({
        title: `File ${prefix}/${file}`,
        kind: "read",
        rawInput: { Path: fullPath },
      });
      expect(presented.title).toBe("Read");
      expect(toolIdentity(presented.title)).toBe("Read");
      expect(presented.summary).toContain(file);
      const key = callKey(presented.title, presented.summary);
      expect(key).not.toBeNull();
      expect(detector.record("t1", key!).threshold).toBeUndefined();
      activities.push({
        id: `m-${index}`,
        at: index,
        role: "bot" as const,
        kind: "activity" as const,
        turnId: "turn-1",
        tool: { name: presented.title, summary: presented.summary, itemId: `item-${index}`, ok: true },
      });
    }

    const mcpRun = acpToolPresentation({
      title: "MCP Tool run_on_computer",
      rawInput: { ServerName: "agents", ToolName: "run_on_computer", Arguments: { command: "git status" } },
    });
    expect(mcpRun.title).toBe("mcp__agents__run_on_computer");
    expect(toolIdentity(mcpRun.title)).toBe("mcp__agents__run_on_computer");

    const mcpPlan = acpToolPresentation({
      title: "MCP Tool set_plan",
      rawInput: { ServerName: "agents", ToolName: "set_plan", Arguments: { items: [] } },
    });
    expect(mcpPlan.title).toBe("mcp__agents__set_plan");

    const runningTool = acpToolPresentation({
      title: "Running list_bots",
      rawInput: {},
    });
    expect(runningTool.title).toBe("list_bots");

    const shellTool = acpToolPresentation({
      title: "echo ok",
      rawInput: { command_line: "echo ok" },
    });
    expect(shellTool.title).toBe("echo ok");
    expect(toolIdentity(shellTool.title)).toBe("shell");

    const pascalShell = acpToolPresentation({
      title: "Run command",
      rawInput: { CommandLine: "git status --short" },
    });
    expect(pascalShell.title).toBe("git status --short");
    expect(pascalShell.summary).toBe("git status --short");
    expect(toolIdentity(pascalShell.title)).toBe("shell");

    const unknownLongA = acpToolPresentation({ title: `Inspect /dev/shm/${"a".repeat(80)}/first.json` });
    const unknownLongB = acpToolPresentation({ title: `Inspect /dev/shm/${"a".repeat(80)}/second.json` });
    expect(unknownLongA.title).not.toBe(unknownLongB.title);
    expect(unknownLongA.title).toContain("first.json");
    expect(unknownLongB.title).toContain("second.json");

    activities.push(
      { id: "m-run", at: 10, role: "bot" as const, kind: "activity" as const, turnId: "turn-1", tool: { name: mcpRun.title, itemId: "item-run", ok: true } },
      { id: "m-plan", at: 11, role: "bot" as const, kind: "activity" as const, turnId: "turn-1", tool: { name: mcpPlan.title, itemId: "item-plan", ok: true } },
    );
    const digest = buildTurnDigest({
      turnId: "turn-1",
      botId: "bot-1",
      threadId: "t1",
      at: 20,
      durationMs: 1000,
      activities,
      memory: [],
      reply: "done",
      hookCoverage: "preview",
    });
    expect(digest.tools.map((t) => [t.name, t.count])).toEqual([
      ["Read", 5],
      ["mcp__agents__run_on_computer", 1],
      ["mcp__agents__set_plan", 1],
    ]);
  });
});
