import { describe, expect, it } from "vitest";
import type { DecisionRow } from "../decision-log.ts";
import { cardKind, cardReportText, countCards } from "./card-count.ts";

const row = (at: string, source: DecisionRow["source"], extra: Partial<DecisionRow> = {}): DecisionRow => ({
  at, threadId: "t", decision: "card-shown", source, botId: "b1", botName: "Olive", ...extra,
});

describe("counting the cards a home showed", () => {
  it("names each card by what asked", () => {
    expect(cardKind({ source: "question" })).toBe("question");
    expect(cardKind({ source: "always-asks", rule: "pays" })).toBe("always-ask:pays");
    expect(cardKind({ source: "owner-guard" })).toBe("owner-guard");
    expect(cardKind({ source: "outbound" })).toBe("send-for-you");
    expect(cardKind({ source: "profile" })).toBe("review");
    expect(cardKind({ source: "mac" })).toBe("mac");
    expect(cardKind({ source: "no-grant" })).toBe("engine-permission");
    expect(cardKind({ source: "native-approval" })).toBe("engine-permission");
  });

  it("counts shown cards per local day, by kind and by dog, and leaves out decisions made without a card", () => {
    const report = countCards([
      row("2026-11-24T07:30:00.000Z", "always-asks", { rule: "push-skips-checks" }),
      row("2026-11-24T09:00:00.000Z", "always-asks", { rule: "pays" }),
      row("2026-11-24T09:30:00.000Z", "question", { botId: "b2", botName: "Rex" }),
      row("2026-11-24T10:00:00.000Z", "owner-auto", { decision: "auto-approved" }),
      row("2026-11-24T11:00:00.000Z", "user", { decision: "user-approved" }),
    ], { timeZone: "America/Los_Angeles", modes: new Map([["b1", "full"]]) });
    expect(report.rows).toBe(5);
    expect(report.cards).toBe(3);
    expect(report.keptUnderFull).toBe(1);
    expect(report.days.map((day) => [day.day, day.cards])).toEqual([["2026-11-23", 1], ["2026-11-24", 2]]);
    expect(report.byKind).toEqual({ "always-ask:push-skips-checks": 1, "always-ask:pays": 1, question: 1 });
    expect(report.byDog).toEqual([{ dog: "Olive", cards: 2, mode: "full" }, { dog: "Rex", cards: 1 }]);
    expect(cardReportText(report)).toContain("2026-11-24     2");
  });

  it("reports an empty log plainly", () => {
    const report = countCards([]);
    expect(report).toMatchObject({ rows: 0, cards: 0, from: null, to: null, days: [] });
    expect(cardReportText(report)).toContain("Cards shown 0");
  });
});
