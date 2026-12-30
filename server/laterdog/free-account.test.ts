import { describe, expect, it } from "vitest";
import { MERGED_FREE_INSTANCES, freeAccountConfigPatch, onFreeAccount, withoutMergedFreeAccounts } from "./free-account.ts";

describe("the single later.dog free account", () => {
  it("moves a choice of free Grok onto the later.dog account and leaves every other choice alone", () => {
    expect(onFreeAccount({ instanceId: "laterdogGrok", model: "grok-4.3", effort: "high" as const })).toEqual({ instanceId: "laterdogAi", model: "grok-4.3", effort: "high" });
    const claude = { instanceId: "claude", model: "claude-opus-5-5" };
    expect(onFreeAccount(claude)).toBe(claude);
    expect(onFreeAccount(undefined)).toBeUndefined();
    expect([...MERGED_FREE_INSTANCES]).toEqual([["laterdogGrok", "laterdogAi"]]);
  });

  it("drops a saved free Grok account, whatever its id", () => {
    const map = withoutMergedFreeAccounts({
      laterdogAi: { driver: "laterdogAi" },
      laterdogGrok: { driver: "laterdogGrok" },
      oldGrok: { driver: "laterdogGrok" },
      grok: { driver: "grokAgent" },
    } as never);
    expect(Object.keys(map).sort()).toEqual(["grok", "laterdogAi"]);
  });

  it("rewrites the saved default, backup and new-dog model when they name free Grok, and nothing when none does", () => {
    const grok = { instanceId: "laterdogGrok", model: "grok-4.3" };
    const patch = freeAccountConfigPatch({
      defaultModelSelection: grok,
      automaticRecovery: { enabled: true, backup: grok },
      newBotDefaults: { profile: { approvalMode: "auto", modelSelection: grok } },
    } as never);
    const moved = { instanceId: "laterdogAi", model: "grok-4.3" };
    expect(patch).toEqual({
      defaultModelSelection: moved,
      automaticRecovery: { enabled: true, backup: moved },
      newBotDefaults: { profile: { approvalMode: "auto", modelSelection: moved } },
    });
    expect(freeAccountConfigPatch({ defaultModelSelection: { instanceId: "laterdogAi", model: "kimi-k2.6" } } as never)).toBeNull();
    expect(freeAccountConfigPatch({} as never)).toBeNull();
  });

  it("puts a choice of the removed GLM 5.3 on the standing model, leaving other providers' GLM alone", () => {
    const old = { instanceId: "laterdogAi", model: "glm-5.3", effort: "max" as const };
    expect(onFreeAccount(old)).toEqual({ instanceId: "laterdogAi", model: "kimi-k2.6" });
    const elsewhere = { instanceId: "zai", model: "glm-5.3" };
    expect(onFreeAccount(elsewhere)).toBe(elsewhere);
    expect(freeAccountConfigPatch({ defaultModelSelection: old } as never)).toEqual({ defaultModelSelection: { instanceId: "laterdogAi", model: "kimi-k2.6" } });
  });
});
