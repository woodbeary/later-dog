import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog, verificationServerEnvironment } from "../scripts/control-laterdog.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { readUsage } from "./usage-ledger.ts";
import { readJsonLines } from "./testing/json-lines.ts";
import { restingSignedIn } from "./testing/battery-rests.ts";
import { openSse } from "./testing/sse.ts";

const MODEL = "claude-sonnet-5";
const FIRST = { instanceId: "claude", model: MODEL };
const jsonLines = (path: string): any[] => existsSync(path)
  ? readJsonLines(path) : [];
const promptText = (prompt: any): string => JSON.stringify(prompt?.message?.content ?? prompt);

interface BatteryFixture {
  api: (method: string, path: string, body?: unknown, expectedStatus?: number) => Promise<any>;
  control: (...args: string[]) => Promise<any>;
  firstPrompts: () => any[];
  secondPrompts: () => any[];
  gate: string;
  release: string;
  slowGate: string;
  stepGate: string;
  usageAsked: () => string;
  dataDir: string;
  thirdPrompts: () => any[];
  secondHookAnswers: () => any[];
  secondDenials: () => any[];
  codexCalls: () => Array<{ method: string; params: any }>;
  bookedTo: (threadId: string) => string[];
  evidence: unknown[];
  url: string;
  restart: (beforeStart?: () => void) => Promise<void>;
}

async function withBatteryFixture(
  options: { enabled?: boolean; secondOutOfUsage?: boolean; secondGated?: boolean; afterTool?: boolean; resetsIn?: number; gated?: boolean; scripted?: boolean; delegateBeforeLimit?: boolean; crossProvider?: boolean; signedOut?: boolean; defaultEnabled?: boolean; synthetic?: "grokAgent"; signInEnds?: boolean; slowFirst?: boolean; chiefHappy?: boolean; sessions?: boolean; firstRateLimit?: unknown; helperAtLimit?: boolean; stepThenHang?: unknown; secondRateLimit?: unknown; retryScale?: number; secondCalls?: unknown[]; stepGated?: boolean; secondCodex?: boolean; planUsage?: Record<string, unknown> },
  check: (fixture: BatteryFixture) => Promise<void>,
) {
  const fixture = await launchVerificationServer({});
  const { dataDir, url, logPath } = fixture.info;
  const gate = join(dataDir, "account-1-out-of-usage");
  const firstFile = join(dataDir, "account-1-prompts.jsonl");
  const thirdFile = join(dataDir, "account-3-prompts.jsonl");
  const codexLog = join(dataDir, "codex-calls.jsonl");
  const release = join(dataDir, "usage-limit-release");
  const slowGate = join(dataDir, "slow-finish");
  const stepGate = join(dataDir, "step-finish");
  const usageStub = join(dataDir, "plan-usage-stub.mjs");
  const usageLog = join(dataDir, "plan-usage-asked.txt");
  const roomPlan = options.scripted ? { FAKE_CLAUDE_ROOM_PLAN: join(dataDir, "room-plan.json") } : {};
  const secondFile = join(dataDir, "account-2-prompts.jsonl");
  const sessions = options.sessions ? { FAKE_CLAUDE_SESSION_WRITE: "1", FAKE_CLAUDE_SESSION_PROBE: join(dataDir, "session-probe.ndjson") } : {};
  const evidence: unknown[] = [{ url, options }];
  let server: ChildProcess | undefined;
  const api = async (method: string, path: string, body?: unknown, expectedStatus?: number) => {
    const response = await fetch(url + path, {
      method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000),
    });
    const result = await response.json();
    const context = `${method} ${path}: ${JSON.stringify(result)}`;
    if (expectedStatus === undefined) expect(response.ok, context).toBe(true);
    else expect(response.status, context).toBe(expectedStatus);
    return result;
  };
  const control = async (...args: string[]) => {
    const result = await runControlLaterDog([...args, "--url", url]) as any;
    evidence.push({ command: args, result });
    return result;
  };
  try {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const configPath = join(dataDir, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    const cli = config.instances.claude.config.cli;
    config.instances.claude = {
      ...config.instances.claude, displayName: "Claude account 1",
      environment: {
        ...roomPlan,
        ...sessions,
        ...(options.firstRateLimit ? { FAKE_CLAUDE_RATE_LIMIT_INFO: JSON.stringify(options.firstRateLimit) } : {}),
        ...(options.delegateBeforeLimit ? { FAKE_CLAUDE_USAGE_LIMIT_ROOM_PLAN: join(dataDir, "room-plan.json") } : {}),
        ...(options.gated ? { FAKE_CLAUDE_USAGE_LIMIT_RELEASE: release } : {}),
        FAKE_CLAUDE_MODE: options.stepThenHang ? "hang" : options.signInEnds ? "not-logged-in" : options.slowFirst ? "slow" : "usage-limit", FAKE_CLAUDE_SLOW_FINISH_GATE: slowGate, FAKE_CLAUDE_USAGE_LIMIT_GATE: gate, FAKE_CLAUDE_USAGE_RESETS_IN: String(options.resetsIn ?? 3_600),
        FAKE_CLAUDE_PROMPTS: firstFile, FAKE_CLAUDE_TOOL_CALLS: "[]",
        ...(options.signedOut ? { FAKE_CLAUDE_AUTH: "out" } : {}),
        ...(options.afterTool ? { FAKE_CLAUDE_USAGE_LIMIT_AFTER_TOOL: "1" } : {}),
        ...(options.stepThenHang ? { FAKE_CLAUDE_STEP_THEN_HANG: JSON.stringify(options.stepThenHang), FAKE_CLAUDE_RELEASE: release } : {}),
        ...(options.stepGated ? { FAKE_CLAUDE_STEP_GATE: stepGate } : {}),
        ...(options.helperAtLimit ? { FAKE_CLAUDE_USAGE_LIMIT_WITH_HELPER: "1", FAKE_CLAUDE_STAYS_AFTER_INPUT: "1", FAKE_CLAUDE_EXIT_DELAY_MS: "1500" } : {}),
      },
    };
    config.instances["claude-two"] = {
      driver: "claudeAgent", displayName: "Claude account 2",
      config: { cli, configDir: join(dataDir, "providers", "claude-two") },
      environment: {
        ...roomPlan,
        ...sessions,
        FAKE_CLAUDE_MODE: options.secondOutOfUsage ? "usage-limit" : "happy", FAKE_CLAUDE_PROMPTS: secondFile, FAKE_CLAUDE_TOOL_CALLS: "[]",
        ...(options.secondRateLimit ? { FAKE_CLAUDE_RATE_LIMIT_INFO: JSON.stringify(options.secondRateLimit) } : {}),
        ...(options.secondGated ? { FAKE_CLAUDE_USAGE_LIMIT_RELEASE: release } : {}),
        ...(options.signedOut ? { FAKE_CLAUDE_AUTH: "out" } : {}),
        FAKE_CLAUDE_REPLIES: JSON.stringify(["hello from account 2"]),
        ...(options.secondCalls ? {
          FAKE_CLAUDE_HOOKS: "1", FAKE_CLAUDE_ASK_BEFORE_TOOLS: "1", FAKE_CLAUDE_TOOL_CALLS: JSON.stringify(options.secondCalls),
          FAKE_CLAUDE_POST_TOOL_OUTPUT: join(dataDir, "account-2-post-tool.jsonl"), FAKE_CLAUDE_DENIALS: join(dataDir, "account-2-denied.jsonl"),
        } : {}),
      },
    };
    if (options.scripted) config.instances["chief-account"] = {
      ...config.instances["claude-two"], displayName: "Chief account",
      config: { cli, configDir: join(dataDir, "providers", "chief-account") },
      ...(options.chiefHappy ? { access: "custom", environment: { ...roomPlan, FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_TOOL_CALLS: "[]" } } : {}),
    };
    if (options.crossProvider) config.instances["codex-last"] = {
      driver: "codex", displayName: "Codex final account",
      config: { cli: fileURLToPath(new URL("./testing/fake-codex-app-server.ts", import.meta.url)) },
      environment: { FAKE_CODEX_MODE: "resume", FAKE_CODEX_PROMPTS: thirdFile, FAKE_CODEX_CALLS_LOG: codexLog, FAKE_CODEX_REPLY: "Finished on Codex", FAKE_CODEX_ACCOUNT_EMAIL: "codex@example.test" },
    };
    if (options.secondCodex) config.instances["codex-two"] = {
      ...config.instances["codex-last"], displayName: "Codex second account",
      environment: { ...config.instances["codex-last"].environment, CODEX_HOME: join(dataDir, "providers", "codex-two"), FAKE_CODEX_ACCOUNT_EMAIL: "second@example.test" },
    };
    for (const account of Object.keys(options.planUsage ?? {})) {
      const claude = account.startsWith("claude");
      const folder = account === "codex-last" ? join(dataDir, ".codex") : join(dataDir, "providers", account);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, claude ? ".credentials.json" : "auth.json"), JSON.stringify(claude
        ? { claudeAiOauth: { accessToken: account, expiresAt: Date.now() + 86_400_000 } } : { tokens: { access_token: account } }));
    }
    if (options.planUsage) writeFileSync(usageStub, `import { appendFileSync } from "node:fs";
const real = globalThis.fetch;
const readings = ${JSON.stringify(options.planUsage)};
globalThis.fetch = async (input, init) => {
  const url = String(input?.url ?? input);
  if (url !== "https://api.anthropic.com/api/oauth/usage" && url !== "https://chatgpt.com/backend-api/wham/usage") return real(input, init);
  const account = new Headers(init?.headers).get("authorization")?.slice("Bearer ".length);
  appendFileSync(${JSON.stringify(usageLog)}, account + "\\n");
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  return readings[account] ? Response.json(readings[account]) : new Response("{}", { status: 401 });
};
`);
    config.accountBattery = { enabled: options.enabled !== false, order: { claudeAgent: ["claude", "claude-two"] } };
    if (options.defaultEnabled) delete config.accountBattery;
    if (options.synthetic) config.instances.synthetic = {
      driver: options.synthetic,
      config: { cli: fileURLToPath(new URL("./testing/fake-acp-cli.ts", import.meta.url)) },
      environment: { FAKE_ACP_MODE: "echo-gated", FAKE_ACP_GATE_FILE: release, FAKE_ACP_MODELS: "fake-model", FAKE_ACP_DUMP: join(dataDir, "synthetic"), FAKE_ACP_DUMP_PROMPT: "1" },
    };
    writeFileSync(configPath, JSON.stringify(config));
    const restart = async (beforeStart?: () => void) => {
      await waitForExit(server, { signal: "SIGTERM" });
      beforeStart?.();
      const log = openSync(logPath, "a", 0o600);
      server = spawn(process.execPath, ["--experimental-strip-types", ...(options.planUsage ? ["--import", pathToFileURL(usageStub).href] : []), fileURLToPath(new URL("./index.ts", import.meta.url))], {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env: { ...verificationServerEnvironment({}, dataDir, Number(new URL(url).port)), LATERDOG_CARRY_START_RETRY_SCALE: String(options.retryScale ?? 1) }, stdio: ["ignore", log, log],
      });
      closeSync(log);
      await expect.poll(async () => {
        try { return (await fetch(url + "/api/health", { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
      }, { timeout: 20_000 }).toBe(true);
    };
    await restart();
    const bookedTo = (threadId: string) => readUsage(dataDir, { from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 86_400_000) })
      .filter((row) => row.threadId === threadId).map((row) => row.instanceId);
    const codexCalls = () => jsonLines(codexLog);
    await check({ url, api, control, release, slowGate, stepGate, usageAsked: () => existsSync(usageLog) ? readFileSync(usageLog, "utf8") : "", dataDir, thirdPrompts: () => jsonLines(thirdFile), codexCalls, firstPrompts: () => jsonLines(firstFile), secondPrompts: () => jsonLines(secondFile), gate, bookedTo, evidence, restart,
      secondHookAnswers: () => jsonLines(join(dataDir, "account-2-post-tool.jsonl")), secondDenials: () => jsonLines(join(dataDir, "account-2-denied.jsonl")) });
  } finally {
    evidence.push({ firstPrompts: jsonLines(firstFile), secondPrompts: jsonLines(secondFile) });
    const evidencePath = `${logPath}.account-battery.json`;
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
    const receipts = process.env.BATTERY_RECEIPTS_DIR;
    if (receipts) {
      const name = (expect.getState().currentTestName ?? "battery").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 80);
      mkdirSync(receipts, { recursive: true });
      writeFileSync(join(receipts, `${name}.json`), JSON.stringify(evidence, null, 2));
    }
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
    console.info(JSON.stringify({ logPath, evidencePath, fixtureRemoved: !existsSync(dataDir) }));
  }
}

