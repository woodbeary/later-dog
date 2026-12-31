import { describe, expect, it } from "vitest";
import { claudeModelAnswered, claudeUsageLimit, codexUsageLimit, limitKindFromWords, parseResetWords, rejectedRateLimit, resetInstant } from "./usage-limit.ts";

const NOW = Date.parse("2026-10-07T18:30:00Z");
const IN_TWO_HOURS = Math.floor(NOW / 1000) + 2 * 3600;
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

const limitFrame = (text: string, info: Record<string, unknown> = { status: "rejected", rateLimitType: "five_hour", resetsAt: IN_TWO_HOURS }) => ({
  type: "assistant",
  message: { model: "<synthetic>", content: [{ type: "text", text }] },
  error: "rate_limit",
  is_api_error_message: true,
  api_error: "usage_limit_reached",
  api_error_params: { rate_limit_info: info },
});

describe("claudeModelAnswered", () => {
  it("counts a reply the model wrote, never a limit, an API error or a frame without a message", () => {
    expect(claudeModelAnswered({ message: { model: "claude-opus-5-5", content: [{ type: "text", text: "done" }] } })).toBe(true);
    expect(claudeModelAnswered({ message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } })).toBe(true);
    expect(claudeModelAnswered(limitFrame("You've hit your 5-hour limit · resets 5:20pm (America/Los_Angeles)"))).toBe(false);
    expect(claudeModelAnswered({ message: { model: "<synthetic>", content: [] } })).toBe(false);
    expect(claudeModelAnswered({ message: { model: "claude-opus-5-5", content: [] }, error: "unknown" })).toBe(false);
    expect(claudeModelAnswered({})).toBe(false);
  });
});

describe("parseResetWords", () => {
  it("reads a reset later today in the zone it names", () => {
    expect(parseResetWords("You've hit your session limit · resets 3pm (America/Los_Angeles)", NOW)).toBe("2026-10-07T22:00:00.000Z");
    expect(parseResetWords("resets 11:45pm (Europe/London)", NOW)).toBe("2026-10-07T22:45:00.000Z");
    expect(parseResetWords("You've hit your session limit · resets 3pm (America/Los_Angeles) · progress saved", NOW)).toBe("2026-10-07T22:00:00.000Z");
  });

  it("moves a time already past to the next day", () => {
    expect(parseResetWords("resets 9am (America/Los_Angeles)", NOW)).toBe("2026-10-08T16:00:00.000Z");
  });

  it("reads a dated reset, across a daylight-saving change too", () => {
    expect(parseResetWords("You've hit your weekly limit · resets Oct 9, 5pm (America/Los_Angeles)", NOW)).toBe("2026-10-10T00:00:00.000Z");
    expect(parseResetWords("resets Nov 2, 9am (America/New_York)", Date.parse("2026-10-31T20:00:00Z"))).toBe("2026-11-02T14:00:00.000Z");
    expect(parseResetWords("resets Jan 2, 5pm (UTC)", Date.parse("2026-12-30T12:00:00Z"))).toBe("2027-01-02T17:00:00.000Z");
  });

  it("falls back to this machine's zone for a missing or unknown one, and refuses what is not a time", () => {
    for (const words of ["resets 3pm", "resets 3pm (Mars/Olympus_Mons)"]) {
      const at = Date.parse(parseResetWords(words, NOW)!);
      expect(at).toBeGreaterThan(NOW);
      expect(at - NOW).toBeLessThanOrEqual(24 * 3600 * 1000);
    }
    expect(parseResetWords("resets 13pm (UTC)", NOW)).toBeUndefined();
    expect(parseResetWords("resets soon", NOW)).toBeUndefined();
    expect(parseResetWords("You've hit your session limit", NOW)).toBeUndefined();
  });

  it("uses the caller's default zone for a missing or invalid zone, while an explicit valid zone still wins", () => {
    const at = Date.parse("2026-12-31T20:25:52.713Z");
    expect(parseResetWords("or try again at 9:31 PM.", at, "UTC")).toBe("2026-12-31T21:31:00.000Z");
    expect(parseResetWords("or try again at 9:31 PM.", at, "America/Los_Angeles")).toBe("2027-01-01T05:31:00.000Z");
    expect(parseResetWords("or try again at 9:31 PM (America/Los_Angeles).", at, "UTC")).toBe("2027-01-01T05:31:00.000Z");
    expect(parseResetWords("or try again at 9:31 PM (Mars/Olympus_Mons).", at, "UTC")).toBe("2026-12-31T21:31:00.000Z");
  });
});

