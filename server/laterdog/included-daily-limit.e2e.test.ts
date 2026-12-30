import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog, verificationServerEnvironment } from "../../scripts/control-laterdog.ts";
import { waitForExit } from "../testing/cleanup.ts";
import { nextUtcMidnight } from "./usage-limit-error.ts";

const TRIAL_KEY = `ldt_${"c".repeat(43)}`;

it("ends a free turn on a daily limit that resets at midnight UTC, asked once, and never asks the person to sign in again", async () => {
  let asked = 0;
  const included: Server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method !== "POST" || req.url !== "/v1/ai/chat/completions") { res.writeHead(404).end(); return; }
      asked += 1;
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "daily_limit", message: "This installation has used today's allowance. It resets at midnight UTC." } }));
    });
  });
  await new Promise<void>((resolve) => included.listen(0, "127.0.0.1", resolve));
  const includedPort = (included.address() as AddressInfo).port;

  const fixture = await launchVerificationServer();
  const { dataDir, url, logPath } = fixture.info;
  let server: ChildProcess | undefined;
  const evidence: unknown[] = [{ url, dataDir }];
  const api = async (path: string) => {
    const response = await fetch(url + path, { headers: { origin: url }, signal: AbortSignal.timeout(30_000) });
    expect(response.status, path).toBe(200);
    return response.json() as Promise<any>;
  };
  const control = async (...args: string[]) => {
    const result = await runControlLaterDog([...args, "--url", url]) as any;
    evidence.push({ command: args, result });
    return result;
  };
  try {
    const { bot } = await control("new-bot", "--name", "Zephyr");
    await waitForExit(fixture.child, { signal: "SIGTERM" });

    const botsPath = join(dataDir, "bots.json");
    const bots = JSON.parse(readFileSync(botsPath, "utf8")) as any[];
    const free = { instanceId: "laterdogAi", model: "kimi-k2.6" };
    for (const saved of bots.filter((entry) => entry.id === bot.id)) {
      saved.modelSelection = free;
      for (const task of saved.tasks ?? []) if (task.modelSelection) task.modelSelection = free;
    }
    writeFileSync(botsPath, JSON.stringify(bots));
    writeFileSync(join(dataDir, "computers-trial.json"), JSON.stringify({ api: `http://127.0.0.1:${includedPort}/v1`, confirmed: true, included: ["ai"] }));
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

    const resets = new Set([nextUtcMidnight(Date.now())]);
    const sent = await control("send", "--bot", bot.id, "--text", "Check the verify endpoint.");
    expect((await control("wait", "--bot", bot.id, "--timeout", "30")).status).toBe("failed");
    resets.add(nextUtcMidnight(Date.now()));
    const battery = (await api("/api/config")).accountBattery;
    const messages = (await api(`/api/threads/${sent.taskId}/messages?limit=200`)).messages as any[];
    evidence.push({ asked, battery, messages });

    const limit = messages.find((message) => message.kind === "activity" && message.tool?.name?.startsWith("error: You've used today's included messages."));
    expect(limit?.tool).toMatchObject({ ok: false, quota: { kind: "daily", instanceId: "laterdogAi" } });
    expect(resets).toContain(limit.tool.quota.resetsAt);
    expect(battery.troubles.laterdogAi).toEqual([expect.objectContaining({ kind: "usage_limit" })]);
    expect(asked).toBe(1);
    expect(JSON.stringify(messages)).not.toMatch(/sign in again/);
  } finally {
    const evidencePath = `${logPath}.included-daily-limit.json`;
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
    await new Promise<void>((resolve) => included.close(() => resolve()));
    console.log(`included daily limit evidence: ${evidencePath}`);
  }
}, 120_000);
