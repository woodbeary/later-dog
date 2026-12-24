import { describe, expect, it } from "vitest";
import { estimatePriceFor, LIST_PRICES, ledgerCost, listPriceFor } from "./model-prices.ts";
import type { PriceList } from "./prices.ts";

const OFFICIAL = [
  "https://developers.openai.com/",
  "https://platform.claude.com/",
  "https://docs.x.ai/",
  "https://ai.google.dev/",
  "https://platform.minimax.io/",
  "https://openrouter.ai/",
];

describe("built-in list prices", () => {
  it("prices the current Sol and Luna base rates with their own source date", () => {
    expect(LIST_PRICES["gpt-6.1-sol"]).toMatchObject({ inputPerMillion: 2, cachedInputPerMillion: 0.1, outputPerMillion: 10, asOf: "2026-11-08" });
    expect(LIST_PRICES["gpt-6-luna"]).toMatchObject({ inputPerMillion: 0.1, cachedInputPerMillion: 0.01, outputPerMillion: 0.5, asOf: "2026-11-08" });
  });
  it("names an official source and the day it was read for every entry, with sane numbers", () => {
    expect(Object.keys(LIST_PRICES).length).toBeGreaterThan(20);
    for (const [model, entry] of Object.entries(LIST_PRICES)) {
      expect(model, "keys are lower-case").toBe(model.toLowerCase());
      expect(entry.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(OFFICIAL.some((prefix) => entry.source.startsWith(prefix)), `${model}: ${entry.source}`).toBe(true);
      for (const period of [entry, ...(entry.changes ?? [])]) {
        expect(period.inputPerMillion).toBeGreaterThan(0);
        expect(period.outputPerMillion).toBeGreaterThan(0);
        expect(period.cachedInputPerMillion ?? 0).toBeLessThanOrEqual(period.inputPerMillion);
      }
    }
  });

  it("prices every Claude model the home offers, the current 5.6 and 5.5 rows and the Opus 4.8, 4.7, 4.6 and Sonnet 4.6 rows included", () => {
    expect(listPriceFor("claude-opus-5-6")).toEqual({ inputPerMillion: 4, cachedInputPerMillion: 0.2, outputPerMillion: 20 });
    expect(listPriceFor("claude-sonnet-5-6")).toEqual({ inputPerMillion: 2, cachedInputPerMillion: 0.1, outputPerMillion: 10 });
    expect(listPriceFor("opus")).toEqual(listPriceFor("claude-opus-5-6"));
    expect(listPriceFor("sonnet")).toEqual(listPriceFor("claude-sonnet-5-6"));
    expect(listPriceFor("claude-opus-5-5")).toEqual({ inputPerMillion: 4, cachedInputPerMillion: 0.2, outputPerMillion: 20 });
    expect(listPriceFor("claude-sonnet-5-5")).toEqual({ inputPerMillion: 2, cachedInputPerMillion: 0.1, outputPerMillion: 10 });
    expect(listPriceFor("claude-fable-5-2")).toEqual({ inputPerMillion: 8, cachedInputPerMillion: 0.2, outputPerMillion: 40 });
    for (const model of ["claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6"]) {
      expect(listPriceFor(model)).toEqual({ inputPerMillion: 5, cachedInputPerMillion: 0.5, outputPerMillion: 25 });
    }
    expect(listPriceFor("claude-sonnet-4-6")).toEqual({ inputPerMillion: 3, cachedInputPerMillion: 0.3, outputPerMillion: 15 });
  });

  it("prices the Gemini Flash and Flash-Lite releases and Grok 4.3 from their pricing pages, with the announced Flash rise", () => {
    expect(listPriceFor("gemini-3.6-flash", new Date("2026-12-10T00:00:00Z"))).toEqual({ inputPerMillion: 0.75, cachedInputPerMillion: 0.075, outputPerMillion: 3.75 });
    expect(listPriceFor("gemini-3.6-flash", new Date("2027-01-01T00:00:00Z"))).toEqual({ inputPerMillion: 1.5, cachedInputPerMillion: 0.15, outputPerMillion: 7.5 });
    expect(listPriceFor("gemini-3.5-flash-lite")).toEqual({ inputPerMillion: 0.3, cachedInputPerMillion: 0.03, outputPerMillion: 2.5 });
    expect(listPriceFor("gemini-3.1-flash-lite")).toEqual({ inputPerMillion: 0.25, cachedInputPerMillion: 0.025, outputPerMillion: 1.5 });
    expect(listPriceFor("gemini-2.5-flash-lite")).toEqual({ inputPerMillion: 0.1, cachedInputPerMillion: 0.01, outputPerMillion: 0.4 });
    expect(listPriceFor("grok-4.3")).toEqual({ inputPerMillion: 1.25, cachedInputPerMillion: 0.2, outputPerMillion: 2.5 });
  });

  it("looks models up case-insensitively, through catalog aliases, and follows announced price changes", () => {
    expect(listPriceFor("MiniMax-M3")).toEqual({ inputPerMillion: 0.3, cachedInputPerMillion: 0.06, outputPerMillion: 1.2 });
    expect(listPriceFor("gpt-5.5")).toEqual({ inputPerMillion: 5, cachedInputPerMillion: 0.5, outputPerMillion: 30 });
    expect(listPriceFor("gemini-3.8-flash-high", new Date("2026-12-31T23:00:00Z"))?.inputPerMillion).toBe(0.75);
    expect(listPriceFor("gemini-3.8-flash", new Date("2027-01-01T00:00:00Z"))).toEqual({ inputPerMillion: 1.5, cachedInputPerMillion: 0.15, outputPerMillion: 7.5 });
  });

  it("leaves models without a published price unpriced rather than guessing from a sibling", () => {
    for (const model of ["gpt-5.3-codex-spark", "grok-4", "grok-4-fast", "grok-3-mini", "meta-llama/llama-3.3-70b-instruct", "kimi-code/k3", "claude-fake", ""]) {
      expect(listPriceFor(model), model).toBeNull();
    }
  });
});

describe("what the ledger books for a settled turn", () => {
  const codex = { driverKind: "codex", model: "gpt-5.5", input: 1_000_000, cachedInput: 400_000, output: 100_000 };
  const codexListCost = 0.6 * 5 + 0.4 * 0.5 + 0.1 * 30;

  it("keeps an engine's own cost as reported", () => {
    expect(ledgerCost({ ...codex, costUsd: 0.42 }, null)).toEqual({ costUsd: 0.42, costSource: "reported" });
    expect(ledgerCost({ ...codex, costUsd: 0 }, null)).toEqual({ costUsd: 0, costSource: "reported" });
  });

  it("estimates a turn that reported tokens but no price from the list", () => {
    const booked = ledgerCost({ ...codex, costUsd: null }, null);
    expect(booked.costSource).toBe("estimated");
    expect(booked.costUsd).toBeCloseTo(codexListCost, 9);
    expect(ledgerCost({ ...codex, costUsd: Number.NaN }, null).costUsd).toBeCloseTo(codexListCost, 9);
    expect(ledgerCost({ ...codex, costUsd: -1 }, null).costSource).toBe("estimated");
    expect(ledgerCost({ driverKind: "openaiCompat", model: "x-ai/grok-4.7", input: 1_000_000, output: 1_000_000, costUsd: null }, null).costUsd).toBeCloseTo(1.6 + 4.8, 9);
  });

  it("lets the operator's price for that model replace the list, and uses their default only for unlisted models", () => {
    const operator: PriceList = {
      "codex/gpt-5.5": { inputPerMillion: 1, outputPerMillion: 2 },
      "grok-4.7": { inputPerMillion: 3, outputPerMillion: 3 },
      default: { inputPerMillion: 10, outputPerMillion: 10 },
    };
    expect(ledgerCost({ ...codex, costUsd: null }, operator).costUsd).toBeCloseTo(1 * 1 + 0.1 * 2, 9);
    expect(estimatePriceFor({ driverKind: "grok", model: "grok-4.7" }, operator)).toEqual({ inputPerMillion: 3, outputPerMillion: 3 });
    expect(estimatePriceFor({ driverKind: "codex", model: "gpt-5.4" }, operator)?.inputPerMillion).toBe(2.5);
    expect(ledgerCost({ driverKind: "acp", model: "fake-model", input: 1_000_000, output: 0, costUsd: null }, operator)).toEqual({ costUsd: 10, costSource: "estimated" });
  });

  it("books an unpriced model as unpriced, not as free", () => {
    expect(ledgerCost({ driverKind: "grokAgent", model: "fake-model", input: 5000, output: 100, costUsd: null }, null)).toEqual({ costUsd: null });
    expect(ledgerCost({ driverKind: "codex", model: "gpt-5.3-codex-spark", input: 5000, output: 100, costUsd: undefined }, { "claude-sonnet-5": { inputPerMillion: 1, outputPerMillion: 1 } })).toEqual({ costUsd: null });
  });
});
