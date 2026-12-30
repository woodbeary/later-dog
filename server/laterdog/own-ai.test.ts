import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { savedTrial, trialKeyFile, trialStateFile } from "./cloud-computers.ts";
import { refreshIncluded } from "./cloud-trial.ts";
import { trialAi } from "./included-trial.ts";
import { INCLUDED_REREAD_MS, INCLUDED_RETRY_MS, includedAiWithheld, keepIncludedCurrent, ownEngineMoveText, ownEnginePick } from "./own-ai.ts";

const home = mkdtempSync(join(tmpdir(), "own-ai-"));
const api = "https://cloud.later.dog/v1";
const trial = { id: "trl_1", state: "active", minutes: 30, minutesLeft: 30, expiresAt: "2027-01-01T00:00:00.000Z" };

beforeEach(() => {
  vi.stubEnv("LATERDOG_HOME", home);
  writeFileSync(trialKeyFile(), `ldt_${"k".repeat(43)}\n`);
  writeFileSync(trialStateFile(), JSON.stringify({ api, confirmed: true, included: ["decisions", "voice", "ai"] }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(trialStateFile(), { force: true });
  rmSync(trialKeyFile(), { force: true });
});

const answering = (included: string[]) => (async () => new Response(JSON.stringify({ trial, included }), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

describe("a home whose free models were withdrawn", () => {
  it("learns it from the service at startup and stops offering them", async () => {
    expect(trialAi()).not.toBeNull();
    expect(includedAiWithheld()).toBe(false);
    expect(await refreshIncluded({ otherComputers: () => false, cloudHome: true, fetch: answering(["decisions"]) })).toBe(true);
    expect(savedTrial()?.included).toEqual(["decisions"]);
    expect(trialAi()).toBeNull();
    expect(includedAiWithheld()).toBe(true);
  });

  it("keeps them when the service still includes them", async () => {
    expect(await refreshIncluded({ otherComputers: () => false, cloudHome: true, fetch: answering(["decisions", "voice", "ai"]) })).toBe(false);
    expect(trialAi()).not.toBeNull();
  });

  it("keeps the key when the service does not know it yet, as on a home still being set up", async () => {
    const unknown = (async () => new Response("{}", { status: 401, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    expect(await refreshIncluded({ otherComputers: () => false, cloudHome: true, fetch: unknown })).toBe(false);
    expect(savedTrial()?.ended).toBeFalsy();
    expect(trialAi()).not.toBeNull();
  });

  it("counts an ended trial as no longer included, so its dogs can move to the person's own engine", () => {
    writeFileSync(trialStateFile(), JSON.stringify({ api, confirmed: true, ended: true }));
    expect(includedAiWithheld()).toBe(true);
  });

  it("changes nothing when the service cannot be reached", async () => {
    const failing = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    await expect(refreshIncluded({ otherComputers: () => false, cloudHome: true, fetch: failing })).rejects.toThrow();
    expect(trialAi()).not.toBeNull();
  });
});

describe("where a dog on the withdrawn free model goes", () => {
  const engine = (instanceId: string, authenticated: boolean, state: "available" | "unavailable" = "available") =>
    ({ instanceId, driverKind: instanceId, models: { default: "m", options: [] }, snapshot: { state, authenticated } });
  const pick = (instanceId: string) => ({ instanceId, model: "m" });
  const none = { instanceId: "", model: "" };
  const instances = [engine("laterdogAi", true), engine("claude", false), engine("openai", true), engine("grok", true, "unavailable")];

  it("moves only to an engine that can answer now, and never back to the free one", () => {
    expect(ownEnginePick(pick("openai"), instances, ["laterdogAi"])).toEqual(pick("openai"));
    expect(ownEnginePick(pick("claude"), instances, ["laterdogAi"])).toEqual(none);
    expect(ownEnginePick(pick("grok"), instances, ["laterdogAi"])).toEqual(none);
    expect(ownEnginePick(pick("laterdogAi"), instances, ["laterdogAi"])).toEqual(none);
    expect(ownEnginePick(none, instances, ["laterdogAi"])).toEqual(none);
  });

  it("says why the dog's model changed", () => {
    expect(ownEngineMoveText({ scope: "bot", cloud: false, noComputer: false, askNow: false }, "Rex", "OpenAI"))
      .toBe("Rex now uses OpenAI. later.dog no longer includes a free model.");
  });
});

describe("a running server hearing that the free model was withdrawn", () => {
  it("asks again later without a restart, sooner after a failure, and acts only on a change", async () => {
    vi.useFakeTimers();
    try {
      const reread = vi.fn<() => Promise<boolean>>()
        .mockResolvedValueOnce(false)
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce(true)
        .mockResolvedValue(false);
      const changed = vi.fn(async () => {});
      await keepIncludedCurrent(reread, changed);
      expect(reread).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(INCLUDED_REREAD_MS);
      expect(reread).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(INCLUDED_RETRY_MS);
      expect(reread).toHaveBeenCalledTimes(3);
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});
