import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog, verificationServerEnvironment } from "../../scripts/control-laterdog.ts";
import { waitForExit } from "../testing/cleanup.ts";

const TRIAL_KEY = `ldt_${"a".repeat(43)}`;
const FREE = { instanceId: "laterdogAi", model: "kimi-k2.6" };

it("moves a dog off the withdrawn free model onto the person's own engine, and new dogs follow", async () => {
  const fixture = await launchVerificationServer();
  const { dataDir, url, logPath } = fixture.info;
  let server: ChildProcess | undefined;
  const bots = async () => (await (await fetch(`${url}/api/bots`, { headers: { origin: url }, signal: AbortSignal.timeout(30_000) })).json() as any).bots as any[];
  const control = async (...args: string[]) => await runControlLaterDog([...args, "--url", url]) as any;
  try {
    const { bot } = await control("new-bot", "--name", "Free dog");
    const own = bot.modelSelection.instanceId as string;
    expect(own).not.toBe(FREE.instanceId);
    await control("send", "--bot", bot.id, "--text", "REMEMBER_BEFORE_BYOK_7Q");
    expect((await control("wait", "--bot", bot.id, "--timeout", "30")).status).toBe("settled");
    await waitForExit(fixture.child, { signal: "SIGTERM" });

    const configPath = join(dataDir, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.defaultModelSelection = FREE;
    writeFileSync(configPath, JSON.stringify(config));
    const botsPath = join(dataDir, "bots.json");
    const saved = JSON.parse(readFileSync(botsPath, "utf8")) as any[];
    for (const entry of saved.filter((each) => each.id === bot.id)) {
      entry.modelSelection = FREE;
      for (const task of entry.tasks ?? []) if (task.modelSelection) task.modelSelection = FREE;
    }
    writeFileSync(botsPath, JSON.stringify(saved));
    writeFileSync(join(dataDir, "computers-trial.json"), JSON.stringify({ api: "http://127.0.0.1:9/v1", confirmed: true, included: ["decisions"] }));
    writeFileSync(join(dataDir, "computers-trial-key"), `${TRIAL_KEY}\n`, { mode: 0o600 });

    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      env: verificationServerEnvironment({}, dataDir, Number(new URL(url).port)), stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(url + "/api/health", { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 20_000 }).toBe(true);

    await expect.poll(async () => (await bots()).find((entry) => entry.id === bot.id)?.modelSelection?.instanceId, { timeout: 20_000 }).toBe(own);
    const messages = (await control("messages", "--bot", bot.id, "--limit", "50")).messages as any[];
    expect(messages.some((message) => message.role === "user" && message.text === "REMEMBER_BEFORE_BYOK_7Q")).toBe(true);
    expect(messages.some((message) => message.kind === "activity" && message.tool?.name?.includes("later.dog no longer includes a free model."))).toBe(true);
    const next = await control("new-bot", "--name", "Next dog");
    expect(next.bot.modelSelection.instanceId).toBe(own);
    await control("send", "--bot", bot.id, "--text", "Are you still there?");
    expect((await control("wait", "--bot", bot.id, "--timeout", "30")).status).toBe("settled");
  } finally {
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
  }
}, 120_000);

it("moves a dog as soon as the service refuses the free model, without waiting for a restart", async () => {
  let withdrawn = false;
  const service: Server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const json = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (req.url === "/v1/trial") {
        json(200, {
          trial: { id: "trl_1", state: "active", minutes: 30, minutesLeft: 30, expiresAt: "2030-01-01T00:00:00.000Z" },
          included: withdrawn ? ["decisions"] : ["decisions", "voice", "ai"],
        });
      } else if (req.url === "/v1/ai/chat/completions") {
        json(403, { error: { code: "own_key_required", message: "later.dog does not include AI." } });
      } else json(404, {});
    });
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  const api = `http://127.0.0.1:${(service.address() as AddressInfo).port}/v1`;
  const fixture = await launchVerificationServer();
  const { dataDir, url, logPath } = fixture.info;
  let server: ChildProcess | undefined;
  const bots = async () => (await (await fetch(`${url}/api/bots`, { headers: { origin: url }, signal: AbortSignal.timeout(30_000) })).json() as any).bots as any[];
  const control = async (...args: string[]) => await runControlLaterDog([...args, "--url", url]) as any;
  try {
    const { bot } = await control("new-bot", "--name", "Running dog");
    const own = bot.modelSelection.instanceId as string;
    await waitForExit(fixture.child, { signal: "SIGTERM" });

    const botsPath = join(dataDir, "bots.json");
    const saved = JSON.parse(readFileSync(botsPath, "utf8")) as any[];
    for (const entry of saved.filter((each) => each.id === bot.id)) {
      entry.modelSelection = FREE;
      for (const task of entry.tasks ?? []) if (task.modelSelection) task.modelSelection = FREE;
    }
    writeFileSync(botsPath, JSON.stringify(saved));
    writeFileSync(join(dataDir, "computers-trial.json"), JSON.stringify({ api, confirmed: true, included: ["decisions", "voice", "ai"] }));
    writeFileSync(join(dataDir, "computers-trial-key"), `${TRIAL_KEY}\n`, { mode: 0o600 });

    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      env: verificationServerEnvironment({}, dataDir, Number(new URL(url).port)), stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(url + "/api/health", { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 20_000 }).toBe(true);
    expect((await bots()).find((entry) => entry.id === bot.id)?.modelSelection).toEqual(FREE);

    withdrawn = true;
    await control("send", "--bot", bot.id, "--text", "ASKED_WHILE_STILL_FREE_2M");
    await control("wait", "--bot", bot.id, "--timeout", "30");
    await expect.poll(async () => (await bots()).find((entry) => entry.id === bot.id)?.modelSelection?.instanceId, { timeout: 30_000 }).toBe(own);
    await control("send", "--bot", bot.id, "--text", "Are you still there?");
    expect((await control("wait", "--bot", bot.id, "--timeout", "30")).status).toBe("settled");
    const messages = (await control("messages", "--bot", bot.id, "--limit", "50")).messages as any[];
    expect(messages.some((message) => message.tool?.name?.includes("later.dog doesn't include a free model."))).toBe(true);
    expect(messages.some((message) => message.kind === "activity" && message.tool?.name?.includes("later.dog no longer includes a free model."))).toBe(true);
  } finally {
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
    await new Promise<void>((resolve) => service.close(() => resolve()));
  }
}, 120_000);
