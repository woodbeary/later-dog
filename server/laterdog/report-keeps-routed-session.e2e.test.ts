import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog, verificationServerEnvironment } from "../../scripts/control-laterdog.ts";
import { waitForExit } from "../testing/cleanup.ts";

const MODEL = "claude-sonnet-5";
const VERSION = "2.1.270";
const jsonl = (path: string): any[] => existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
const count = (text: string, needle: string) => text.split(needle).length - 1;

it("keeps a dog's session when a teammate reports into a chat its account battery runs on another account", async () => {
  const env = { FAKE_CLAUDE_VERSION: VERSION };
  const fixture = await launchVerificationServer(env, undefined, undefined, undefined, undefined, { scripted: true });
  const { dataDir, url, logPath } = fixture.info;
  const planPath = join(dataDir, "room-plan.json");
  const launchesPath = join(dataDir, "launches.jsonl");
  const outOfUsage = join(dataDir, "account-1-out-of-usage");
  const helperGate = join(dataDir, "helper.gate");
  let server: ChildProcess | undefined;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) });
    const result = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result;
  };
  try {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const configPath = join(dataDir, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    const wrapper = join(dataDir, "claude-launches.mjs");
    writeFileSync(wrapper, [
      "#!/usr/bin/env node",
      'import { appendFileSync, readFileSync } from "node:fs";',
      "const argv = process.argv.slice(2);",
      "const after = (flag) => { const i = argv.indexOf(flag); return i === -1 ? null : argv[i + 1] ?? null; };",
      "let botId = null;",
      'try { for (const s of Object.values(JSON.parse(readFileSync(after("--mcp-config"), "utf8")).mcpServers ?? {})) botId = s?.env?.LATERDOG_BOT_ID ?? botId; } catch {}',
      `if (after("--resume") || after("--session-id")) appendFileSync(${JSON.stringify(launchesPath)}, JSON.stringify({ botId, mode: process.env.FAKE_CLAUDE_MODE, resume: after("--resume"), sessionId: after("--session-id") }) + "\\n");`,
      `await import(${JSON.stringify(pathToFileURL(config.instances.claude.config.cli).href)});`,
    ].join("\n"), { mode: 0o700 });
    const shared = { FAKE_CLAUDE_ROOM_PLAN: planPath, FAKE_CLAUDE_VERSION: VERSION };
    config.instances.claude = { ...config.instances.claude, displayName: "Claude account 1", config: { ...config.instances.claude.config, cli: wrapper },
      environment: { ...shared, FAKE_CLAUDE_MODE: "usage-limit", FAKE_CLAUDE_USAGE_LIMIT_GATE: outOfUsage, FAKE_CLAUDE_USAGE_RESETS_IN: "3600" } };
    config.instances["claude-two"] = { driver: "claudeAgent", displayName: "Claude account 2",
      config: { cli: wrapper, configDir: join(dataDir, "providers", "claude-two") }, environment: { ...shared, FAKE_CLAUDE_MODE: "happy" } };
    config.accountBattery = { enabled: true, order: { claudeAgent: ["claude", "claude-two"] } };
    writeFileSync(configPath, JSON.stringify(config));
    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      env: verificationServerEnvironment(env, dataDir, Number(new URL(url).port)),
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => { try { return (await fetch(url + "/api/health", { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; } }, { timeout: 20_000 }).toBe(true);

    const newBot = async (name: string, section: string) => (await runControlLaterDog(["new-bot", "--name", name, "--section", section, "--url", url]) as any).bot;
    const lead = await newBot("Lead", "Leadership");
    const helper = await newBot("Helper", "Engineering");
    await api("PATCH", `/api/bots/${lead.id}`, { chiefOfStaff: true, managedSections: ["Engineering"], acknowledgePeerScope: true });
    const threadId = lead.activeTaskId as string;
    await api("PATCH", `/api/bots/${lead.id}/tasks/${threadId}`, { modelSelection: { instanceId: "claude", model: MODEL }, updateBotDefault: true });
    await api("PATCH", `/api/bots/${helper.id}/tasks/${helper.activeTaskId}`, { modelSelection: { instanceId: "claude-two", model: MODEL }, updateBotDefault: true });

    const plan: Record<string, unknown> = {};
    const send = (text: string) => {
      writeFileSync(planPath, JSON.stringify(plan));
      return api("POST", `/api/bots/${lead.id}/messages`, { text, threadId });
    };
    const settled = async () => expect((await runControlLaterDog(["wait", "--bot", lead.id, "--task", threadId, "--timeout", "40", "--url", url]) as any).status).toBe("settled");
    const rows = async (): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages;
    const turns = () => jsonl(`${planPath}.evidence.jsonl`).filter((turn) => turn.botId === lead.id);
    const launches = () => jsonl(launchesPath).filter((launch) => launch.botId === lead.id);
    const own = async () => (await api("GET", "/api/bots?messages=0")).bots.find((entry: any) => entry.id === lead.id).modelSelection.instanceId;

    writeFileSync(outOfUsage, "out of usage");
    plan[lead.id] = { reply: "Noted." };
    await send("Remember: the final answer must use the codename ORCHID_7Q.");
    await settled();
    expect(launches().at(-1)?.mode, "the chat runs on account 2 after account 1 ran out").toBe("happy");
    expect(await own(), "the dog keeps its own account while this chat runs on the other").toBe("claude");

    plan[helper.id] = { reply: "RESULT_NUMBER_START 555-0100 RESULT_NUMBER_END", gateFile: helperGate };
    plan[lead.id] = { steps: [{ arguments: { bot_ids: [helper.id], request_key: "number", message: "Find the phone number." } }], reply: "Assigned", resumeReply: "Done" };
    await send("Ask Helper for the number.");
    await expect.poll(async () => {
      const path = await rows();
      const assigned = path.find((row) => row.role === "bot" && row.kind === "text" && row.text === "Assigned");
      return Boolean(assigned && path.some((row) => row.kind === "digest" && row.turnId === assigned.turnId));
    }, { message: "the delegating turn ends before the teammate reports", timeout: 30_000, interval: 100 }).toBe(true);
    const before = launches().length;
    writeFileSync(helperGate, "open");
    await settled();

    const returned = turns().at(-1);
    expect(returned?.resumed, "the teammate's result wakes the dog").toBe(true);
    const text = String(returned?.prompt?.message?.content ?? "");
    expect(count(text, "RESULT_NUMBER_START"), "the result reaches the dog once").toBe(1);
    expect(text, "the dog continues its session instead of being handed the whole chat again").not.toContain("ORCHID_7Q");
    const after = launches().slice(before);
    expect(after.every((launch) => launch.resume !== null), `no new session: ${JSON.stringify(after)}`).toBe(true);
    expect((await rows()).filter((row) => row.kind === "compaction")).toEqual([]);
    expect(await own()).toBe("claude");
  } finally {
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
  }
}, 120_000);