async function batteryBot({ api, control }: BatteryFixture, name: string, selection = FIRST) {
  const { bot } = await control("new-bot", "--name", name);
  const threadId = bot.activeTaskId as string;
  await api("PATCH", `/api/bots/${bot.id}/tasks/${threadId}`, { modelSelection: selection, updateBotDefault: true });
  const messages = async (): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages;
  const task = async () => (await api("GET", "/api/bots")).bots.find((entry: any) => entry.id === bot.id)
    .tasks.find((entry: any) => entry.threadId === threadId);
  const send = (text: string) => control("send", "--bot", bot.id, "--task", threadId, "--text", text);
  const settled = async (done: (rows: any[]) => boolean) => {
    await expect.poll(async () => !(await task()).busy && done(await messages()), { timeout: 30_000, interval: 250 }).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((await task()).busy).toBe(false);
  };
  return { bot, threadId, messages, task, send, settled };
}

const switches = (rows: any[]) => rows.filter((row) => row.tool?.name?.startsWith("recovery: Switched to"));
const carried = (rows: any[]) => rows.filter((row) => row.tool?.carry);
const limitRows = (rows: any[]) => rows.filter((row) => row.tool?.ok === false && /hit your session limit/.test(row.tool.name));
const lastReply = (rows: any[]) => rows.findLast((row) => row.role === "bot" && row.kind === "text");
const heldForOff = { kind: "needs-you", what: "Turn Claude account 1 back on", hold: { account: "Claude account 1", accountId: "claude", why: "off" } };
const repliesAfter = (rows: any[], text: string) =>
  rows.slice(rows.findIndex((row) => row.role === "user" && row.text === text)).filter((row) => row.role === "bot" && row.kind === "text");

it("carries on with account 2 when account 1 hits its limit while a helper is still running", async () => {
  await withBatteryFixture({ helperAtLimit: true }, async (fixture) => {
    const chat = await batteryBot(fixture, "Battery helper");
    writeFileSync(fixture.gate, "out of usage");
    await chat.send("WORK_THROUGH_THE_NIGHT_5K");
    await chat.settled((rows) => lastReply(rows)?.text === "hello from account 2");
    const rows = await chat.messages();
    fixture.evidence.push({ afterSwitch: rows });
    expect(switches(rows)).toHaveLength(1);
    expect(rows.filter((row) => /still working|Trying again/.test(row.tool?.name ?? ""))).toEqual([]);
    expect(fixture.secondPrompts()).toHaveLength(1);
  });
}, 90_000);

it("lets account 2 check the work and message both helpers that stopped with account 1, with no hold and no early end", async () => {
  const resume = (to: string) => ({ name: "SendMessage", input: { to, message: "Carry on where you stopped." }, ok: true, output: "resumed" });
  const secondCalls = [
    { name: "Read", input: { file_path: "notes.txt" }, ok: true, output: "two helpers were reading ledgers" },
    { name: "Grep", input: { pattern: "ledger" }, ok: true, output: "notes.txt" },
    { name: "Bash", input: { command: "echo checked" }, ok: true, output: "checked" },
    resume("a0000000000000001"),
    resume("a0000000000000002"),
  ];
  await withBatteryFixture({ helperAtLimit: true, afterTool: true, secondCalls }, async (fixture) => {
    const chat = await batteryBot(fixture, "Battery resumer");
    writeFileSync(fixture.gate, "out of usage");
    await chat.send("READ_BOTH_LEDGERS_7Q");
    await chat.settled((rows) => lastReply(rows)?.text === "hello from account 2");
    expect(fixture.secondPrompts()).toHaveLength(1);
    expect(promptText(fixture.secondPrompts()[0])).toContain("do not start a stopped helper over");
    expect(fixture.secondDenials()).toEqual([]);
    expect(fixture.secondHookAnswers().map((answer) => answer.tool)).toEqual(secondCalls.map((call) => call.name));
    expect(fixture.secondHookAnswers().filter((answer) => answer.hook.includes('"continue":false'))).toEqual([]);
  });
}, 90_000);

it("keeps the hand-off rules when account 1 ran out before any tool and the request starts over on account 2", async () => {
  const secondCalls = [
    { name: "Read", input: { file_path: "notes.txt" }, ok: true, output: "two ledgers" },
    { name: "Grep", input: { pattern: "ledger" }, ok: true, output: "notes.txt" },
    { name: "Bash", input: { command: "echo checked" }, ok: true, output: "checked" },
  ];
  await withBatteryFixture({ secondCalls }, async (fixture) => {
    const chat = await batteryBot(fixture, "Battery starter");
    writeFileSync(fixture.gate, "out of usage");
    await chat.send("COUNT_THE_LEDGERS_4T");
    await chat.settled((rows) => lastReply(rows)?.text === "hello from account 2");
    expect(promptText(fixture.secondPrompts()[0])).toContain("COUNT_THE_LEDGERS_4T");
    expect(promptText(fixture.secondPrompts()[0])).not.toContain("do not start a stopped helper over");
    expect([...new Set(fixture.secondDenials().map((denial) => denial.tool))]).toEqual(["Bash"]);
  });
}, 90_000);

const waitingRows = (rows: any[]) => rows.filter((row) => row.tool?.name?.startsWith("recovery: Couldn't carry on just yet."));

async function unstartable(fixture: BatteryFixture, name: string) {
  const chat = await batteryBot(fixture, name);
  writeFileSync(fixture.gate, "out of usage");
  await chat.send("CARRY_THIS_ON_2M");
  await expect.poll(() => fixture.firstPrompts().length, { timeout: 30_000 }).toBe(1);
  await fixture.api("PATCH", `/api/bots/${chat.bot.id}`, { computer: "cloud" });
  writeFileSync(fixture.release, "go");
  return chat;
}

it("carries on after all when a continuation that could not start can start again", async () => {
  await withBatteryFixture({ gated: true, retryScale: 0.4 }, async (fixture) => {
    const chat = await unstartable(fixture, "Battery retry");
    await expect.poll(async () => waitingRows(await chat.messages()).length, { timeout: 30_000, interval: 100 }).toBe(1);
    await fixture.api("PATCH", `/api/bots/${chat.bot.id}`, { computer: "off" });
    await chat.settled((rows) => lastReply(rows)?.text === "hello from account 2");
    const rows = await chat.messages();
    fixture.evidence.push({ afterRetry: rows });
    expect(rows.filter((row) => row.turnSucceeded === false)).toEqual([]);
    expect(rows.filter((row) => row.role === "user" && row.text === "CARRY_THIS_ON_2M")).toHaveLength(1);
  });
}, 90_000);

it("carries on after a restart that came while it was waiting to try again", async () => {
  await withBatteryFixture({ gated: true, retryScale: 4 }, async (fixture) => {
    const chat = await unstartable(fixture, "Battery restart");
    await expect.poll(async () => waitingRows(await chat.messages()).length, { timeout: 30_000, interval: 100 }).toBe(1);
    await fixture.api("PATCH", `/api/bots/${chat.bot.id}`, { computer: "off" });
    await fixture.restart();
    await chat.settled((rows) => lastReply(rows)?.text === "hello from account 2");
    const rows = await chat.messages();
    fixture.evidence.push({ afterRestart: rows });
    expect(rows.filter((row) => row.turnSucceeded === false)).toEqual([]);
    expect(rows.filter((row) => row.role === "user" && row.text === "CARRY_THIS_ON_2M")).toHaveLength(1);
  });
}, 90_000);

it("tries a continuation that cannot start three more times before it says so", async () => {
  await withBatteryFixture({ gated: true, retryScale: 0.02 }, async (fixture) => {
    const stream = await openSse(`${fixture.url}/api/events`);
    const buzzes = () => stream.frames.filter((frame) => frame.kind === "notify" && frame.notification?.kind === "turn-failed");
    const chat = await unstartable(fixture, "Battery give up");
    await chat.settled((rows) => rows.some((row) => row.turnSucceeded === false));
    await stream.until((frame) => frame.kind === "notify" && frame.notification?.kind === "turn-failed");
    expect(buzzes()).toEqual([expect.objectContaining({ notification: expect.objectContaining({ botId: chat.bot.id, threadId: chat.threadId }) })]);
    stream.close();
    const rows = await chat.messages();
    fixture.evidence.push({ afterRetries: rows });
    expect(waitingRows(rows)).toHaveLength(3);
    expect(rows.filter((row) => row.turnSucceeded === false)).toHaveLength(1);
  });
}, 90_000);

