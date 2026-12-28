import { describe, expect, it } from "vitest";

import { STATIC_CLAUDE_MODELS } from "../drivers/claude.ts";
import { CLAUDE_STANDARD_WINDOW_SWITCH, claudeFamilyEnvironment, claudeResumeArgs, claudeWindowEnvironment } from "./claude-launch.ts";

const window = (model: string | null, fields: { injected?: boolean; env?: Record<string, string> } = {}) =>
  claudeWindowEnvironment({ model, injected: fields.injected ?? false, env: fields.env ?? {} });

const hosted = { ANTHROPIC_BASE_URL: "https://models.example.test/anthropic" };

describe("how later.dog resumes a Claude chat", () => {
  it("lets the chat go on after later.dog moved it to another account, on an engine that would stop it", () => {
    expect(claudeResumeArgs("kept", [2, 1, 341])).toEqual(["--resume", "kept", "--allow-account-switch"]);
    expect(claudeResumeArgs("kept", [2, 1, 358])).toEqual(["--resume", "kept", "--allow-account-switch"]);
  });

  it("passes no flag an older or unidentified engine may not know", () => {
    expect(claudeResumeArgs("kept", [2, 1, 340])).toEqual(["--resume", "kept"]);
    expect(claudeResumeArgs("kept", null)).toEqual(["--resume", "kept"]);
  });
});

describe("the window later.dog leaves a Claude engine to assume", () => {
  it("keeps the 200K window for another maker's model on a local or hosted endpoint", () => {
    for (const model of ["deepseek-chat", "glm-4.6", "qwen3-coder"]) {
      expect(window(model, { env: hosted }), model).toEqual({ [CLAUDE_STANDARD_WINDOW_SWITCH]: "1" });
      expect(window(model, { injected: true }), model).toEqual({ [CLAUDE_STANDARD_WINDOW_SWITCH]: "1" });
    }
    expect(window(null, { env: { ...hosted, ANTHROPIC_MODEL: "deepseek-chat" } })).toEqual({ [CLAUDE_STANDARD_WINDOW_SWITCH]: "1" });
  });

  it("leaves the window to the engine for Claude models, an asked-for 1M window, no model and the first-party endpoint", () => {
    for (const model of ["claude-opus-5-6", "claude-sonnet-5-6", "sonnet", "opus[1m]", "anthropic/claude-sonnet-5-6", "us.anthropic.claude-opus-5-6-v1:0", "qwen3-coder[1m]"]) {
      expect(window(model, { env: hosted }), model).toEqual({});
    }
    expect(window(null, { env: hosted })).toEqual({});
    expect(window("some-new-model")).toEqual({});
    expect(window("some-new-model", { env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" } })).toEqual({});
    expect(window("glm-4.6", { env: { ...hosted, [CLAUDE_STANDARD_WINDOW_SWITCH]: "0" } })).toEqual({});
  });
});

describe("what a Claude engine takes fable, opus and sonnet to mean", () => {
  const newestFirst = STATIC_CLAUDE_MODELS.options.map((option) => option.id);
  const families = (version: [number, number, number] | null, fields: { custom?: boolean; env?: Record<string, string> } = {}) =>
    claudeFamilyEnvironment({ version, newestFirst, custom: fields.custom ?? false, env: fields.env ?? {} });
  const current = { ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-fable-5-2", ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-6", ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-6" };

  it("is the newest model later.dog offers, on an engine that serves it under an older meaning", () => {
    expect(families([2, 1, 316])).toEqual(current);
    expect(families([2, 1, 353])).toEqual(current);
    expect(families([2, 1, 316], { env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" } })).toEqual(current);
  });

  it("is left to an engine that already means them, an older one and an unidentified one", () => {
    for (const version of [[2, 1, 354], [2, 1, 358], [2, 1, 315], null] as const) {
      expect(families(version && [...version]), String(version)).toEqual({});
    }
  });

  it("is left alone on another endpoint, a company or hosted account and where someone already chose", () => {
    expect(families([2, 1, 316], { env: hosted })).toEqual({});
    expect(families([2, 1, 316], { env: { CLAUDE_CODE_USE_BEDROCK: "1" } })).toEqual({});
    expect(families([2, 1, 316], { custom: true })).toEqual({});
    expect(families([2, 1, 316], { env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-4-8" } })).toEqual({
      ANTHROPIC_DEFAULT_FABLE_MODEL: current.ANTHROPIC_DEFAULT_FABLE_MODEL, ANTHROPIC_DEFAULT_SONNET_MODEL: current.ANTHROPIC_DEFAULT_SONNET_MODEL,
    });
  });
});
