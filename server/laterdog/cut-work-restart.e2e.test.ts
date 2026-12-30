import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlLaterDog, verificationServerEnvironment } from "../../scripts/control-laterdog.ts";
import { waitForExit } from "../testing/cleanup.ts";
import { readJsonLines } from "../testing/json-lines.ts";
import { pickingUpNotice } from "./restart-pickup.ts";

async function restartable(before: Record<string, string>, scripted = false) {
  const fixture = await launchVerificationServer({ ...process.env, ...before }, undefined, undefined, undefined, undefined, scripted ? { scripted } : undefined);
  const { url, dataDir, logPath } = fixture.info;
  let server: ChildProcess | undefined;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000),
    });
    const result = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result;
  };
  const messages = async (thread: string): Promise<any[]> => (await api("GET", `/api/threads/${thread}/messages?limit=100`)).messages;
  const running = (): Array<{ threadId: string }> => {
    const file = join(dataDir, "turns-running.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  };
  const restart = async (after: Record<string, string>, signal: "SIGTERM" | "SIGKILL" = "SIGTERM") => {
    await waitForExit(server ?? fixture.child, { signal });
    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      env: verificationServerEnvironment(after, dataDir, Number(new URL(url).port)),
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 30_000 }).toBe(true);
  };
  const close = async () => {
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
    console.info(JSON.stringify({ logPath }));
  };
  return { url, api, messages, running, restart, close, dataDir };
}

const lines = (path: string): string[] => {
  try { return readJsonLines(path).map((line) => JSON.stringify(line)); }
  catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
};

