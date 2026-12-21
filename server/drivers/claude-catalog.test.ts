import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ClaudeDriver, readClaudeModelCatalog, STATIC_CLAUDE_MODELS } from "./claude.ts";

const scratchDirs: string[] = [];

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("readClaudeModelCatalog", () => {
  it("returns the official models when settings are missing", () => {
    expect(readClaudeModelCatalog({ HOME: join(tmpdir(), "laterdog-claude-missing-home") })).toEqual(STATIC_CLAUDE_MODELS);
    const effortLevels = ["low", "medium", "high", "xhigh", "max", "ultra"];
    expect(STATIC_CLAUDE_MODELS.options.slice(0, 3)).toEqual([
      { id: "claude-fable-5-2", label: "Claude Fable 5.2", contextWindow: 1_000_000, effortLevels, defaultEffort: "high" },
      { id: "claude-fable-5-1", label: "Claude Fable 5.1", contextWindow: 1_000_000, effortLevels, defaultEffort: "high" },
      { id: "claude-fable-5", label: "Claude Fable 5", contextWindow: 1_000_000, effortLevels, defaultEffort: "high" },
    ]);
    const ids = STATIC_CLAUDE_MODELS.options.map((option) => option.id);
    for (const [id, label, older] of [["claude-opus-5-6", "Claude Opus 5.6", "claude-opus-5-5"], ["claude-sonnet-5-6", "Claude Sonnet 5.6", "claude-sonnet-5-5"]] as const) {
      expect(STATIC_CLAUDE_MODELS.options[ids.indexOf(id)]).toEqual({ id, label, contextWindow: 1_000_000, effortLevels, defaultEffort: "medium" });
      expect(ids.indexOf(id)).toBe(ids.indexOf(older) - 1);
    }
    expect(STATIC_CLAUDE_MODELS.options[ids.indexOf("claude-opus-5-5")]).toEqual({
      id: "claude-opus-5-5",
      label: "Claude Opus 5.5",
      contextWindow: 1_000_000,
      effortLevels,
      defaultEffort: "medium",
    });
    expect(ids.indexOf("claude-opus-5-5")).toBe(ids.indexOf("claude-opus-5") - 1);
    expect(STATIC_CLAUDE_MODELS.options[ids.indexOf("claude-sonnet-5-5")]).toEqual({
      id: "claude-sonnet-5-5",
      label: "Claude Sonnet 5.5",
      contextWindow: 1_000_000,
      effortLevels,
      defaultEffort: "medium",
    });
    expect(ids.indexOf("claude-sonnet-5-5")).toBe(ids.indexOf("claude-sonnet-5") - 1);
    expect(STATIC_CLAUDE_MODELS.default).toBe("claude-opus-5-6");
    expect(STATIC_CLAUDE_MODELS.options[ids.indexOf("claude-haiku-4-5")]?.effortLevels).toEqual([]);
    expect(STATIC_CLAUDE_MODELS.options[ids.indexOf("claude-haiku-5-5")]).toEqual({
      id: "claude-haiku-5-5",
      label: "Claude Haiku 5.5",
      contextWindow: 1_000_000,
      effortLevels,
      defaultEffort: "medium",
    });
    expect(ids.indexOf("claude-haiku-5-5")).toBe(ids.indexOf("claude-haiku-4-5") - 1);
  });

  it("offers the Opus 4.8, 4.7 and 4.6 and Sonnet 4.6 rows after their family's newest, with the effort each one takes", () => {
    const ids = STATIC_CLAUDE_MODELS.options.map((option) => option.id);
    const row = (id: string) => STATIC_CLAUDE_MODELS.options[ids.indexOf(id)];
    expect(ids.slice(ids.indexOf("claude-opus-5-6"), ids.indexOf("claude-opus-4-6") + 1))
      .toEqual(["claude-opus-5-6", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6"]);
    expect(ids.slice(ids.indexOf("claude-sonnet-5-6"), ids.indexOf("claude-sonnet-4-6") + 1))
      .toEqual(["claude-sonnet-5-6", "claude-sonnet-5-5", "claude-sonnet-5", "claude-sonnet-4-6"]);
    expect(row("claude-opus-4-8")).toEqual({ id: "claude-opus-4-8", label: "Claude Opus 4.8", effortLevels: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" });
    expect(row("claude-opus-4-7")?.effortLevels).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(row("claude-opus-4-6")?.effortLevels).toEqual(["low", "medium", "high", "max"]);
    expect(row("claude-sonnet-4-6")).toEqual({ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", effortLevels: ["low", "medium", "high", "max"], defaultEffort: "high" });
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("lists ANTHROPIC_MODEL from the instance environment when settings are missing", () => {
    const home = mkdtempSync(join(tmpdir(), "laterdog-claude-missing-home-"));
    scratchDirs.push(home);
    const catalog = readClaudeModelCatalog({ HOME: join(home, "missing"), ANTHROPIC_MODEL: "MiniMax-M3" });
    expect(catalog.options).toEqual([...STATIC_CLAUDE_MODELS.options, { id: "MiniMax-M3", label: "MiniMax-M3", custom: true }]);
  });

  it("tags extra settings models as custom and leaves official rows untagged", () => {
    const home = mkdtempSync(join(tmpdir(), "laterdog-claude-catalog-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({
        model: "claude-sonnet-5",
        availableModels: [{ id: "my-local-opus", name: "Local Opus" }],
        env: { ANTHROPIC_MODEL: "hosted-qwen" },
      }),
    );

    expect(readClaudeModelCatalog({ HOME: home })).toEqual({
      default: "claude-opus-5-6",
      options: [
        ...STATIC_CLAUDE_MODELS.options,
        { id: "my-local-opus", label: "Local Opus", custom: true },
        { id: "hosted-qwen", label: "hosted-qwen", custom: true },
      ],
    });
  });

  it("lists a newer Anthropic model from extraModels with the official rows, not as custom", () => {
    const home = mkdtempSync(join(tmpdir(), "laterdog-claude-catalog-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({ extraModels: [{ id: "claude-sonnet-future-test", label: "Future Claude Sonnet" }, "omlx::local-qwen"] }),
    );

    expect(readClaudeModelCatalog({ HOME: home }).options.slice(STATIC_CLAUDE_MODELS.options.length)).toEqual([
      { id: "claude-sonnet-future-test", label: "Future Claude Sonnet" },
      { id: "omlx::local-qwen", label: "omlx::local-qwen", custom: true },
    ]);
  });

  it.each(["settings", "instance"])("keeps an official-looking model override custom for a compatible endpoint in %s", (source) => {
    const home = mkdtempSync(join(tmpdir(), "laterdog-claude-compatible-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    const override = {
      ANTHROPIC_BASE_URL: "https://compatible.example.test/anthropic",
      ANTHROPIC_AUTH_TOKEN: "fake-compatible-key",
      ANTHROPIC_MODEL: "claude-compatible-test",
    };
    writeFileSync(join(dir, "settings.json"), JSON.stringify({
      extraModels: [override.ANTHROPIC_MODEL],
      ...(source === "settings" ? { env: override } : {}),
    }));

    const catalog = readClaudeModelCatalog({ HOME: home, ...(source === "instance" ? override : {}) });
    expect(catalog.options.slice(STATIC_CLAUDE_MODELS.options.length)).toEqual([
      { id: override.ANTHROPIC_MODEL, label: override.ANTHROPIC_MODEL, custom: true },
    ]);
  });

  it("keeps official-looking availableModels and customModels custom", () => {
    const home = mkdtempSync(join(tmpdir(), "laterdog-claude-custom-catalog-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "settings.json"), JSON.stringify({
      availableModels: ["claude-available-test"], customModels: ["claude-custom-test"],
    }));
    expect(readClaudeModelCatalog({ HOME: home }).options.slice(STATIC_CLAUDE_MODELS.options.length)).toEqual([
      { id: "claude-available-test", label: "claude-available-test", custom: true },
      { id: "claude-custom-test", label: "claude-custom-test", custom: true },
    ]);
  });

  it("does not list settings.model as a Custom leftover", () => {
    const home = mkdtempSync(join(tmpdir(), "laterdog-claude-leftover-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({ model: "orcarouter/Qwen3.8-27B-Uncensored-GGUF" }),
    );

    expect(readClaudeModelCatalog({ HOME: home })).toEqual(STATIC_CLAUDE_MODELS);
  });
});

describe("ClaudeDriver catalog", () => {
  it("loads extras when the instance is created", async () => {
    const home = mkdtempSync(join(tmpdir(), "laterdog-claude-instance-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ customModels: ["local-glm"] }));
    const instance = await ClaudeDriver.create({
      instanceId: "claude-catalog",
      displayName: "Claude",
      environment: { HOME: home },
      enabled: true,
      config: ClaudeDriver.defaultConfig(),
    });
    try {
      await expect.poll(() => instance.models.options.some((option) => option.id === "local-glm" && option.custom), { timeout: 10_000 }).toBe(true);
      expect(instance.refreshModels).toEqual(expect.any(Function));
    } finally {
      await instance.dispose();
    }
  });
});