it("continues on account 2 with the conversation carried over, switches once, and stays there after account 1's reset until the person picks it", async () => {
  await withBatteryFixture({ resetsIn: 15 }, async (fixture) => {
    const { api, control, firstPrompts, secondPrompts, gate, bookedTo, evidence } = fixture;
    const chat = await batteryBot(fixture, "Battery switch");
    await chat.send("REMEMBER_BATTERY_HISTORY_7Q");
    await chat.settled((rows) => lastReply(rows)?.text === "hello from fake claude");
    expect(firstPrompts()).toHaveLength(1);
    expect(secondPrompts()).toHaveLength(0);

    writeFileSync(gate, "out of usage");
    const text = "SWITCH_ACCOUNTS_ONCE_8R";
    await chat.send(text);
    await chat.settled((rows) => lastReply(rows)?.text === "hello from account 2");
    expect(firstPrompts()).toHaveLength(2);
    expect(secondPrompts()).toHaveLength(1);
    const carried = promptText(secondPrompts()[0]);
    expect(carried).toContain("REMEMBER_BATTERY_HISTORY_7Q");
    expect(carried).toContain("hello from fake claude");
    expect(carried.split(text)).toHaveLength(2);
    const rows = await chat.messages();
    evidence.push({ afterSwitch: rows });
    expect(rows.filter((row) => row.role === "user" && row.text === text)).toHaveLength(1);
    expect(rows.find((row) => row.role === "user" && row.text === text).requestPending).toBe(false);
    expect(limitRows(rows)).toHaveLength(0);
    expect(rows.some((row) => row.role === "bot" && row.kind === "text" && /hit your/.test(row.text ?? ""))).toBe(false);
    expect(switches(rows).map((row) => row.tool.name)).toEqual([
      expect.stringMatching(/^recovery: Switched to Claude account 2 — Claude account 1 hit its 5-hour limit, resets (?:[A-Z][a-z]{2} \d{1,2} )?at \d{1,2}:\d\d [AP]M\.$/),
    ]);
    expect(lastReply(rows)).toMatchObject({ text: "hello from account 2", turnSucceeded: true });
    expect(rows.filter((row) => row.turnSucceeded === false)).toEqual([]);
    expect(rows.filter((row) => row.kind === "digest" && row.turnMoved === true)).toHaveLength(1);
    expect((await chat.task()).modelSelection ?? (await api("GET", "/api/bots")).bots.find((entry: any) => entry.id === chat.bot.id).modelSelection)
      .toMatchObject(FIRST);
    const resting = (await api("GET", "/api/config")).accountBattery;
    expect(resting.enabled).toBe(true);
    expect(resting.order.claudeAgent).toEqual(["claude", "claude-two"]);
    expect(Date.parse(resting.resting.claude.until)).toBeGreaterThan(Date.now() - 1_000);
    expect(resting.resting["claude-two"]).toBeUndefined();

    await chat.send("STILL_RESTING_3T");
    await chat.settled((rows) => rows.at(-1)?.role === "bot" && secondPrompts().length === 2);
    expect(firstPrompts()).toHaveLength(2);
    expect(secondPrompts()).toHaveLength(2);

    rmSync(gate);
    await expect.poll(async () => restingSignedIn((await api("GET", "/api/config")).accountBattery), { timeout: 30_000, interval: 500 }).toEqual([]);
    await chat.send("STAYS_ON_SECOND_9S");
    await chat.settled((rows) => rows.at(-1)?.role === "bot" && secondPrompts().length === 3);
    expect(firstPrompts()).toHaveLength(2);
    expect((await api("GET", "/api/config")).accountBattery.routed[chat.threadId]).toMatchObject({ from: "claude", on: "claude-two" });
    await api("PATCH", `/api/bots/${chat.bot.id}/tasks/${chat.threadId}`, { modelSelection: FIRST, updateBotDefault: true });
    await chat.send("PICKED_FIRST_2V");
    await chat.settled((rows) => rows.at(-1)?.role === "bot" && firstPrompts().length === 3);
    const final = await chat.messages();
    evidence.push({ final });
    expect(secondPrompts()).toHaveLength(3);
    expect(final.some((row) => /^notice: (?:Back on|Running on) Claude account 1/.test(row.tool?.name ?? ""))).toBe(false);
    expect(switches(final)).toHaveLength(1);
    await expect.poll(() => bookedTo(chat.threadId), { timeout: 10_000 })
      .toEqual(["claude", "claude", "claude-two", "claude-two", "claude-two", "claude"]);
    await control("messages", "--bot", chat.bot.id, "--task", chat.threadId, "--limit", "30");
  });
}, 120_000);

it("says an account rests because its sign-in ended, moves the chat on, and clears it when the person signs in", async () => {
  await withBatteryFixture({ signInEnds: true }, async (fixture) => {
    const { api, secondPrompts, evidence } = fixture;
    const chat = await batteryBot(fixture, "Sign-in ends");
    await chat.send("SIGN_IN_ENDS_4K");
    await chat.settled((rows) => lastReply(rows)?.text === "hello from account 2");
    expect(secondPrompts()).toHaveLength(1);
    const rows = await chat.messages();
    evidence.push({ afterSignInEnded: rows });
    expect(lastReply(rows)).toMatchObject({ text: "hello from account 2", turnSucceeded: true });
    expect(switches(rows).map((row) => row.tool.name)).toEqual([expect.stringMatching(/needs signing in again/)]);
    const battery = (await api("GET", "/api/config")).accountBattery;
    evidence.push({ battery });
    expect(battery.resting.claude).toMatchObject({ kind: "setup", why: "signInFailed" });
    expect(battery.resting["claude-two"]).toBeUndefined();
    expect(battery.troubles.claude).toEqual([expect.objectContaining({ kind: "sign_in" })]);

    const signIn = await api("POST", "/api/instances/claude/auth/start", {});
    evidence.push({ signIn });
    expect(signIn.auth.phase).toBe("succeeded");
    expect((await api("GET", "/api/config")).accountBattery.resting.claude).toBeUndefined();
  });
}, 120_000);

it("keeps the whole native session when a Claude chat moves to another Claude account, with nothing replayed or summarized", async () => {
  await withBatteryFixture({ sessions: true }, async (fixture) => {
    const { gate, dataDir, secondPrompts, evidence } = fixture;
    const chat = await batteryBot(fixture, "Battery session");
    await chat.send("FIRST_HISTORY_4K");
    await chat.settled((rows) => lastReply(rows)?.text === "hello from fake claude");
    writeFileSync(gate, "out of usage");
    await chat.send("MOVES_WITH_SESSION_5L");
    await chat.settled((rows) => lastReply(rows)?.text === "hello from account 2");
    const probe = jsonLines(join(dataDir, "session-probe.ndjson"));
    evidence.push({ probe });
    const turns = probe.filter((line) => line.sessionId !== "fake-session");
    const onSecond = turns.filter((line) => String(line.configDir).endsWith("claude-two"));
    expect(onSecond).toHaveLength(1);
    expect(onSecond[0]).toMatchObject({ resume: true, sessionId: turns[0].sessionId });
    expect(onSecond[0].sha256).toEqual(expect.any(String));
    expect(promptText(secondPrompts()[0])).not.toContain("FIRST_HISTORY_4K");
    const rows = await chat.messages();
    expect(rows.some((row) => row.kind === "compaction")).toBe(false);
    expect(switches(rows)).toHaveLength(1);
  });
}, 120_000);