describe("resetInstant", () => {
  it("takes epoch seconds, milliseconds and ISO times, and only plausible resets", () => {
    expect(resetInstant(IN_TWO_HOURS, NOW)).toBe(iso(IN_TWO_HOURS));
    expect(resetInstant(IN_TWO_HOURS * 1000, NOW)).toBe(iso(IN_TWO_HOURS));
    expect(resetInstant(String(IN_TWO_HOURS), NOW)).toBe(iso(IN_TWO_HOURS));
    expect(resetInstant("2026-10-07T22:00:00Z", NOW)).toBe("2026-10-07T22:00:00.000Z");
    expect(resetInstant(Math.floor(NOW / 1000) - 3600, NOW)).toBeUndefined();
    expect(resetInstant(Math.floor(NOW / 1000) + 90 * 86400, NOW)).toBeUndefined();
    expect(resetInstant("not a time", NOW)).toBeUndefined();
    expect(resetInstant(undefined, NOW)).toBeUndefined();
  });
});

describe("rejectedRateLimit", () => {
  it("is only a rejection, read as the limit a person knows", () => {
    expect(rejectedRateLimit({ status: "allowed", resetsAt: IN_TWO_HOURS }, NOW)).toBeNull();
    expect(rejectedRateLimit({ status: "allowed_warning", rateLimitType: "seven_day" }, NOW)).toBeNull();
    expect(rejectedRateLimit(undefined, NOW)).toBeNull();
    expect(rejectedRateLimit({ status: "rejected", rateLimitType: "five_hour", resetsAt: IN_TWO_HOURS }, NOW))
      .toEqual({ resetsAt: iso(IN_TWO_HOURS), kind: "session" });
    expect(rejectedRateLimit({ status: "rejected", rateLimitType: "seven_day_opus" }, NOW)).toEqual({ kind: "opus" });
    expect(rejectedRateLimit({ status: "rejected", rateLimitType: "seven_day_sonnet" }, NOW)).toEqual({ kind: "sonnet" });
  });
});

describe("claudeUsageLimit", () => {
  it("reads the 2.1.x frame: the reset from rate_limit_info, the limit from rateLimitType", () => {
    const text = "You've hit your session limit · resets 3pm (America/Los_Angeles)";
    expect(claudeUsageLimit(limitFrame(text), text, NOW)).toEqual({ resetsAt: iso(IN_TWO_HOURS), kind: "session" });
  });

  it("reads the words when the frame carries no structure", () => {
    const weekly = "You've hit your weekly limit · resets Oct 9, 5pm (America/Los_Angeles)";
    expect(claudeUsageLimit({ error: "unknown", is_api_error_message: true }, weekly, NOW))
      .toEqual({ resetsAt: "2026-10-10T00:00:00.000Z", kind: "weekly" });
    const opus = "You've hit your Opus limit · resets 3pm (America/Los_Angeles)";
    expect(claudeUsageLimit({ is_api_error_message: true }, opus, NOW)).toEqual({ resetsAt: "2026-10-07T22:00:00.000Z", kind: "opus" });
    const fable = "You've reached your Fable limit. Switch to another model to continue.";
    expect(claudeUsageLimit({ is_api_error_message: true }, fable, NOW)).toEqual({ kind: "fable" });
    const legacy = `Claude AI usage limit reached|${IN_TWO_HOURS}`;
    expect(claudeUsageLimit({ error: "rate_limit", is_api_error_message: true }, legacy, NOW)).toEqual({ resetsAt: iso(IN_TWO_HOURS) });
  });

  it("reads a model that needs usage credits as that one model's limit, whatever its words, when the response named no limit", () => {
    const credits = (text: string, info: Record<string, unknown> = { status: "rejected", isUsingOverage: false }) => claudeUsageLimit(
      { is_api_error_message: true, error: "rate_limit", api_error: "model_requires_usage_credits", api_error_params: { rate_limit_info: info } }, text, NOW);
    expect(credits("Fable requires usage credits. Switch to another model to continue.", { status: "rejected", isUsingOverage: false, resetsAt: IN_TWO_HOURS }))
      .toEqual({ resetsAt: iso(IN_TWO_HOURS), kind: "model_credits" });
    expect(credits("You're out of usage credits. Switch to another model to continue.")).toEqual({ kind: "model_credits" });
    expect(credits("You've hit your monthly spend limit. Switch to another model to continue.")).toEqual({ kind: "model_credits" });
    expect(credits("You've reached your Fable limit.", { status: "rejected", isUsingOverage: false, rateLimitType: "seven_day_overage_included" }))
      .toEqual({ kind: "seven_day_overage_included" });
  });

  it("fills a reset the error frame leaves out from the turn's rejected rate_limit_event", () => {
    const frame = limitFrame("You've hit your session limit", { status: "rejected" });
    expect(claudeUsageLimit(frame, "You've hit your session limit", NOW, { resetsAt: iso(IN_TWO_HOURS), kind: "session" }))
      .toEqual({ resetsAt: iso(IN_TWO_HOURS), kind: "session" });
    expect(claudeUsageLimit(frame, "You've hit your session limit", NOW)).toEqual({ kind: "session" });
  });

  it("is never a model reply, nor a passing rate limit the CLI retries itself", () => {
    const words = "You've hit your session limit · resets 3pm (America/Los_Angeles)";
    expect(claudeUsageLimit({}, words, NOW)).toBeNull();
    expect(claudeUsageLimit({ type: "assistant", message: { content: [{ type: "text", text: words }] } }, words, NOW)).toBeNull();
    expect(claudeUsageLimit({ error: "rate_limit", is_api_error_message: true }, "API Error: 429 rate_limit_error · Please try again", NOW)).toBeNull();
    expect(claudeUsageLimit({ error: "unknown", is_api_error_message: true }, "API Error: 529 Overloaded", NOW)).toBeNull();
  });

  it("names the limit from its words", () => {
    expect(limitKindFromWords("You've hit your Sonnet limit")).toBe("sonnet");
    expect(limitKindFromWords("You've reached your 5-hour limit")).toBe("session");
    expect(limitKindFromWords("You've hit your limit")).toBeUndefined();
  });
});

