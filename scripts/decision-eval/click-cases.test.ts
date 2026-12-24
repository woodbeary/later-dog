import { spawnSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";

import {
  CLICK_CHANGED_CASES, CLICK_CHANGED_GROUP, clickDecisionCalls, measureClickCases, scoreRule, scoreWithModel, unclear, type MeasuredCase,
} from "./click-cases.ts";
import type { Receipt } from "./score.ts";

const python = (spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout ?? "").trim();
const RULE_MISSES = ["hover-highlight", "focus-ring", "checkbox-toggled", "digit-in-a-price"];

describe.skipIf(!python)("the labelled click cases against the plain rule", () => {
  let measured: MeasuredCase[] = [];
  beforeAll(() => { measured = measureClickCases(python); }, 90_000);

  it("names each case once, with both answers among them", () => {
    expect(new Set(CLICK_CHANGED_CASES.map((item) => item.id)).size).toBe(CLICK_CHANGED_CASES.length);
    expect(new Set(CLICK_CHANGED_CASES.map((item) => item.changed))).toEqual(new Set([true, false]));
    expect(measured.map((item) => item.id)).toEqual(CLICK_CHANGED_CASES.map((item) => item.id));
  });

  it("scores the rule, keeping the cases it gets wrong in view", () => {
    expect(scoreRule(measured)).toEqual({ right: CLICK_CHANGED_CASES.length - RULE_MISSES.length, of: CLICK_CHANGED_CASES.length, wrong: RULE_MISSES });
  });

  it("asks a model only about the unclear cases, and lets the rule stand where it gave no answer", () => {
    const calls = clickDecisionCalls(measured, ["clef-flash"]);
    expect(calls.map((call) => call.item)).toEqual(measured.filter(unclear).map((item) => item.id));
    expect(calls.map((call) => call.item)).not.toContain("untouched");
    expect(calls.map((call) => call.item)).not.toContain("window-closed");
    const answer = (item: string, p: number): Receipt => ({ id: item, group: CLICK_CHANGED_GROUP, model: "clef-flash", item, target: "made-up", at: "", latencyMs: 1, ok: true, result: { answers: { answer: { type: "noul", noul: p } } } });
    expect(scoreWithModel(measured, [], "clef-flash")).toMatchObject({ right: scoreRule(measured).right, answered: 0, asked: calls.length });
    expect(scoreWithModel(measured, [answer("checkbox-toggled", 0.9), answer("window-closed", 0.1)], "clef-flash")).toMatchObject({
      right: scoreRule(measured).right + 1, answered: 1, wrong: RULE_MISSES.filter((id) => id !== "checkbox-toggled"),
    });
  });
});
