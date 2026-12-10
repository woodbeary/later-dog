import { existsSync, readFileSync, rmSync } from "node:fs";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog } from "../scripts/control-laterdog.ts";
import { readUsage } from "./usage-ledger.ts";

it("keeps a saved Fast choice, runs it fast on Opus 5.5 and at standard speed on Opus 4.8, and records the speed each turn ran at", async () => {
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_MODE: "happy" });
  const { url, dataDir } = fixture.info;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as any };
  };
  try {
    const bot = (await api("GET", "/api/bots?messages=0")).body.bots[0] as { id: string };
    const turn = async (model: string) => {
      const selection = { instanceId: "claude", model, fast: true };
      const saved = await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: selection });
      expect(saved.status).toBe(200);
      expect(saved.body.bot.modelSelection).toEqual(selection);
      rmSync(fixture.fixtureDumpPath, { force: true });
      await runControlLaterDog(["send", "--url", url, "--bot", bot.id, "--text", "Reply briefly."]);
      await expect.poll(() => existsSync(fixture.fixtureDumpPath), { timeout: 15_000 }).toBe(true);
      const launched = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"));
      expect(launched.argv[launched.argv.indexOf("--model") + 1]).toBe(model);
      expect((await runControlLaterDog(["wait", "--url", url, "--bot", bot.id, "--timeout", "30"]) as { status: string }).status).toBe("settled");
      const ran = () => readUsage(dataDir, { from: new Date(0), to: new Date() })
        .find((row) => row.botId === bot.id && row.execution?.dispatched.model === model)?.execution;
      await expect.poll(ran, { timeout: 15_000 }).toBeDefined();
      expect((await api("GET", "/api/bots?messages=0")).body.bots.find((row: { id: string }) => row.id === bot.id).modelSelection).toEqual(selection);
      return { engineFast: launched.settings?.fastMode, selected: ran()!.selected, dispatched: ran()!.dispatched };
    };

    const opus55 = await turn("claude-opus-5-5");
    expect(opus55.engineFast).toBe(true);
    expect(opus55.selected).toMatchObject({ model: "claude-opus-5-5", fast: true });
    expect(opus55.dispatched).toMatchObject({ model: "claude-opus-5-5", fast: true });

    const opus48 = await turn("claude-opus-4-8");
    expect(opus48.engineFast).toBeUndefined();
    expect(opus48.selected).toMatchObject({ model: "claude-opus-4-8", fast: true });
    expect(opus48.dispatched).toMatchObject({ model: "claude-opus-4-8" });
    expect(opus48.dispatched).not.toHaveProperty("fast");
  } finally {
    await fixture.close();
  }
}, 90_000);