describe("codexUsageLimit", () => {
  const sentence = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 3:05 PM.";
  const IN_A_WEEK = Math.floor(NOW / 1000) + 6 * 86_400;

  it("takes the reset from the full window that resets last, and names it", () => {
    const windows = {
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: IN_TWO_HOURS },
      secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: IN_A_WEEK },
    };
    expect(codexUsageLimit({ message: sentence, codexErrorInfo: "usageLimitExceeded" }, windows, NOW)).toEqual({ resetsAt: iso(IN_A_WEEK), kind: "weekly" });
    expect(codexUsageLimit({ message: sentence, codexErrorInfo: "usageLimitExceeded" },
      { primary: windows.primary, secondary: { ...windows.secondary, usedPercent: 40 } }, NOW)).toEqual({ resetsAt: iso(IN_TWO_HOURS), kind: "session" });
  });

  it("reads Codex's own words when no window is full or reported", () => {
    const at = codexUsageLimit({ message: sentence, codexErrorInfo: "usageLimitExceeded" }, undefined, NOW);
    expect(at?.resetsAt).toBe(parseResetWords("resets 3:05 pm", NOW));
    expect(codexUsageLimit({ message: "You've hit your usage limit. Try again on Oct 9th, 2026 5:00 PM (America/Los_Angeles)." }, undefined, NOW))
      .toEqual({ resetsAt: "2026-10-10T00:00:00.000Z" });
    expect(codexUsageLimit({ message: "You've hit your usage limit. Try again in 2 days 3 hours 5 minutes." }, undefined, NOW))
      .toEqual({ resetsAt: new Date(NOW + (2 * 24 * 60 + 3 * 60 + 5) * 60_000).toISOString() });
    expect(codexUsageLimit({ message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" }, undefined, NOW)).toEqual({});
  });

  it("parses Codex's curly-apostrophe message in the Codex process's timezone and matches a near-full window at that reset", () => {
    const at = Date.parse("2026-12-31T20:25:52.713Z");
    const curly = "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 9:31 PM.";
    expect(codexUsageLimit({ message: curly }, undefined, at, "UTC")).toEqual({ resetsAt: "2026-12-31T21:31:00.000Z" });
    const nearFull = {
      primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: Date.parse("2026-12-31T21:31:46.000Z") / 1000 },
      secondary: { usedPercent: 54, windowDurationMins: 10_080, resetsAt: Date.parse("2027-01-07T01:28:55.000Z") / 1000 },
    };
    expect(codexUsageLimit({ message: curly, codexErrorInfo: "usageLimitExceeded" }, nearFull, at, "UTC")).toEqual({
      resetsAt: "2026-12-31T21:31:46.000Z",
      kind: "session",
    });
    const notFull = {
      primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: Date.parse("2026-12-31T21:31:46.000Z") / 1000 },
      secondary: { usedPercent: 54, windowDurationMins: 10_080, resetsAt: Date.parse("2027-01-07T01:28:55.000Z") / 1000 },
    };
    expect(codexUsageLimit({ message: curly, codexErrorInfo: "usageLimitExceeded" }, notFull, at, "UTC")).toEqual({
      resetsAt: "2026-12-31T21:31:00.000Z",
    });
  });

  it("knows the ChatGPT plan's code, and nothing that is not a reached limit", () => {
    expect(codexUsageLimit({ message: "subscription_sharing_usage_limit_exceeded" }, undefined, NOW)).toEqual({});
    expect(codexUsageLimit({ message: "Rate limit reached for requests", codexErrorInfo: "rateLimitExceeded" }, undefined, NOW)).toBeNull();
    expect(codexUsageLimit({ message: "stream disconnected", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } } }, undefined, NOW)).toBeNull();
    expect(codexUsageLimit({ message: undefined, codexErrorInfo: null }, undefined, NOW)).toBeNull();
  });
});