it.skipIf(process.platform === "win32")("does not run an answered job again when a restart cuts the summary of its chat", async () => {
  const idle = { FAKE_CLAUDE_VERSION: "2.1.316", FAKE_CLAUDE_TURN_CONTEXT_TOKENS: "247839", FAKE_CLAUDE_IDLE_COMPACT_MS: "120000",
    LATERDOG_IDLE_COMPACT_AFTER_MS: "1000", LATERDOG_IDLE_COMPACT_TICK_MS: "1000" };
  const seen = join(process.env.TMPDIR ?? "/tmp", `cut-summary-${process.pid}-${Date.now()}.log`);
  const fixture = await restartable({ ...idle, FAKE_CLAUDE_IDLE_COMPACT_SEEN: seen });
  try {
    const prompts = join(fixture.dataDir, "prompts");
    const dog = (await fixture.api("POST", "/api/bots", { name: "Scout" })).bot;
    await fixture.api("PATCH", `/api/bots/${dog.id}/tasks/${dog.threadId}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-4-6" } });
    await fixture.api("POST", `/api/bots/${dog.id}/messages`, { threadId: dog.threadId, text: "Read the build log." });
    await expect.poll(() => existsSync(seen) && readFileSync(seen, "utf8").includes("compact "), { timeout: 40_000, interval: 250 }).toBe(true);
    expect(fixture.running().map((turn) => turn.threadId)).not.toContain(dog.threadId);

    await fixture.restart({ LATERDOG_IDLE_COMPACTION: "off", FAKE_CLAUDE_PROMPTS: prompts });
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(lines(prompts)).toEqual([]);
    const rows = await fixture.messages(dog.threadId);
    expect(rows.filter((row) => row.tool?.pickup === "restart")).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 150_000);

it.skipIf(process.platform === "win32")("answers a channel message a restart cut, for the dog replying, the dog next in line and a dog still busy elsewhere", async () => {
  const fixture = await restartable({});
  try {
    const home = fixture.dataDir;
    const prompts = join(home, "all.prompts");
    const wrapper = join(home, "held-claude.mjs");
    writeFileSync(wrapper, [
      "#!/usr/bin/env node",
      'import { existsSync } from "node:fs";',
      `const home = ${JSON.stringify(home)};`,
      `process.env.FAKE_CLAUDE_MODE = existsSync(${JSON.stringify(join(home, "restarted"))}) ? "happy" : "slow";`,
      `process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = ${JSON.stringify(join(home, "never.gate"))};`,
      `process.env.FAKE_CLAUDE_PROMPTS = ${JSON.stringify(prompts)};`,
      'process.stdin.on("end", () => process.exit(0));',
      `await import(${JSON.stringify(pathToFileURL(fileURLToPath(new URL("../testing/fake-claude-cli.ts", import.meta.url))).href)});`,
    ].join("\n"), { mode: 0o700 });
    await fixture.api("PATCH", "/api/instances/claude", { cli: wrapper });
    const scout = (await fixture.api("POST", "/api/bots", { name: "Scout" })).bot;
    const rex = (await fixture.api("POST", "/api/bots", { name: "Rex" })).bot;
    const pip = (await fixture.api("POST", "/api/bots", { name: "Pip" })).bot;
    const standup = (await fixture.api("POST", "/api/groups", { name: "Standup", memberIds: [scout.id, rex.id] })).group;
    const review = (await fixture.api("POST", "/api/groups", { name: "Review", memberIds: [pip.id, rex.id] })).group;

    await fixture.api("POST", `/api/bots/${pip.id}/messages`, { threadId: pip.threadId, text: "Count the boxes." });
    await expect.poll(() => lines(prompts).length, { timeout: 30_000 }).toBe(1);
    await fixture.api("POST", `/api/groups/${standup.id}/messages`, { text: "@Scout @Rex Draft the plan." });
    await expect.poll(() => lines(prompts).length, { timeout: 30_000 }).toBe(2);
    await fixture.api("POST", `/api/groups/${review.id}/messages`, { text: "@Pip Check the numbers." });
    await expect.poll(async () => (await fixture.messages(review.threadId)).some((row) => row.tool?.name?.startsWith("Pip is finishing another conversation")), { timeout: 20_000 }).toBe(true);

    writeFileSync(join(home, "restarted"), "finish every turn from here on");
    await fixture.restart({});

    const speakers = async (thread: string) => (await fixture.messages(thread)).filter((row) => row.kind === "text" && row.role === "bot" && row.turnTerminal).map((row) => row.from?.name);
    await expect.poll(() => speakers(standup.threadId), { timeout: 60_000, interval: 500 }).toEqual(["Scout", "Rex"]);
    await expect.poll(() => speakers(review.threadId), { timeout: 60_000, interval: 500 }).toEqual(["Pip"]);
    const after = lines(prompts).slice(2);
    expect(after.filter((prompt) => prompt.includes("Reply to the conversation above as Scout") && prompt.includes("so your turn stopped partway") && prompt.includes("Draft the plan"))).toHaveLength(1);
    expect(after.filter((prompt) => prompt.includes("Reply to the conversation above as Rex") && !prompt.includes("so your turn stopped partway"))).toHaveLength(1);
    const standupRows = await fixture.messages(standup.threadId);
    expect(standupRows.filter((row) => row.tool?.pickup === "restart").map((row) => row.tool.name)).toEqual([`recovery: ${pickingUpNotice("Scout")}`]);
    expect(standupRows.filter((row) => row.role === "user")).toHaveLength(1);
    for (const row of [...standupRows, ...await fixture.messages(review.threadId)]) expect(row.tool?.name ?? "").not.toMatch(/Send (it|your message) again/);
    expect(existsSync(join(home, "channel-rounds.json")) ? JSON.parse(readFileSync(join(home, "channel-rounds.json"), "utf8")) : []).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 180_000);

const stops = [
  ["SIGTERM", "finishes a teammate's request a release cut, and the dog that asked hears back"],
  ["SIGKILL", "does not ask the person to send again a teammate's request that a crash ended"],
] as const;

for (const [signal, title] of stops) it.skipIf(process.platform === "win32")(title, async () => {
  const fixture = await restartable({}, true);
  try {
    const cli = (...args: string[]) => runControlLaterDog(args, { env: { LATERDOG_URL: fixture.url } }) as Promise<any>;
    const director = (await cli("new-bot", "--name", "Director", "--section", "A")).bot;
    const engineer = (await cli("new-bot", "--name", "Engineer", "--section", "A")).bot;
    const planning = (await fixture.api("POST", "/api/groups", { name: "Planning", memberIds: [director.id] })).group;
    const engineering = (await fixture.api("POST", "/api/groups", { name: "Engineering", memberIds: [engineer.id] })).group;
    const gateFile = join(fixture.dataDir, "engineer.gate");
    writeFileSync(join(fixture.dataDir, "room-plan.json"), JSON.stringify({
      [director.id]: { steps: [{ arguments: { group_id: engineering.id, bot_ids: [engineer.id], message: "Please build CSV" } }], reply: "Assigned", resumeReply: "Reviewed downstream outcome" },
      [engineer.id]: { reply: "Built CSV", gateFile },
    }));
    const nodes = (): any[] => {
      const file = join(fixture.dataDir, "room-handoffs.json");
      return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    };
    await fixture.api("POST", `/api/groups/${planning.id}/messages`, { text: "@Director Start the assignment" });
    await expect.poll(() => [nodes().find((node) => !node.parentId)?.status, nodes().find((node) => node.parentId)?.status], { timeout: 30_000 }).toEqual(["waiting", "running"]);

    await fixture.restart({}, signal);
    writeFileSync(gateFile, "release");

    const ended = signal === "SIGTERM" ? "completed" : "failed";
    await expect.poll(() => nodes().map((node) => node.status), { timeout: 60_000, interval: 500 }).toEqual([ended, ended]);
    if (signal === "SIGTERM") {
      await expect.poll(async () => (await fixture.messages(planning.threadId)).some((row) => row.text === "Reviewed downstream outcome"), { timeout: 30_000 }).toBe(true);
      expect((await fixture.messages(engineering.threadId)).some((row) => row.text === "Built CSV")).toBe(true);
    }
    expect((await fixture.messages(engineering.threadId)).filter((row) => /Send (it|your message) again/.test(row.tool?.name ?? ""))).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 180_000);

it.skipIf(process.platform === "win32")("does not bring back a channel message the person stopped just before a release", async () => {
  const fixture = await restartable({});
  try {
    const home = fixture.dataDir;
    const prompts = join(home, "all.prompts");
    const wrapper = join(home, "slow-to-stop-claude.mjs");
    writeFileSync(wrapper, [
      "#!/usr/bin/env node",
      'import { existsSync } from "node:fs";',
      `if (!existsSync(${JSON.stringify(join(home, "restarted"))})) Object.assign(process.env, { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_EXIT_DELAY_MS: "4000", FAKE_CLAUDE_STAYS_AFTER_INPUT: "1" });`,
      `process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = ${JSON.stringify(join(home, "never.gate"))};`,
      `process.env.FAKE_CLAUDE_PROMPTS = ${JSON.stringify(prompts)};`,
      'process.stdin.on("end", () => { if (process.env.FAKE_CLAUDE_STAYS_AFTER_INPUT !== "1") process.exit(0); });',
      `await import(${JSON.stringify(pathToFileURL(fileURLToPath(new URL("../testing/fake-claude-cli.ts", import.meta.url))).href)});`,
    ].join("\n"), { mode: 0o700 });
    await fixture.api("PATCH", "/api/instances/claude", { cli: wrapper });
    const scout = (await fixture.api("POST", "/api/bots", { name: "Scout" })).bot;
    const rex = (await fixture.api("POST", "/api/bots", { name: "Rex" })).bot;
    const standup = (await fixture.api("POST", "/api/groups", { name: "Standup", memberIds: [scout.id, rex.id] })).group;

    await fixture.api("POST", `/api/groups/${standup.id}/messages`, { text: "@Scout @Rex Draft the plan." });
    await expect.poll(() => lines(prompts).length, { timeout: 30_000 }).toBe(1);
    await fixture.api("POST", `/api/groups/${standup.id}/interrupt`, { threadId: standup.threadId });

    writeFileSync(join(home, "restarted"), "finish every turn from here on");
    await fixture.restart({});
    await new Promise((resolve) => setTimeout(resolve, 5_000));

    expect(lines(prompts)).toHaveLength(1);
    expect((await fixture.messages(standup.threadId)).filter((row) => row.tool?.pickup === "restart")).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 120_000);