it("runs on an account past its plan only on paid usage it has, and says so once; without it, moves on and says why", async () => {
  const resetsAt = Math.ceil(Date.now() / 1000) + 7_200;
  const windows = { five_hour: { utilization: 1, resetsAt }, seven_day: { utilization: 0.4, resetsAt: resetsAt + 86_400 } };
  await withBatteryFixture({ firstRateLimit: { status: "allowed_warning", rateLimitType: "five_hour", resetsAt, overageStatus: "allowed", isUsingOverage: true, unifiedWindows: windows } }, async (fixture) => {
    const { firstPrompts, secondPrompts, evidence } = fixture;
    const chat = await batteryBot(fixture, "Battery credits");
    await chat.send("SEES_THE_READING_6M");
    await chat.settled((rows) => lastReply(rows)?.text === "hello from fake claude");
    await chat.send("RUNS_ON_CREDITS_7N");
    await chat.settled((rows) => rows.at(-1)?.role === "bot" && firstPrompts().length === 2);
    await chat.send("STILL_ON_CREDITS_8P");
    await chat.settled((rows) => rows.at(-1)?.role === "bot" && firstPrompts().length === 3);
    const rows = await chat.messages();
    evidence.push({ credits: rows });
    expect(secondPrompts()).toHaveLength(0);
    expect(rows.filter((row) => String(row.tool?.name ?? "").startsWith("notice: Using credits on Claude account 1 — its 5-hour limit is used up until "))).toHaveLength(1);
  });
  await withBatteryFixture({ firstRateLimit: { status: "allowed", rateLimitType: "five_hour", resetsAt, overageStatus: "rejected", isUsingOverage: false, unifiedWindows: windows } }, async (fixture) => {
    const { firstPrompts, secondPrompts, evidence } = fixture;
    const chat = await batteryBot(fixture, "Battery no credits");
    await chat.send("SEES_THE_READING_9Q");
    await chat.settled((rows) => lastReply(rows)?.text === "hello from fake claude");
    await expect.poll(async () => (await fixture.api("GET", "/api/instances")).instances.find((instance: any) => instance.instanceId === "claude-two")?.snapshot?.authenticated, { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => (await fixture.api("GET", "/api/config")).accountBattery.resting.claude?.kind, { timeout: 20_000 }).toBe("session");
    await chat.send("MOVES_ON_10R");
    await chat.settled((rows) => lastReply(rows)?.text === "hello from account 2");
    const rows = await chat.messages();
    evidence.push({ noCredits: rows });
    expect(firstPrompts()).toHaveLength(1);
    expect(secondPrompts()).toHaveLength(1);
    expect(rows.filter((row) => /^notice: Running on Claude account 2 — Claude account 1 hit its 5-hour limit, resets (?:[A-Z][a-z]{2} \d{1,2} )?at \d{1,2}:\d\d [AP]M\.$/.test(row.tool?.name ?? ""))).toHaveLength(1);
    expect(rows.some((row) => /Using credits/.test(row.tool?.name ?? ""))).toBe(false);
  });
}, 180_000);

it("tells account 2 to continue, not redo, when a tool already ran on account 1", async () => {
  await withBatteryFixture({ afterTool: true }, async (fixture) => {
    const { firstPrompts, secondPrompts, gate, evidence } = fixture;
    const chat = await batteryBot(fixture, "Battery continuation");
    writeFileSync(gate, "out of usage");
    const text = "CONTINUE_DO_NOT_REDO_4C";
    await chat.send(text);
    await chat.settled((rows) => lastReply(rows)?.text === "hello from account 2");
    expect(firstPrompts()).toHaveLength(1);
    expect(secondPrompts()).toHaveLength(1);
    const sent = promptText(secondPrompts()[0]);
    expect(sent).toContain("without redoing finished work");
    expect(sent).toContain("its tool results are not in this session");
    expect(sent.split(text)).toHaveLength(2);
    const rows = await chat.messages();
    evidence.push({ rows });
    expect(rows.filter((row) => row.role === "user")).toHaveLength(1);
    expect(rows.some((row) => row.tool?.name === "Bash")).toBe(true);
    expect(switches(rows)).toHaveLength(1);
    expect(rows.find((row) => row.role === "user" && row.text === text).requestPending).toBe(false);
  });
}, 120_000);

it("tells account 2 its tool results came across when the session was carried over", async () => {
  await withBatteryFixture({ afterTool: true, sessions: true }, async (fixture) => {
    const chat = await batteryBot(fixture, "Battery carried results");
    writeFileSync(fixture.gate, "out of usage");
    await chat.send("CARRIED_RESULTS_2B");
    await chat.settled((rows) => lastReply(rows)?.text === "hello from account 2");
    const sent = promptText(fixture.secondPrompts()[0]);
    expect(sent).toContain("its tool results are in this session, so use them instead of running or reading the same things again.");
    expect(sent).not.toContain("tool results are not in this session");
  });
}, 120_000);

it("leaves an account between two steps once it is nearly out, and hands the next one the plan", async () => {
  const resetsAt = Math.ceil(Date.now() / 1000) + 7_200;
  const reading = (used: number) => ({ status: "allowed", rateLimitType: "five_hour", resetsAt,
    unifiedWindows: { five_hour: { utilization: used, resetsAt }, seven_day: { utilization: 0.2, resetsAt: resetsAt + 86_400 } } });
  await withBatteryFixture({ sessions: true, stepThenHang: reading(0.97), secondRateLimit: reading(0.2) }, async (fixture) => {
    const seed = await batteryBot(fixture, "Battery seed", { instanceId: "claude-two", model: MODEL });
    await seed.send("SEEDS_THE_READING_11S");
    await seed.settled((rows) => lastReply(rows)?.text === "hello from account 2");
    const chat = await batteryBot(fixture, "Battery early");
    await chat.send("LEAVES_BEFORE_EMPTY_12T");
    await chat.settled((rows) => lastReply(rows)?.text === "hello from account 2");
    const rows = await chat.messages();
    fixture.evidence.push({ early: rows });
    expect(rows.filter((row) => row.tool?.name === "notice: Running on Claude account 2 — Claude account 1 is nearly out of usage, so this moved before it could stop partway.")).toHaveLength(1);
    expect(limitRows(rows)).toEqual([]);
    expect(rows.filter((row) => /Stopped|didn't finish|failed/i.test(row.tool?.name ?? ""))).toEqual([]);
    expect(fixture.firstPrompts()).toHaveLength(1);
    expect(fixture.secondPrompts()).toHaveLength(2);
    const sent = promptText(fixture.secondPrompts()[1]);
    expect(sent).toContain("between two steps of your last turn");
    expect(sent).toContain("its tool results are in this session");
    expect(sent).toContain("Done: read the notes\\nDoing now: write the report\\nNot started: send it");
  });
}, 120_000);

it("leaves a nearly empty account a dog was given by default, and stays on one the person switched to", async () => {
  const resetsAt = Math.ceil(Date.now() / 1000) + 7_200;
  const reading = (used: number) => ({ status: "allowed", rateLimitType: "five_hour", resetsAt,
    unifiedWindows: { five_hour: { utilization: used, resetsAt }, seven_day: { utilization: 0.2, resetsAt: resetsAt + 86_400 } } });
  await withBatteryFixture({ firstRateLimit: reading(0.97), secondRateLimit: reading(0.2) }, async (fixture) => {
    const filled = await batteryBot(fixture, "Battery filled in");
    const picked = await batteryBot(fixture, "Battery picked");
    const seed = await batteryBot(fixture, "Battery seed");
    const switchTo = (chat: typeof filled, selection: Record<string, unknown>) =>
      fixture.api("PATCH", `/api/bots/${chat.bot.id}/tasks/${chat.threadId}`, { modelSelection: selection, updateBotDefault: true });
    await switchTo(seed, { ...FIRST, instanceId: "claude-two" });
    await seed.send("SEEDS_ACCOUNT_TWO_14A");
    await seed.settled((rows) => lastReply(rows)?.text === "hello from account 2");
    await filled.send("SEEDS_ACCOUNT_ONE_14B");
    await filled.settled((rows) => lastReply(rows)?.role === "bot");
    await switchTo(picked, { ...FIRST, instanceId: "claude-two" });
    await switchTo(picked, FIRST);
    await switchTo(filled, { ...FIRST, effort: "low" });

    await filled.send("FILLED_IN_14C");
    await filled.settled((rows) => lastReply(rows)?.text === "hello from account 2");
    await picked.send("PICKED_BY_HAND_14D");
    await picked.settled((rows) => lastReply(rows)?.role === "bot");

    const sent = (prompts: any[]) => prompts.map(promptText).join("\n");
    expect(sent(fixture.secondPrompts())).toContain("FILLED_IN_14C");
    expect(sent(fixture.firstPrompts())).toContain("PICKED_BY_HAND_14D");
    expect(sent(fixture.secondPrompts())).not.toContain("PICKED_BY_HAND_14D");
    expect((await picked.messages()).filter((row) => row.tool?.name?.includes("nearly out of usage"))).toEqual([]);
  });
}, 120_000);

const planRoom = (used: number) => ({ rate_limit: {
  primary_window: { used_percent: used, limit_window_seconds: 18_000, reset_at: Math.ceil(Date.now() / 1000) + 7_200 },
  secondary_window: { used_percent: used, limit_window_seconds: 604_800, reset_at: Math.ceil(Date.now() / 1000) + 86_400 },
} });
const claudeUsed = (used: number) => ({ five_hour: { utilization: used, resets_at: new Date(Date.now() + 7_200_000).toISOString() },
  seven_day: { utilization: 20, resets_at: new Date(Date.now() + 86_400_000).toISOString() } });
const nearlyOut = () => {
  const resetsAt = Math.ceil(Date.now() / 1000) + 7_200;
  return (used: number) => ({ status: "allowed", rateLimitType: "five_hour", resetsAt,
    unifiedWindows: { five_hour: { utilization: used, resetsAt }, seven_day: { utilization: 0.2, resetsAt: resetsAt + 86_400 } } });
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it("does not stop a turn for an account that a refreshed reading shows is nearly out too", async () => {
  const reading = nearlyOut();
  await withBatteryFixture({ stepThenHang: reading(0.97), secondRateLimit: reading(0.2), planUsage: { "claude-two": claudeUsed(97) } }, async (fixture) => {
    const seed = await batteryBot(fixture, "Battery seed", { instanceId: "claude-two", model: MODEL });
    await seed.send("SEEDS_THE_READING_15A");
    await seed.settled((rows) => lastReply(rows)?.text === "hello from account 2");
    const chat = await batteryBot(fixture, "Battery refreshed");
    await chat.send("REFRESH_SAYS_FULL_15B");
    await expect.poll(() => fixture.firstPrompts().length, { timeout: 30_000 }).toBe(1);
    await expect.poll(fixture.usageAsked, { timeout: 30_000 }).toContain("claude-two");
    await pause(2_500);
    writeFileSync(fixture.release, "finish");
    await chat.settled((rows) => lastReply(rows)?.text === "released");
    const rows = await chat.messages();
    fixture.evidence.push({ refreshed: rows });
    expect(fixture.firstPrompts()).toHaveLength(1);
    expect(fixture.secondPrompts()).toHaveLength(1);
    expect(rows.filter((row) => row.tool?.name?.includes("nearly out of usage"))).toEqual([]);
  });
}, 120_000);

it("leaves the running turn alone once the chat has been switched to another model", async () => {
  const reading = nearlyOut();
  await withBatteryFixture({ crossProvider: true, secondCodex: true, stepGated: true, stepThenHang: reading(0.97), planUsage: { "codex-last": planRoom(20), "codex-two": planRoom(20) } }, async (fixture) => {
    const chat = await batteryBot(fixture, "Battery switched");
    await fixture.api("GET", "/api/plan-usage?refresh=1");
    const model = (await fixture.api("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "codex-last").models.default;
    await chat.send("SWITCHED_MID_TURN_16A");
    await expect.poll(() => fixture.firstPrompts().length, { timeout: 30_000 }).toBe(1);
    await fixture.api("PATCH", `/api/bots/${chat.bot.id}/tasks/${chat.threadId}`, { modelSelection: { instanceId: "codex-last", model }, updateBotDefault: true });
    writeFileSync(fixture.stepGate, "finish the step");
    await pause(2_500);
    writeFileSync(fixture.release, "finish");
    await chat.settled((rows) => lastReply(rows)?.role === "bot");
    const rows = await chat.messages();
    fixture.evidence.push({ switched: rows });
    expect(fixture.thirdPrompts()).toEqual([]);
    expect(lastReply(rows)?.text).toBe("released");
    expect(fixture.firstPrompts()).toHaveLength(1);
  });
}, 120_000);

it("tries each account once and queues newer words while all accounts recharge", async () => {
  await withBatteryFixture({ secondOutOfUsage: true }, async (fixture) => {
    const { firstPrompts, secondPrompts, gate, evidence, api } = fixture;
    const chat = await batteryBot(fixture, "Battery both out");
    writeFileSync(gate, "out of usage");
    await chat.send("BOTH_OUT_OF_USAGE_5U");
    await chat.settled((rows) => switches(rows).length === 1 && limitRows(rows).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(firstPrompts()).toHaveLength(1);
    expect(secondPrompts()).toHaveLength(1);
    const rows = await chat.messages();
    evidence.push({ rows });
    expect(switches(rows)).toHaveLength(1);
    expect(limitRows(rows)).toHaveLength(1);
    expect(repliesAfter(rows, "BOTH_OUT_OF_USAGE_5U")).toEqual([]);
    expect(rows.findLast((row) => row.kind !== "digest")?.tool?.ok).toBe(false);
    const battery = (await api("GET", "/api/config")).accountBattery;
    expect(restingSignedIn(battery).sort()).toEqual(["claude", "claude-two"]);
    expect(battery.resting.chatgpt).toMatchObject({ kind: "setup", why: "signedOut" });
    const queued = await fixture.api("POST", `/api/bots/${chat.bot.id}/messages`, { threadId: chat.threadId, text: "ALL_RESTING_6W" });
    expect(queued.queued).toBe(true);
    expect(limitRows(await chat.messages())).toHaveLength(1);
    expect(firstPrompts()).toHaveLength(1);
    expect(secondPrompts()).toHaveLength(1);
    expect(switches(await chat.messages())).toHaveLength(1);
  });
}, 120_000);

it("waits when every account is out of usage, then picks up where it stopped once a limit resets", async () => {
  await withBatteryFixture({ secondOutOfUsage: true, resetsIn: 20 }, async (fixture) => {
    const { api, firstPrompts, secondPrompts, gate, bookedTo, evidence } = fixture;
    const chat = await batteryBot(fixture, "Battery walk away");
    writeFileSync(gate, "out of usage");
    const text = "WALK_AWAY_7K";
    await chat.send(text);
    await chat.settled((rows) => switches(rows).length === 1 && limitRows(rows).length === 1);
    const waiting = (await api("GET", "/api/config")).accountBattery.waiting;
    evidence.push({ waiting });
    expect(Object.keys(waiting)).toEqual([chat.threadId]);
    expect(Date.parse(waiting[chat.threadId])).toBeGreaterThan(Date.now());
    rmSync(gate);
    await expect.poll(async () => lastReply(await chat.messages())?.text, { timeout: 60_000, interval: 500 }).toBe("hello from fake claude");
    await chat.settled((rows) => lastReply(rows)?.text === "hello from fake claude");
    const rows = await chat.messages();
    evidence.push({ rows });
    expect(firstPrompts()).toHaveLength(2);
    expect(secondPrompts()).toHaveLength(1);
    expect(promptText(firstPrompts()[1])).toContain(text);
    expect(rows.filter((row) => row.role === "user")).toHaveLength(1);
    expect(rows.find((row) => row.role === "user" && row.text === text).requestPending).toBe(false);
    expect(switches(rows)).toHaveLength(1);
    expect(rows.filter((row) => row.tool?.name === "recovery: Picking up where it stopped, on Claude account 1.")).toHaveLength(1);
    expect(limitRows(rows)).toHaveLength(0);
    expect(rows.some((row) => row.tool?.name === "notice: Back on Claude account 1.")).toBe(false);
    expect((await api("GET", "/api/config")).accountBattery.waiting).toEqual({});
    await expect.poll(() => bookedTo(chat.threadId), { timeout: 10_000 }).toEqual(["claude", "claude-two", "claude"]);
  });
}, 150_000);

it("does not run a new message on an account the person switched off when nothing can cover", async () => {
  await withBatteryFixture({}, async (fixture) => {
    const { api, firstPrompts, secondPrompts, evidence } = fixture;
    const chat = await batteryBot(fixture, "Switched off");
    for (const id of ["claude", "claude-two"]) await api("PATCH", `/api/instances/${id}`, { enabled: false });
    await expect.poll(async () => (await api("GET", "/api/instances")).instances.filter((instance: any) => instance.enabled === false).length, { timeout: 20_000 }).toBe(2);
    const text = "OFF_ACCOUNT_7K";
    await chat.send(text).catch((error: unknown) => evidence.push({ sendError: String(error) }));
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    const rows = await chat.messages();
    const task = await chat.task();
    evidence.push({ offRows: rows, offTask: task, firstPrompts: firstPrompts().length, secondPrompts: secondPrompts().length });
    console.info(JSON.stringify({ offAccount: { rows: rows.map((row: any) => ({ role: row.role, kind: row.kind, text: row.text, tool: row.tool?.name, requestPending: row.requestPending })), work: task.work, busy: task.busy, firstPrompts: firstPrompts().length, secondPrompts: secondPrompts().length } }));
    expect(firstPrompts()).toHaveLength(0);
    expect(secondPrompts()).toHaveLength(0);
    expect(task.work).toEqual(heldForOff);
    await api("PATCH", "/api/instances/claude", { enabled: true });
    await expect.poll(async () => lastReply(await chat.messages())?.text, { timeout: 60_000, interval: 500 }).toBe("hello from fake claude");
    expect(firstPrompts()).toHaveLength(1);
    expect(promptText(firstPrompts()[0])).toContain(text);
  });
}, 150_000);

async function switchOff(fixture: BatteryFixture, ids: string[]) {
  for (const id of ids) await fixture.api("PATCH", `/api/instances/${id}`, { enabled: false });
  await expect.poll(async () => (await fixture.api("GET", "/api/instances")).instances.filter((instance: any) => ids.includes(instance.instanceId) && instance.enabled === false).length, { timeout: 20_000 }).toBe(ids.length);
}

async function holdOnOff(fixture: BatteryFixture, name: string, text: string) {
  const chat = await batteryBot(fixture, name);
  await switchOff(fixture, ["claude", "claude-two"]);
  const sent = await fixture.api("POST", `/api/bots/${chat.bot.id}/messages`, { threadId: chat.threadId, text });
  expect(sent.queued).toBe(true);
  await expect.poll(async () => (await chat.task()).work, { timeout: 10_000 }).toEqual(heldForOff);
  return { chat, queueId: sent.queueId as string };
}

it("keeps a held message held across a restart, and runs it once the account is back on", async () => {
  await withBatteryFixture({}, async (fixture) => {
    const { api, firstPrompts, secondPrompts, dataDir, evidence } = fixture;
    const { chat } = await holdOnOff(fixture, "Held over restart", "HELD_OVER_RESTART");
    expect(JSON.parse(readFileSync(join(dataDir, "limit-hold.json"), "utf8")).waiting[chat.threadId]).toMatchObject({ person: true });
    await fixture.restart();
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    const rows = await chat.messages();
    evidence.push({ afterRestart: rows });
    expect(firstPrompts()).toHaveLength(0);
    expect(secondPrompts()).toHaveLength(0);
    expect(rows.some((row: any) => row.role === "user" && row.text === "HELD_OVER_RESTART")).toBe(false);
    expect((await chat.task()).work).toEqual(heldForOff);
    expect((await api("GET", "/api/config")).accountBattery.waiting).toEqual({});
    await api("PATCH", "/api/instances/claude", { enabled: true });
    await expect.poll(async () => lastReply(await chat.messages())?.text, { timeout: 30_000, interval: 500 }).toBe("hello from fake claude");
    expect(firstPrompts()).toHaveLength(1);
    expect(promptText(firstPrompts()[0])).toContain("HELD_OVER_RESTART");
  });
}, 150_000);

it("lets go of the wait when the held message is cancelled", async () => {
  await withBatteryFixture({}, async (fixture) => {
    const { api, dataDir } = fixture;
    const { chat, queueId } = await holdOnOff(fixture, "Cancel held", "CANCEL_HELD");
    await api("DELETE", `/api/bots/${chat.bot.id}/queue/${queueId}`, { threadId: chat.threadId });
    await expect.poll(async () => (await chat.task()).work, { timeout: 10_000 }).toEqual({ kind: "idle" });
    expect(JSON.parse(readFileSync(join(dataDir, "limit-hold.json"), "utf8")).waiting[chat.threadId]).toBeUndefined();
    expect(fixture.firstPrompts()).toHaveLength(0);
  });
}, 90_000);

it("runs a held message at once when the person picks an account that can run", async () => {
  await withBatteryFixture({ crossProvider: true, enabled: false }, async (fixture) => {
    const { api } = fixture;
    const { chat } = await holdOnOff(fixture, "Pick while held", "PICK_WHILE_HELD");
    const codex = (await api("GET", "/api/instances")).instances.find((instance: any) => instance.instanceId === "codex-last");
    const started = Date.now();
    await api("PATCH", `/api/bots/${chat.bot.id}/tasks/${chat.threadId}`, { modelSelection: { instanceId: "codex-last", model: codex.models.default } });
    await expect.poll(async () => lastReply(await chat.messages())?.text, { timeout: 20_000, interval: 250 }).toBe("Finished on Codex");
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(fixture.firstPrompts()).toHaveLength(0);
    expect(fixture.secondPrompts()).toHaveLength(0);
    expect((await chat.task()).work.kind).not.toBe("needs-you");
  });
}, 90_000);

it("runs on an account of another engine at once when no account of its own engine is on, instead of holding the message", async () => {
  await withBatteryFixture({ crossProvider: true }, async (fixture) => {
    const { api } = fixture;
    const chat = await batteryBot(fixture, "Off with only Codex on");
    await switchOff(fixture, ["claude", "claude-two"]);
    const sent = await api("POST", `/api/bots/${chat.bot.id}/messages`, { threadId: chat.threadId, text: "OFF_TO_CODEX" });
    expect(sent.queued).toBeUndefined();
    await expect.poll(async () => lastReply(await chat.messages())?.text, { timeout: 20_000, interval: 250 }).toBe("Finished on Codex");
    expect(fixture.firstPrompts()).toHaveLength(0);
    expect(fixture.secondPrompts()).toHaveLength(0);
    expect(JSON.stringify(fixture.thirdPrompts())).toContain("OFF_TO_CODEX");
    expect((await chat.task()).work.kind).not.toBe("needs-you");
    expect((await api("GET", "/api/config")).accountBattery.routed?.[chat.threadId]).toMatchObject({ from: "claude", on: "codex-last" });
  });
}, 90_000);

it("leaves a message for a signed-out account to its own engine when only another engine is on, never moving it there by itself", async () => {
  await withBatteryFixture({ crossProvider: true, signedOut: true }, async (fixture) => {
    const { api } = fixture;
    const chat = await batteryBot(fixture, "Signed out with only Codex on");
    await expect.poll(async () => (await api("GET", "/api/instances")).instances
      .filter((instance: any) => ["claude", "claude-two"].includes(instance.instanceId) && instance.snapshot?.authenticated === false).length, { timeout: 20_000 }).toBe(2);
    await api("POST", `/api/bots/${chat.bot.id}/messages`, { threadId: chat.threadId, text: "SIGNED_OUT_STAYS" });
    await chat.settled(() => JSON.stringify(fixture.firstPrompts()).includes("SIGNED_OUT_STAYS"));
    expect(JSON.stringify(fixture.thirdPrompts())).not.toContain("SIGNED_OUT_STAYS");
    expect(fixture.codexCalls().filter((call) => call.method === "thread/start")).toHaveLength(0);
    expect((await api("GET", "/api/config")).accountBattery.routed?.[chat.threadId]).toBeUndefined();
  });
}, 90_000);

it("keeps Full access on another engine when a Full access dog's accounts are switched off, since a Full access dog decides instead of asking", async () => {
  await withBatteryFixture({ crossProvider: true }, async (fixture) => {
    const { api, dataDir } = fixture;
    const chat = await batteryBot(fixture, "Full access off");
    await fixture.restart(() => {
      const path = join(dataDir, "bots.json");
      const bots = JSON.parse(readFileSync(path, "utf8"));
      const saved = bots.find((bot: any) => bot.id === chat.bot.id);
      saved.approvalMode = "full"; saved.autoApprove = false;
      for (const task of saved.tasks ?? []) { task.approvalMode = "full"; task.autoApprove = false; }
      writeFileSync(path, JSON.stringify(bots, null, 2));
    });
    await switchOff(fixture, ["claude", "claude-two"]);
    await api("POST", `/api/bots/${chat.bot.id}/messages`, { threadId: chat.threadId, text: "FULL_OFF_TO_CODEX" });
    await expect.poll(async () => lastReply(await chat.messages())?.text, { timeout: 20_000, interval: 250 }).toBe("Finished on Codex");
    const starts = fixture.codexCalls().filter((call) => call.method === "thread/start" || call.method === "thread/resume");
    expect(starts.length).toBeGreaterThan(0);
    expect(starts.map((call) => call.params?.approvalPolicy)).toEqual(starts.map(() => "never"));
    expect(starts.map((call) => call.params?.sandbox)).toEqual(starts.map(() => "danger-full-access"));
  });
}, 90_000);

it("runs on another account of the same engine when the chosen one is switched off, and says where", async () => {
  await withBatteryFixture({}, async (fixture) => {
    const { api } = fixture;
    const chat = await batteryBot(fixture, "Off with cover");
    await switchOff(fixture, ["claude"]);
    await chat.send("OFF_WITH_COVER");
    await chat.settled((rows) => lastReply(rows)?.text === "hello from account 2");
    expect(fixture.firstPrompts()).toHaveLength(0);
    expect(fixture.secondPrompts()).toHaveLength(1);
    expect(promptText(fixture.secondPrompts()[0])).toContain("OFF_WITH_COVER");
    expect((await api("GET", "/api/config")).accountBattery.routed?.[chat.threadId]).toEqual({ from: "claude", on: "claude-two", model: MODEL });
    await expect.poll(() => fixture.bookedTo(chat.threadId), { timeout: 10_000 }).toEqual(["claude-two"]);
  });
}, 90_000);

it("changes nothing while the battery is off, beyond reporting the limit as a failed turn", async () => {
  await withBatteryFixture({ enabled: false }, async (fixture) => {
    const { firstPrompts, secondPrompts, gate, api, evidence } = fixture;
    const chat = await batteryBot(fixture, "Battery off");
    writeFileSync(gate, "out of usage");
    await chat.send("BATTERY_OFF_1A");
    await chat.settled((rows) => limitRows(rows).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(firstPrompts()).toHaveLength(1);
    expect(secondPrompts()).toHaveLength(0);
    const rows = await chat.messages();
    evidence.push({ rows });
    expect(switches(rows)).toHaveLength(0);
    expect(repliesAfter(rows, "BATTERY_OFF_1A")).toEqual([]);
    expect(restingSignedIn((await api("GET", "/api/config")).accountBattery)).toEqual(["claude"]);
    const refused = await api("PUT", "/api/config", { accountBattery: { enabled: true, order: { claudeAgent: ["claude", "nobody"] } } }, 400);
    expect(refused.error).toMatch(/nobody/);
    const saved = await api("PUT", "/api/config", { accountBattery: { enabled: true, order: { claudeAgent: ["claude-two", "claude"] } } });
    expect(saved.accountBattery).toMatchObject({ enabled: true, order: { claudeAgent: ["claude-two", "claude"] } });
  });
}, 120_000);

it("continues on the account the person picks with the battery off, and stays there after the first one's reset", async () => {
  await withBatteryFixture({ enabled: false, resetsIn: 25 }, async (fixture) => {
    const { api, firstPrompts, secondPrompts, gate, bookedTo, evidence } = fixture;
    const chat = await batteryBot(fixture, "Continue on");
    writeFileSync(gate, "out of usage");
    const text = "CONTINUE_ON_PICK_4P";
    await chat.send(text);
    await chat.settled((rows) => limitRows(rows).length === 1);
    expect(limitRows(await chat.messages())[0].tool.quota).toMatchObject({ kind: "session", instanceId: "claude", resetsAt: expect.any(String) });
    const continueOn = (instanceId: string, status?: number) =>
      api("POST", `/api/bots/${chat.bot.id}/continue-on`, { threadId: chat.threadId, instanceId }, status);
    expect((await continueOn("claude", 409)).error).toBe("That's the account that ran out.");
    expect(await continueOn("claude-two")).toEqual({ continued: true });
    await chat.settled((rows) => lastReply(rows)?.text === "hello from account 2");
    expect(firstPrompts()).toHaveLength(1);
    expect(secondPrompts()).toHaveLength(1);
    expect(promptText(secondPrompts()[0]).split(text)).toHaveLength(2);
    const rows = await chat.messages();
    evidence.push({ afterContinue: rows });
    expect(limitRows(rows)).toHaveLength(0);
    expect(rows.filter((row) => row.role === "user" && row.text === text)).toHaveLength(1);
    expect(switches(rows).map((row) => row.tool.name)).toEqual([
      expect.stringMatching(/^recovery: Switched to Claude account 2 — Claude account 1 hit its 5-hour limit, resets (?:[A-Z][a-z]{2} \d{1,2} )?at \d{1,2}:\d\d [AP]M\.$/),
    ]);
    expect((await api("GET", "/api/config")).accountBattery.enabled).toBe(false);

    await chat.send("STAYS_ON_PICK_5Q");
    await chat.settled((rows) => rows.at(-1)?.role === "bot" && secondPrompts().length === 2);
    expect(firstPrompts()).toHaveLength(1);

    rmSync(gate);
    await expect.poll(async () => restingSignedIn((await api("GET", "/api/config")).accountBattery), { timeout: 40_000, interval: 500 }).toEqual([]);
    await chat.send("STILL_ON_PICK_6R");
    await chat.settled((rows) => rows.at(-1)?.role === "bot" && secondPrompts().length === 3);
    const final = await chat.messages();
    evidence.push({ final });
    expect(firstPrompts()).toHaveLength(1);
    expect(final.some((row) => /^notice: (?:Back on|Running on) Claude account 1/.test(row.tool?.name ?? ""))).toBe(false);
    await expect.poll(() => bookedTo(chat.threadId), { timeout: 10_000 }).toEqual(["claude", "claude-two", "claude-two", "claude-two"]);
  });
}, 150_000);


it("carries on after a mid-turn message, keeping both the original request and new words", async () => {
  await withBatteryFixture({ gated: true, afterTool: true, defaultEnabled: true }, async (fixture) => {
    const chat = await batteryBot(fixture, "Midturn battery");
    writeFileSync(fixture.gate, "limited");
    await chat.send("ORIGINAL_CARRY_REQUEST");
    await expect.poll(fixture.firstPrompts, { timeout: 20_000 }).toHaveLength(1);
    const steered = await fixture.api("POST", `/api/bots/${chat.bot.id}/messages`, { threadId: chat.threadId, text: "MIDTURN_CARRY_WORDS", deliver: "steer" });
    expect(steered.steered).toBe(true);
    writeFileSync(fixture.release, "finish");
    await chat.settled((rows) => lastReply(rows)?.text === "hello from account 2");
    expect(fixture.secondPrompts()).toHaveLength(1);
    const prompt = promptText(fixture.secondPrompts()[0]);
    expect(prompt).toContain("ORIGINAL_CARRY_REQUEST");
    expect(prompt).toContain("MIDTURN_CARRY_WORDS");
    expect(prompt).toContain("without redoing finished work");
    expect(switches(await chat.messages())[0].tool.carry).toEqual({ from: "claude", to: "claude-two" });
    expect((await chat.messages()).find((row) => row.text === "ORIGINAL_CARRY_REQUEST").requestPending).toBe(false);
  });
}, 90_000);

it("waits for usage instead of moving to Codex when every Claude account runs out", async () => {
  await withBatteryFixture({ crossProvider: true, secondOutOfUsage: true, afterTool: true }, async (fixture) => {
    const chat = await batteryBot(fixture, "Stays on Claude");
    writeFileSync(fixture.gate, "limited");
    await chat.send("NEVER_ON_CODEX_BY_ITSELF");
    await expect.poll(async () => Boolean((await fixture.api("GET", "/api/config")).accountBattery.waiting?.[chat.threadId]), { timeout: 30_000 }).toBe(true);
    await expect.poll(async () => (await chat.task()).busy, { timeout: 10_000 }).toBe(false);
    const rows = await chat.messages();
    fixture.evidence.push({ waitingOnClaude: rows, config: (await fixture.api("GET", "/api/config")).accountBattery });
    expect(fixture.firstPrompts()).toHaveLength(1);
    expect(fixture.secondPrompts()).toHaveLength(1);
    expect(fixture.thirdPrompts()).toHaveLength(0);
    expect(fixture.codexCalls().filter((call) => call.method === "thread/start")).toHaveLength(0);
    expect(carried(rows).map((row) => row.tool.carry)).toEqual([{ from: "claude", to: "claude-two" }]);
    expect(rows.some((row) => /Codex/.test(row.tool?.name ?? ""))).toBe(false);
    expect((await chat.task()).modelSelection).toMatchObject(FIRST);
    expect(fixture.bookedTo(chat.threadId).every((instanceId) => instanceId !== "codex-last")).toBe(true);
  });
}, 90_000);

it("applies a pick made while the dog works from the next message, and the picker says so at once", async () => {
  await withBatteryFixture({ slowFirst: true }, async (fixture) => {
    const { api } = fixture;
    const chat = await batteryBot(fixture, "Pick mid turn");
    await chat.send("SLOW_ON_ACCOUNT_ONE");
    await expect.poll(async () => (await chat.task()).busy && fixture.firstPrompts().length === 1, { timeout: 20_000 }).toBe(true);
    const second = { instanceId: "claude-two", model: MODEL };
    await api("PATCH", `/api/bots/${chat.bot.id}/tasks/${chat.threadId}`, { modelSelection: second, updateBotDefault: true });
    const shown = async () => {
      const battery = (await api("GET", "/api/config")).accountBattery;
      return { routed: battery.routed?.[chat.threadId], fromNextMessage: battery.fromNextMessage?.[chat.threadId] };
    };
    expect(await shown()).toEqual({ routed: undefined, fromNextMessage: { from: "claude-two", on: "claude", model: MODEL } });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect((await chat.task()).busy).toBe(true);
    expect(fixture.secondPrompts()).toHaveLength(0);
    writeFileSync(fixture.slowGate, "finish");
    await chat.settled((rows) => lastReply(rows)?.text === "reply to: SLOW_ON_ACCOUNT_ONE");
    const afterFirst = await chat.messages();
    expect(afterFirst.some((row) => row.tool?.carry || /Moved to/.test(row.tool?.name ?? ""))).toBe(false);
    expect(await shown()).toEqual({ routed: undefined, fromNextMessage: { from: "claude-two", on: "claude", model: MODEL } });
    await chat.send("NEXT_ON_ACCOUNT_TWO");
    await chat.settled((rows) => repliesAfter(rows, "NEXT_ON_ACCOUNT_TWO").some((row) => row.text === "hello from account 2"));
    expect(fixture.firstPrompts()).toHaveLength(1);
    expect(fixture.secondPrompts()).toHaveLength(1);
    expect(await shown()).toEqual({ routed: undefined, fromNextMessage: undefined });
    await expect.poll(() => fixture.bookedTo(chat.threadId), { timeout: 10_000 }).toEqual(["claude", "claude-two"]);
    fixture.evidence.push({ pickMidTurn: await chat.messages() });
  });
}, 90_000);

it("shows the account a covered turn really ran on, and starts a helper on its dog's chosen account", async () => {
  await withBatteryFixture({ scripted: true }, async (fixture) => {
    const { api, dataDir } = fixture;
    const chat = await batteryBot(fixture, "Helper parent");
    writeFileSync(join(dataDir, "room-plan.json"), JSON.stringify({
      [chat.bot.id]: {
        steps: [{ tool: "start_tasks", arguments: { tasks: [{ title: "Helper", instruction: "HELPER_WORK_7K do the side job." }] } }],
        reply: "Started a helper.",
        when: [{ includes: "HELPER_WORK_7K", reply: "Helper done." }],
      },
    }));
    writeFileSync(fixture.gate, "limited");
    await chat.send("START_A_HELPER");
    await chat.settled((rows) => lastReply(rows)?.text === "Started a helper.");
    const battery = (await api("GET", "/api/config")).accountBattery;
    expect(battery.routed?.[chat.threadId]).toEqual({ from: "claude", on: "claude-two", model: MODEL });
    expect(battery.fromNextMessage?.[chat.threadId]).toBeUndefined();
    const helpers = async () => (await api("GET", "/api/bots")).bots.find((entry: any) => entry.id === chat.bot.id).tasks.filter((task: any) => task.openedBy);
    await expect.poll(async () => (await helpers()).filter((task: any) => !task.busy && task.title === "Helper").length, { timeout: 30_000 }).toBe(1);
    const [helper] = await helpers();
    expect(helper.modelSelection ?? FIRST).toMatchObject({ instanceId: "claude" });
    const helperRows = (await api("GET", `/api/threads/${helper.threadId}/messages?limit=50`)).messages;
    expect(lastReply(helperRows)?.text).toBe("Helper done.");
    await expect.poll(() => fixture.bookedTo(helper.threadId), { timeout: 10_000 }).toEqual(["claude-two"]);
    fixture.evidence.push({ helperParent: await chat.messages(), helper: helperRows, helperTask: helper });
  });
}, 90_000);

it("does not leave Claude for Codex while the keep-going switch is off, and says the account is out", async () => {
  await withBatteryFixture({ crossProvider: true, secondOutOfUsage: true, enabled: false }, async (fixture) => {
    const chat = await batteryBot(fixture, "Switch off battery");
    writeFileSync(fixture.gate, "limited");
    await chat.send("STAY_ON_CLAUDE");
    await chat.settled((rows) => limitRows(rows).length === 1);
    const rows = await chat.messages();
    expect(carried(rows)).toHaveLength(0);
    expect(fixture.secondPrompts()).toHaveLength(0);
    expect(fixture.thirdPrompts()).toHaveLength(0);
    expect(fixture.codexCalls().filter((call) => call.method === "thread/start")).toHaveLength(0);
  });
}, 90_000);

it("finishes the same routine run once after automatically changing accounts", async () => {
  await withBatteryFixture({}, async (fixture) => {
    const chat = await batteryBot(fixture, "Routine battery");
    writeFileSync(fixture.gate, "limited");
    const { routine } = await fixture.api("POST", "/api/routines", { name: "Carry routine", prompt: "ROUTINE_CARRY_REQUEST", botId: chat.bot.id,
      enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } });
    const { run } = await fixture.api("POST", `/api/routines/${routine.id}/run`);
    const runs = async () => (await fixture.api("GET", "/api/routines")).runs.filter((entry: any) => entry.routineId === routine.id);
    await expect.poll(async () => (await runs()).find((entry: any) => entry.id === run.id)?.status, { timeout: 30_000 }).toBe("completed");
    expect(await runs()).toHaveLength(1);
    expect(fixture.secondPrompts()).toHaveLength(1);
    expect(promptText(fixture.secondPrompts()[0])).toContain("ROUTINE_CARRY_REQUEST");
  });
}, 90_000);

it("returns a coordinated result exactly once after the specialist changes accounts", async () => {
  await withBatteryFixture({ scripted: true }, async (fixture) => {
    const { api, control, dataDir } = fixture;
    const { bot: chief } = await control("new-bot", "--name", "Carry Chief", "--section", "Leadership");
    const { bot: specialist } = await control("new-bot", "--name", "Carry specialist", "--section", "Engineering");
    await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true, managedSections: ["Engineering"], acknowledgePeerScope: true });
    await api("PATCH", `/api/bots/${chief.id}/tasks/${chief.activeTaskId}`, { modelSelection: { ...FIRST, instanceId: "chief-account" }, updateBotDefault: true });
    await api("PATCH", `/api/bots/${specialist.id}/tasks/${specialist.activeTaskId}`, { modelSelection: FIRST, updateBotDefault: true });
    writeFileSync(join(dataDir, "room-plan.json"), JSON.stringify({
      [chief.id]: { turns: [
        { steps: [{ arguments: { bot_ids: [specialist.id], request_key: "carry-check", message: "CARRY_SPECIALIST_REQUEST" } }], reply: "Assigned" },
        { expectContextIncludes: ["SPECIALIST_CARRIED"], reply: "CHIEF_CARRY_DONE" },
      ] },
      [specialist.id]: { turns: [{ expectContextIncludes: ["CARRY_SPECIALIST_REQUEST"], reply: "SPECIALIST_CARRIED" }] },
    }));
    writeFileSync(fixture.gate, "limited");
    await control("send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", "Ask Engineering to check this and report back.");
    const rows = async () => (await api("GET", `/api/threads/${chief.activeTaskId}/messages?limit=100`)).messages;
    await expect.poll(async () => (await rows()).filter((row: any) => row.text === "CHIEF_CARRY_DONE").length, { timeout: 30_000 }).toBe(1);
    const nodes = JSON.parse(readFileSync(join(dataDir, "room-handoffs.json"), "utf8")) as any[];
    const child = nodes.find((node) => node.botId === specialist.id);
    expect(child).toMatchObject({ status: "completed", reported: true, result: "SPECIALIST_CARRIED" });
    expect((await rows()).filter((row: any) => row.roomRequest?.id === child.id && row.roomRequest.phase === "result")).toHaveLength(1);
    expect(jsonLines(join(dataDir, "room-plan.json.evidence.jsonl")).filter((turn) => turn.botId === specialist.id)).toHaveLength(1);
  });
}, 90_000);


it("finishes every request to a dog whose first request waits for a usage limit, a second asker's joining that turn and then getting an answer of its own", async () => {
  await withBatteryFixture({ scripted: true, secondOutOfUsage: true, secondGated: true, resetsIn: 20, chiefHappy: true }, async (fixture) => {
    const { api, control, dataDir } = fixture;
    const { bot: chief } = await control("new-bot", "--name", "Waiting chief", "--section", "Leadership");
    const { bot: specialist } = await control("new-bot", "--name", "Resting specialist", "--section", "Engineering");
    await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true, managedSections: ["Engineering"], acknowledgePeerScope: true });
    await api("PATCH", `/api/bots/${chief.id}/tasks/${chief.activeTaskId}`, { modelSelection: { ...FIRST, instanceId: "chief-account" }, updateBotDefault: true });
    await api("PATCH", `/api/bots/${specialist.id}/tasks/${specialist.activeTaskId}`, { modelSelection: FIRST, updateBotDefault: true });
    const { bot: helper } = await control("new-bot", "--name", "Waiting helper", "--section", "Engineering");
    await api("PATCH", `/api/bots/${helper.id}/tasks/${helper.activeTaskId}`, { modelSelection: { ...FIRST, instanceId: "chief-account" }, updateBotDefault: true });
    const ask = (key: string, message: string) => ({ arguments: { bot_ids: [specialist.id], request_key: key, message } });
    writeFileSync(join(dataDir, "room-plan.json"), JSON.stringify({
      [chief.id]: { when: [
        { includes: "Your downstream room requests have settled", reply: "CHIEF_DONE" },
        { includes: "Ask Engineering once", steps: [ask("first", "REST_FIRST_REQUEST")], reply: "Assigned" },
      ] },
      [helper.id]: { when: [
        { includes: "Your downstream room requests have settled", reply: "HELPER_DONE" },
        { includes: "Ask the specialist too", steps: [ask("second", "REST_SECOND_REQUEST")], reply: "Asked" },
      ] },
      [specialist.id]: { when: [
        { includes: "has had no answer yet", reply: "SECOND_DONE" },
        { includes: "REST_FIRST_REQUEST", reply: "FIRST_DONE" },
      ] },
    }));
    writeFileSync(fixture.gate, "limited");
    await control("send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", "Ask Engineering once and report back.");
    const nodes = () => JSON.parse(readFileSync(join(dataDir, "room-handoffs.json"), "utf8")) as any[];
    const asked = () => nodes().filter((node) => node.botId === specialist.id);
    await expect.poll(() => existsSync(join(dataDir, "room-handoffs.json")) && asked()[0]?.status,
      { timeout: 30_000, interval: 250 }).toBe("running");
    await control("send", "--bot", helper.id, "--task", helper.activeTaskId, "--text", "Ask the specialist too.");
    await expect.poll(() => existsSync(join(dataDir, "room-handoffs.json")) && asked().find((node) => node.text === "REST_SECOND_REQUEST")?.joined === true,
      { timeout: 30_000, interval: 250 }).toBe(true);
    writeFileSync(fixture.release, "finish");
    await expect.poll(async () => Boolean((await api("GET", "/api/config")).accountBattery.waiting[specialist.activeTaskId]), { timeout: 30_000 }).toBe(true);
    rmSync(fixture.gate);
    await expect.poll(() => asked().map((node) => [node.text, node.status, node.result, node.joined === true]), { timeout: 60_000, interval: 500 })
      .toEqual([["REST_FIRST_REQUEST", "completed", "FIRST_DONE", false], ["REST_SECOND_REQUEST", "completed", "SECOND_DONE", false]]);
    const rows = async () => (await api("GET", `/api/threads/${chief.activeTaskId}/messages?limit=200`)).messages;
    await expect.poll(async () => (await rows()).filter((row: any) => row.text === "CHIEF_DONE").length, { timeout: 30_000 }).toBe(1);
    await expect.poll(() => nodes().every((node) => ["completed", "failed", "cancelled"].includes(node.status)), { timeout: 30_000 }).toBe(true);
  });
}, 150_000);

it.each([false, true])("continues a room member automatically, including an all-resting wait: %s", async (resting) => {
  await withBatteryFixture({ secondOutOfUsage: resting, resetsIn: resting ? 5 : 3_600 }, async (fixture) => {
    const chat = await batteryBot(fixture, "Room battery member");
    const { group } = await fixture.api("POST", "/api/groups", {
      name: "Battery room", memberIds: [chat.bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: chat.bot.id } },
    });
    writeFileSync(fixture.gate, "limited");
    await fixture.api("POST", `/api/groups/${group.id}/messages`, { text: "ROOM_CARRY_REQUEST" });
    const rows = async () => (await fixture.api("GET", `/api/threads/${group.threadId}/messages?limit=100`)).messages;
    if (resting) {
      await expect.poll(async () => Boolean((await fixture.api("GET", "/api/config")).accountBattery.waiting[group.threadId]), { timeout: 20_000 }).toBe(true);
      rmSync(fixture.gate);
    }
    await expect.poll(async () => lastReply(await rows())?.text, { timeout: 30_000 }).toBe(resting ? "hello from fake claude" : "hello from account 2");
    expect((await rows()).filter((row: any) => row.tool?.carry)).toHaveLength(resting ? 2 : 1);
    expect(fixture.secondPrompts()).toHaveLength(1);
    expect(promptText(fixture.secondPrompts()[0])).toContain("ROOM_CARRY_REQUEST");
    await expect.poll(() => readUsage(fixture.dataDir, { from: new Date(Date.now() - 86_400_000), to: new Date() })
      .findLast((row) => row.threadId === group.threadId && row.instanceId === "claude-two")?.execution, { timeout: 10_000 })
      .toMatchObject({ selected: FIRST, dispatched: { instanceId: "claude-two", model: FIRST.model }, verification: "unverified" });
    expect(promptText(fixture.secondPrompts()[0])).toContain("without redoing finished work");
  });
}, 90_000);

it("carries a room member to its Backup model on another engine when its own accounts are switched off, without skipping its turn", async () => {
  await withBatteryFixture({ crossProvider: true }, async (fixture) => {
    const { api } = fixture;
    const chat = await batteryBot(fixture, "Room off member");
    await api("PATCH", `/api/bots/${chat.bot.id}`, { fallback: [{ instanceId: "codex-last", model: "gpt-page-two" }] });
    const { group } = await api("POST", "/api/groups", {
      name: "Off room", memberIds: [chat.bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: chat.bot.id } },
    });
    await switchOff(fixture, ["claude", "claude-two"]);
    await api("POST", `/api/groups/${group.id}/messages`, { text: "ROOM_OFF_TO_CODEX" });
    const rows = async () => (await api("GET", `/api/threads/${group.threadId}/messages?limit=100`)).messages;
    await expect.poll(async () => lastReply(await rows())?.text, { timeout: 30_000, interval: 250 }).toBe("Finished on Codex");
    expect(JSON.stringify(await rows())).not.toContain("settings changed while starting");
    expect(JSON.stringify(fixture.thirdPrompts())).toContain("ROOM_OFF_TO_CODEX");
    await expect.poll(() => readUsage(fixture.dataDir, { from: new Date(Date.now() - 86_400_000), to: new Date() })
      .findLast((row) => row.threadId === group.threadId)?.execution, { timeout: 10_000 })
      .toMatchObject({ selected: FIRST, dispatched: { instanceId: "codex-last", model: "gpt-page-two" } });
  });
}, 90_000);

it("keeps queued words until the carried-on request finishes", async () => {
  await withBatteryFixture({ gated: true }, async (fixture) => {
    const chat = await batteryBot(fixture, "Queued battery");
    writeFileSync(fixture.gate, "limited");
    await chat.send("ORIGINAL_QUEUED_CARRY");
    await expect.poll(fixture.firstPrompts, { timeout: 20_000 }).toHaveLength(1);
    const queued = await fixture.api("POST", `/api/bots/${chat.bot.id}/messages`, { threadId: chat.threadId, text: "QUEUED_CARRY_WORDS", deliver: "queue" });
    expect(queued.queued).toBe(true);
    writeFileSync(fixture.release, "finish");
    await chat.settled(() => fixture.secondPrompts().length === 2);
    expect(promptText(fixture.secondPrompts()[0])).toContain("ORIGINAL_QUEUED_CARRY");
    expect(promptText(fixture.secondPrompts()[1])).toContain("QUEUED_CARRY_WORDS");
    expect((await chat.messages()).filter((row) => row.role === "user" && row.text === "QUEUED_CARRY_WORDS")).toHaveLength(1);
  });
}, 90_000);


it("resumes the original coordination source after its account switches while a teammate works", async () => {
  await withBatteryFixture({ scripted: true, delegateBeforeLimit: true }, async (fixture) => {
    const { api, control, dataDir } = fixture;
    const { bot: chief } = await control("new-bot", "--name", "Switching chief", "--section", "Leadership");
    const { bot: specialist } = await control("new-bot", "--name", "Source specialist", "--section", "Engineering");
    await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true, managedSections: ["Engineering"], acknowledgePeerScope: true, parkDirectMessages: true });
    await api("PATCH", `/api/bots/${chief.id}/tasks/${chief.activeTaskId}`, { modelSelection: FIRST, updateBotDefault: true });
    await api("PATCH", `/api/bots/${specialist.id}/tasks/${specialist.activeTaskId}`, { modelSelection: { ...FIRST, instanceId: "chief-account" }, updateBotDefault: true });
    const carriedReady = join(dataDir, "source-carried-ready");
    const carriedRelease = join(dataDir, "source-carried-release");
    const workerReady = join(dataDir, "source-worker-ready");
    const workerRelease = join(dataDir, "source-worker-release");
    const planPath = join(dataDir, "room-plan.json");
    writeFileSync(planPath, JSON.stringify({
      [chief.id]: { turns: [
        { steps: [{ arguments: { bot_ids: [specialist.id], request_key: "source-carry", message: "SOURCE_SPECIALIST_REQUEST" } }], reply: "Assigned before quota" },
        { readyFile: carriedReady, gateFile: carriedRelease, reply: "Still assigned after switching" },
        { expectContextIncludes: ["SOURCE_SPECIALIST_DONE"], reply: "SOURCE_SYNTHESIS_DONE" },
        { expectContextIncludes: ["QUEUED_AFTER_SOURCE_SWITCH"], reply: "SOURCE_QUEUE_DRAINED" },
      ] },
      [specialist.id]: { turns: [{ readyFile: workerReady, gateFile: workerRelease, expectContextIncludes: ["SOURCE_SPECIALIST_REQUEST"], reply: "SOURCE_SPECIALIST_DONE" }] },
    }));
    writeFileSync(fixture.gate, "limited");
    await control("send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", "Delegate this review and summarize the result.");
    await expect.poll(() => existsSync(carriedReady) && existsSync(workerReady), { timeout: 30_000 }).toBe(true);
    const rows = async () => (await api("GET", `/api/threads/${chief.activeTaskId}/messages?limit=200`)).messages;
    const nodes = () => JSON.parse(readFileSync(join(dataDir, "room-handoffs.json"), "utf8")) as any[];
    const rootId = nodes().find((node) => !node.parentId && node.botId === chief.id)!.id;
    const childId = nodes().find((node) => node.parentId === rootId)!.id;
    writeFileSync(workerRelease, "finish");
    await expect.poll(() => nodes().find((node) => node.id === childId)?.status, { timeout: 20_000 }).toBe("completed");
    expect(nodes().find((node) => node.id === rootId)?.status).toBe("source");
    expect(jsonLines(`${planPath}.evidence.jsonl`).filter((turn) => turn.botId === chief.id)).toHaveLength(1);
    const queued = await api("POST", `/api/bots/${chief.id}/messages`, { threadId: chief.activeTaskId, text: "QUEUED_AFTER_SOURCE_SWITCH", deliver: "queue" });
    expect(queued.queued).toBe(true);
    writeFileSync(carriedRelease, "finish");
    await expect.poll(async () => (await rows()).filter((row: any) => row.text === "SOURCE_SYNTHESIS_DONE").length, { timeout: 20_000 }).toBe(1);
    await expect.poll(async () => (await rows()).filter((row: any) => row.text === "SOURCE_QUEUE_DRAINED").length, { timeout: 20_000 }).toBe(1);
    expect(nodes().find((node) => node.id === rootId)?.status).toBe("completed");
    expect(nodes().filter((node) => node.parentId === rootId)).toHaveLength(1);
    expect((await rows()).filter((row: any) => row.roomRequest?.id === childId && row.roomRequest.phase === "result")).toHaveLength(1);
    expect((await rows()).find((row: any) => row.role === "user" && row.text === "Delegate this review and summarize the result.").requestPending).toBe(false);
  });
}, 90_000);

