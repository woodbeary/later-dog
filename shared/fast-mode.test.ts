import { describe, expect, it } from "vitest";
import { modelHasFastMode } from "./fast-mode.ts";

describe("modelHasFastMode", () => {
  it("offers fast mode on the Opus releases that run it", () => {
    for (const model of ["claude-opus-5-5", "claude-opus-5", "claude-opus-5-5[1m]", "anthropic/claude-opus-5.5"]) {
      expect(modelHasFastMode(model), model).toBe(true);
    }
  });

  it("never offers fast mode on the Opus 4 line, whatever the spelling or provider prefix", () => {
    for (const model of [
      "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-opus-4-1", "claude-opus-4", "claude-opus-4-20250514",
      "claude-opus-4-8[1m]", "opus-4.8", "Opus 4.8", "opus4.7", "anthropic/claude-opus-4.8", "us.anthropic.claude-opus-4-8-v1:0",
      "claude-4-opus", "claude-4.1-opus",
    ]) {
      expect(modelHasFastMode(model), model).toBe(false);
    }
  });

  it("never offers fast mode on Opus 5.6, which does not run it on the API this engine signs in to", () => {
    for (const model of ["claude-opus-5-6", "claude-opus-5-6[1m]", "anthropic/claude-opus-5.6", "Opus 5.6", "us.anthropic.claude-opus-5-6-v1:0"]) {
      expect(modelHasFastMode(model), model).toBe(false);
    }
  });

  it("never offers fast mode on the bare alias, which a current engine reads as Opus 5.6", () => {
    for (const model of ["opus", "Opus", "opus[1m]", "opusplan"]) {
      expect(modelHasFastMode(model), model).toBe(false);
    }
  });

  it("keeps fast mode off every model outside the Opus family", () => {
    for (const model of ["claude-sonnet-5-5", "claude-sonnet-4-6", "claude-haiku-5-5", "claude-fable-5-2", "gpt-5.5", "sonnet", ""]) {
      expect(modelHasFastMode(model), model).toBe(false);
    }
  });
});
