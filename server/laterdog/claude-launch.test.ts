import { describe, expect, it } from "vitest";

import { CLAUDE_STANDARD_WINDOW_SWITCH, claudeResumeArgs, claudeWindowEnvironment } from "./claude-launch.ts";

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