it("continues on the next account without opening or polling the chat", async () => {
  await withBatteryFixture({}, async fixture => {
    const chat = await batteryBot(fixture, "Unopened handoff");
    writeFileSync(fixture.gate, "out of usage");
    await chat.send("FINISH_WITHOUT_OPENING_CHAT");
    await expect.poll(() => fixture.secondPrompts().length, { timeout: 30_000, interval: 250 }).toBe(1);
    expect(promptText(fixture.secondPrompts()[0])).toContain("FINISH_WITHOUT_OPENING_CHAT");
    await chat.settled(rows => lastReply(rows)?.text === "hello from account 2");
    fixture.evidence.push({ unopenedHandoff: await chat.messages() });
  });
}, 60_000);

it("resumes an all-account wait after a home restart without a client", async () => {
  await withBatteryFixture({ secondOutOfUsage: true, resetsIn: 15 }, async fixture => {
    const chat = await batteryBot(fixture, "Unopened restart");
    writeFileSync(fixture.gate, "out of usage");
    await chat.send("CONTINUE_AFTER_SLEEP_WITHOUT_A_CLIENT");
    await expect.poll(() => {
      try { return Boolean(JSON.parse(readFileSync(join(fixture.dataDir, "limit-hold.json"), "utf8")).waiting[chat.threadId]); }
      catch { return false; }
    }, { timeout: 20_000 }).toBe(true);
    rmSync(fixture.gate);
    await fixture.restart();
    await expect.poll(() => fixture.firstPrompts().length, { timeout: 30_000 }).toBe(2);
    await chat.settled(rows => Boolean(lastReply(rows)?.text));
    expect(fixture.firstPrompts()).toHaveLength(2);
    fixture.evidence.push({ restartedWithoutClient: true, messages: await chat.messages() });
  });
}, 90_000);

