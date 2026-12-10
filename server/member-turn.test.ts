import { describe, expect, it } from "vitest";

import { assertModelVariantSupported, memberTurnSelection, selectionRunsFast } from "./member-turn.ts";

describe("memberTurnSelection", () => {
  it("rejects a saved variant when the returning engine cannot apply it, including room turns", () => {
    expect(() => assertModelVariantSupported({ variant: "low" }, {})).toThrow("saved model variant");
    expect(() => assertModelVariantSupported({ variant: "" }, { modelVariants: true })).toThrow("saved model variant");
    expect(() => assertModelVariantSupported({ variant: "low", effort: "high" }, { modelVariants: true })).toThrow("saved model variant");
    expect(() => assertModelVariantSupported({}, {})).not.toThrow();
    for (const variant of ["none", "minimal", "custom/Deep_mode"]) {
      expect(() => assertModelVariantSupported({ variant }, { modelVariants: true })).not.toThrow();
    }
  });
  it("carries an opaque model variant to bot-initiated turns without inventing effort", () => {
    expect(memberTurnSelection({ instanceId: "opencode", model: "provider/model", variant: "minimal" }))
      .toEqual({ model: "provider/model", variant: "minimal" });
    expect(memberTurnSelection({ instanceId: "opencode", model: "provider/model" }))
      .not.toHaveProperty("variant");
  });
  it("carries the picker model so a room turn injects the same host as 1:1", () => {
    expect(
      memberTurnSelection({ instanceId: "hermes", model: "omlx::gemma-4-31b-it-bf16" }),
    ).toEqual({ model: "omlx::gemma-4-31b-it-bf16" });
  });

  it("keeps a configured effort", () => {
    expect(
      memberTurnSelection({ instanceId: "qwen", model: "omlx::gemma-4-31b-it-bf16", effort: "high" }),
    ).toEqual({ model: "omlx::gemma-4-31b-it-bf16", effort: "high" });
  });

  it("carries Fast to a room turn only on a model that runs it", () => {
    expect(memberTurnSelection({ instanceId: "claude", model: "claude-opus-5-5", fast: true }))
      .toEqual({ model: "claude-opus-5-5", fast: true });
    expect(memberTurnSelection({ instanceId: "claude", model: "claude-opus-4-8", fast: true }))
      .toEqual({ model: "claude-opus-4-8" });
    expect(memberTurnSelection({ instanceId: "claude", model: "claude-sonnet-5-5", fast: true }))
      .toEqual({ model: "claude-sonnet-5-5" });
  });
});

describe("selectionRunsFast", () => {
  it("runs a saved Fast choice fast only on an Opus release that has fast mode", () => {
    expect(selectionRunsFast({ model: "claude-opus-5-5", fast: true })).toBe(true);
    expect(selectionRunsFast({ model: "claude-opus-5", fast: true })).toBe(true);
    expect(selectionRunsFast({ model: "claude-opus-4-8", fast: true })).toBe(false);
    expect(selectionRunsFast({ model: "claude-opus-4-7", fast: true })).toBe(false);
    expect(selectionRunsFast({ model: "anthropic/claude-opus-4.8", fast: true })).toBe(false);
    expect(selectionRunsFast({ model: "claude-opus-5-5" })).toBe(false);
  });
});
