import { describe, expect, it } from "vitest";

import { claudeHelperEnvironment, claudeTier, helperModelFor, parseHelperModelChoice, summaryModelFor } from "./helper-model.ts";

describe("helper model", () => {
  it("keeps the dog's own model for helpers when someone chose the same model", () => {
    expect(helperModelFor("claude", "claude-opus-5-5", "same")).toEqual({ kind: "inherit" });
    expect(claudeHelperEnvironment("claude-opus-5-5", "same", { custom: false })).toEqual({});
  });

  it("runs helpers one tier below the dog by default, never below the middle tier", () => {
    expect(helperModelFor("claude", "claude-fable-5-2", undefined)).toEqual({ kind: "model", model: "opus" });
    expect(helperModelFor("claude", "claude-opus-5-5", undefined)).toEqual({ kind: "model", model: "sonnet" });
    expect(helperModelFor("claude", "claude-sonnet-5-5", undefined)).toEqual({ kind: "inherit" });
    expect(helperModelFor("claude", "claude-haiku-5-5", undefined)).toEqual({ kind: "inherit" });
    expect(helperModelFor("claude", "kimi-k2.6", undefined)).toEqual({ kind: "inherit" });
    expect(helperModelFor("codex", "gpt-5.6-sol", undefined)).toEqual({ kind: "inherit" });
    expect(claudeHelperEnvironment("claude-opus-5-5", undefined, { custom: false })).toEqual({ CLAUDE_CODE_SUBAGENT_MODEL: "sonnet" });
    expect(claudeHelperEnvironment("claude-opus-5-5", undefined, { custom: true })).toEqual({});
  });

  it("steps one tier down within the Claude family and never to the smallest tier from the top", () => {
    expect(helperModelFor("claude", "claude-fable-5-2", "lighter")).toEqual({ kind: "model", model: "opus" });
    expect(helperModelFor("claude", "claude-opus-5-5", "lighter")).toEqual({ kind: "model", model: "sonnet" });
    expect(helperModelFor("claude", "claude-opus-5-5[1m]", "lighter")).toEqual({ kind: "model", model: "sonnet" });
    expect(helperModelFor("claude", "claude-sonnet-5", "lighter")).toEqual({ kind: "model", model: "haiku" });
    expect(helperModelFor("claude", "opus", "lighter")).toEqual({ kind: "model", model: "sonnet" });
    expect(helperModelFor("claude", "claude-haiku-4-5", "lighter")).toEqual({ kind: "inherit" });
    expect(helperModelFor("claude", "claude-fable-5", "lighter")).not.toEqual({ kind: "model", model: "haiku" });
  });

  it("passes an explicit Claude model through and ignores ids from another family", () => {
    expect(helperModelFor("claude", "claude-opus-5-5", "claude-sonnet-5-5")).toEqual({ kind: "model", model: "claude-sonnet-5-5" });
    expect(helperModelFor("claude", "claude-opus-5-5", "haiku")).toEqual({ kind: "model", model: "haiku" });
    expect(helperModelFor("claude", "claude-opus-5-5", "gpt-5.6-luna")).toEqual({ kind: "inherit" });
  });

  it("leaves helpers alone for models later.dog cannot place in a tier", () => {
    for (const model of [undefined, null, "", "local-model", "orcarouter/Qwen3.8-27B", "kimi-k2.6"]) {
      expect(helperModelFor("claude", model, "lighter")).toEqual({ kind: "inherit" });
    }
    expect(claudeHelperEnvironment("claude-opus-5-5", "lighter", { custom: true })).toEqual({});
  });

  it("leaves Codex helpers unchanged", () => {
    for (const choice of ["same", "lighter", "gpt-5.6-luna"]) {
      expect(helperModelFor("codex", "gpt-5.6-sol", choice)).toEqual({ kind: "inherit" });
    }
  });

  it("sets the variable the Claude Code command-line tool reads for helpers", () => {
    expect(claudeHelperEnvironment("claude-opus-5-5", "lighter", { custom: false })).toEqual({ CLAUDE_CODE_SUBAGENT_MODEL: "sonnet" });
  });

  it("validates the stored choice", () => {
    expect(parseHelperModelChoice("same")).toEqual({ ok: true, value: "same" });
    expect(parseHelperModelChoice(" lighter ")).toEqual({ ok: true, value: "lighter" });
    expect(parseHelperModelChoice("claude-sonnet-5-5")).toEqual({ ok: true, value: "claude-sonnet-5-5" });
    for (const bad of [42, null, "", "inherit", "default", "two words", "x".repeat(200), "a\nb"]) {
      expect(parseHelperModelChoice(bad).ok).toBe(false);
    }
  });

  it("recognises tiers from ids and aliases only", () => {
    expect(claudeTier("claude-sonnet-5-5")).toBe("sonnet");
    expect(claudeTier("fable")).toBe("fable");
    expect(claudeTier("claude-mythos-preview")).toBeNull();
    expect(claudeTier("my-opus-proxy")).toBeNull();
  });
});

describe("model for a history summary", () => {
  it("is one tier below the dog's own on a Claude account", () => {
    expect(summaryModelFor("claudeAgent", "claude-opus-5-5", { custom: false })).toBe("sonnet");
    expect(summaryModelFor("claudeAgent", "claude-sonnet-5-5", { custom: false })).toBe("haiku");
  });

  it("is none for the smallest model, a custom or company account, an unknown model and another engine", () => {
    expect(summaryModelFor("claudeAgent", "claude-haiku-4-5", { custom: false })).toBeNull();
    expect(summaryModelFor("claudeAgent", "claude-opus-5-5", { custom: true })).toBeNull();
    expect(summaryModelFor("claudeAgent", "kimi-k2.6", { custom: false })).toBeNull();
    expect(summaryModelFor("codex", "gpt-5.6-sol", { custom: false })).toBeNull();
  });
});