it.each([false, true])("drains a synthetic Grok capacity queue without a client, restoring a legacy Kimi selection: %s", async legacyKimi => {
  await withBatteryFixture({ synthetic: "grokAgent" }, async fixture => {
    await fixture.api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 1 } });
    const instances = (await fixture.api("GET", "/api/instances")).instances;
    const model = instances.find((instance: any) => instance.instanceId === "synthetic").models.default;
    const { bot } = await fixture.api("POST", "/api/bots", { name: "Synthetic queue", computer: "off", modelSelection: { instanceId: "synthetic", model } });
    const threadId = bot.threadId;
    const { task } = await fixture.api("POST", `/api/bots/${bot.id}/tasks`, { title: "Queued capacity" });
    const log = join(fixture.dataDir, "synthetic.prompts.jsonl");
    await fixture.api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "FIRST_SYNTHETIC_TURN" });
    await expect.poll(() => jsonLines(log).length, { timeout: 20_000 }).toBe(1);
    const queued = await fixture.api("POST", `/api/bots/${bot.id}/messages`, { threadId: task.threadId, text: "SECOND_SYNTHETIC_TURN", sendId: "synthetic_queue_12345" });
    expect(queued).toMatchObject({ queued: true, reason: "capacity" });
    if (legacyKimi) {
      await fixture.restart(() => {
        const file = join(fixture.dataDir, "bots.json");
        const bots = JSON.parse(readFileSync(file, "utf8"));
        const saved = bots.find((candidate: any) => candidate.id === bot.id);
        saved.modelSelection = { instanceId: "kimi", model: "kimi-code/k3" };
        for (const task of saved.tasks ?? []) task.modelSelection = saved.modelSelection;
        writeFileSync(file, JSON.stringify(bots));
      });
      await expect.poll(() => fixture.firstPrompts().some(prompt => promptText(prompt).includes("SECOND_SYNTHETIC_TURN")), { timeout: 30_000 }).toBe(true);
    } else {
      writeFileSync(fixture.release, "release synthetic turn");
      await expect.poll(() => jsonLines(log).length, { timeout: 30_000 }).toBe(2);
    }
    const messages = (await fixture.api("GET", `/api/threads/${task.threadId}/messages?limit=200`)).messages;
    expect(messages.filter((row: any) => row.role === "user" && row.text === "SECOND_SYNTHETIC_TURN")).toHaveLength(1);
    fixture.evidence.push({ legacyKimi, queued, dispatched: jsonLines(log), migrated: fixture.firstPrompts() });
  });
}, 90_000);
