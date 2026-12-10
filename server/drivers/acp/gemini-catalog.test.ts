import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { listPriceFor } from "../../model-prices.ts";
import { GeminiAgentDriver } from "./gemini.ts";

const snapshot = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "model-catalog", "models-dev.snapshot.json"), "utf8")) as {
  providers: Record<string, { models: Record<string, { name: string }> }>;
};

describe("Gemini CLI model list", () => {
  it("offers the current Gemini 3 releases newest first in each line, keeps 2.5 Pro and Flash, and stays on 2.5 Pro by default", () => {
    expect(GeminiAgentDriver.models).toEqual({
      default: "gemini-2.5-pro",
      options: [
        { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro Preview" },
        { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
        { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
        { id: "gemini-3.6-flash", label: "Gemini 3.6 Flash" },
        { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
        { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite" },
        { id: "gemini-3.1-flash-lite", label: "Gemini 3.1 Flash-Lite" },
        { id: "gemini-2.5-flash-lite", label: "Gemini 2.5 Flash-Lite" },
      ],
    });
  });

  it("lists only models the bundled catalog has as current for Google", () => {
    const google = snapshot.providers.google!.models;
    for (const option of GeminiAgentDriver.models.options) expect(google[option.id], option.id).toBeDefined();
    expect(GeminiAgentDriver.models.options.map((option) => option.id)).toContain(GeminiAgentDriver.models.default);
  });

  it("has a list price for every model it offers, so a paid key's turns count toward spend", () => {
    for (const option of GeminiAgentDriver.models.options) expect(listPriceFor(option.id), option.id).not.toBeNull();
  });
});
