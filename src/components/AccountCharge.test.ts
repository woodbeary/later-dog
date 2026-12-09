// @vitest-environment happy-dom
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { backAt, rechargeProgress, RechargeLine, recharging, RestCharge, restNeedsSignIn, restSummary, SignInMark, SleepingDog, usageLeft } from "./AccountCharge";
import { AccountCharge, AccountChargeColumns } from "./AccountBattery";

const NOW = Date.UTC(2026, 9, 9, 12);
const HOUR = 3_600_000;
const at = (ms: number) => new Date(NOW + ms).toISOString();
const mount = (element: ReactElement) => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(element);
  return host;
};

describe("how far a resting account has recharged", () => {
  it("runs from when it ran out to when it is back, and stays between empty and full", () => {
    expect(rechargeProgress({ since: at(-HOUR), until: at(HOUR) }, NOW)).toBe(0.5);
    expect(rechargeProgress({ since: at(-HOUR), until: at(3 * HOUR) }, NOW)).toBe(0.25);
    expect(rechargeProgress({ since: at(HOUR), until: at(2 * HOUR) }, NOW)).toBe(0);
    expect(rechargeProgress({ since: at(-2 * HOUR), until: at(-HOUR) }, NOW)).toBe(1);
  });

  it("does not calculate progress from an estimated reset", () => {
    expect(rechargeProgress({ since: at(-HOUR), until: at(HOUR), estimated: true }, NOW)).toBeNull();
    const host = mount(createElement(RestCharge, { rest: { since: at(-HOUR), until: at(HOUR), estimated: true }, now: NOW }));
    const progress = host.querySelector("[data-recharge]")!;
    expect(progress.getAttribute("data-recharge")).toBe("unknown");
    expect(progress.hasAttribute("aria-valuenow")).toBe(false);
  });

  it("does not guess without a start, or with a start that is not before the end", () => {
    expect(rechargeProgress({ until: at(HOUR) }, NOW)).toBeNull();
    expect(rechargeProgress({ since: at(HOUR), until: at(HOUR) }, NOW)).toBeNull();
    expect(rechargeProgress({ since: "soon", until: at(HOUR) }, NOW)).toBeNull();
    expect(rechargeProgress({ since: at(-HOUR), until: "later" }, NOW)).toBeNull();
  });
});

describe("what an account has left", () => {
  it("is whatever it has not used, in whole percent, never below empty or above full", () => {
    expect(usageLeft(62)).toBe(38);
    expect(usageLeft(0)).toBe(100);
    expect(usageLeft(99.6)).toBe(0);
    expect(usageLeft(130)).toBe(0);
    expect(usageLeft(-5)).toBe(100);
  });
});

describe("when a resting account is back", () => {
  it("names the reset time and how long until it, and only roughly when the reset is estimated", () => {
    const rest = { until: at(HOUR + 15 * 60_000) };
    expect(backAt(rest, NOW)).toMatch(/^Back at (\w{3} \d{1,2}, )?\d{1,2}:\d{2}/);
    expect(restSummary(rest, NOW)).toMatch(/^Back at [^·]+ · in 1h 15m$/);
    const rough = { ...rest, estimated: true };
    expect(backAt(rough, NOW)).toBe("Recharging");
    expect(restSummary(rough, NOW)).toBe(backAt(rough, NOW));
  });

  it("gives the day when the account is back after today", () => {
    expect(backAt({ until: at(3 * 24 * HOUR) }, NOW)).toMatch(/^Back at \w{3} \d{1,2}, \d{1,2}:\d{2}/);
  });
});

describe("the recharge line", () => {
  it("fills as far as the account has recharged and says so to a screen reader", () => {
    const line = mount(createElement(RechargeLine, { progress: 0.42 })).firstElementChild!;
    expect(line.getAttribute("role")).toBe("progressbar");
    expect(line.getAttribute("aria-label")).toBe("Recharging");
    expect(line.getAttribute("aria-valuenow")).toBe("42");
    expect(line.getAttribute("aria-valuetext")).toBe("42% recharged");
    expect(line.getAttribute("data-recharge")).toBe("42");
    expect(line.querySelector<HTMLElement>(".recharge-fill")!.style.transform).toBe("scaleX(0.42)");
  });

  it("shows a faint full line with no reading when it cannot tell how far along it is", () => {
    const line = mount(createElement(RechargeLine, { progress: null })).firstElementChild!;
    expect(line.getAttribute("data-recharge")).toBe("unknown");
    expect(line.hasAttribute("aria-valuenow")).toBe(false);
    expect(line.hasAttribute("aria-valuetext")).toBe(false);
    const fill = line.querySelector<HTMLElement>(".recharge-fill")!;
    expect(fill.className).toContain("opacity-40");
    expect(fill.style.transform).toBe("scaleX(1)");
  });
});

describe("the sleeping dog", () => {
  it("is decoration only: hidden from screen readers, with its z's drawn rather than written", () => {
    const dog = mount(createElement(SleepingDog, { size: 20 })).firstElementChild as HTMLElement;
    expect(dog.getAttribute("aria-hidden")).toBe("true");
    expect(dog.className).toContain("dog-snooze");
    expect(dog.style.width).toBe("20px");
    expect(dog.textContent).toBe("");
  });
});

describe("the sign-in key", () => {
  it("draws the key at the size its place asks for, in the tone it is given, and grey and small by default", () => {
    const composer = mount(createElement(SignInMark, { size: 20, glyph: 18, className: "text-ink" })).firstElementChild!;
    expect(composer.querySelector("svg")!.getAttribute("width")).toBe("18");
    expect(composer.getAttribute("class")).toMatch(/(^|\s)text-ink(\s|$)/);
    expect(composer.getAttribute("class")).not.toContain("text-ink-secondary");
    const quiet = mount(createElement(SignInMark, { size: 20 })).firstElementChild!;
    expect(quiet.querySelector("svg")!.getAttribute("width")).toBe("14");
    expect(quiet.getAttribute("class")).toContain("text-ink-secondary");
  });
});

describe("a resting account", () => {
  it("sleeps beside a line that recharges until it is back", () => {
    const host = mount(createElement(RestCharge, { rest: { since: at(-HOUR), until: at(HOUR) }, now: NOW }));
    expect(host.querySelector("[data-sleeping-dog]")).not.toBeNull();
    expect(host.querySelector("[data-recharge]")!.getAttribute("data-recharge")).toBe("50");
    expect(host.textContent).toMatch(/^RechargingBack at [^·]+ · in 1h$/);
  });

  it("gives the time it is back a line of its own that wraps between whole parts and never cuts them off", () => {
    const host = mount(createElement(RestCharge, { rest: { since: at(-HOUR), until: at(HOUR + 2 * 60_000) }, now: NOW }));
    const until = host.querySelector("[data-rest-until]")!;
    expect(until.textContent).toMatch(/^Back at [^·]+ · in 1h 2m$/);
    expect([...until.children].map(part => [part.getAttribute("class"), part.textContent])).toEqual([["inline-block", expect.stringMatching(/^Back at /)], ["inline-block", "· in 1h 2m"]]);
    const title = host.querySelector("[data-recharge]")!.parentElement!;
    expect(title.textContent).toBe("Recharging");
    for (const node of [until, ...until.querySelectorAll("*"), title, title.firstElementChild!]) {
      expect(node.getAttribute("class") ?? "").not.toMatch(/\b(truncate|whitespace-nowrap|overflow-hidden|text-ellipsis|line-clamp-\d)\b/);
    }
  });

  it("names no time when the reset is only an estimate", () => {
    const host = mount(createElement(RestCharge, { rest: { since: at(-HOUR), until: at(HOUR), estimated: true }, now: NOW }));
    expect(host.querySelector("[data-rest-until]")).toBeNull();
    expect(host.textContent).toBe("Recharging");
  });
});

describe("an account set aside because its sign-in stopped working", () => {
  const usage = { since: at(-HOUR), until: at(HOUR), why: "usage" };
  const failed = { since: at(-HOUR), until: at(HOUR / 2), why: "signInFailed" };
  const signedOut = { since: at(-HOUR), until: at(30 * 24 * HOUR), why: "signedOut" };

  it("says it needs signing in instead of when it is back", () => {
    expect(backAt(failed, NOW)).toBe("Needs signing in");
    expect(backAt(signedOut, NOW)).toBe("Needs signing in");
    expect(backAt(usage, NOW)).toMatch(/^Back at /);
  });

  it("tells when the home tries a failed sign-in again, and gives no time once the account is signed out", () => {
    expect(restSummary(failed, NOW)).toMatch(/^Needs signing in · Tries again at \d{1,2}:\d{2}/);
    expect(restSummary(signedOut, NOW)).toBe("Needs signing in");
  });

  it("never recharges: no progress, no sleeping dog, no battery", () => {
    expect(rechargeProgress(failed, NOW)).toBeNull();
    expect(recharging(failed)).toBe(false);
    expect(recharging(usage)).toBe(true);
    const card = mount(createElement(RestCharge, { rest: failed, now: NOW }));
    expect(card.querySelector("[data-rest-sign-in] [data-sign-in-mark]")).not.toBeNull();
    expect(card.querySelector("[data-sleeping-dog]")).toBeNull();
    expect(card.querySelector("[data-recharge]")).toBeNull();
    expect(card.textContent).toMatch(/^Needs signing inTries again at /);
    expect(mount(createElement(RestCharge, { rest: signedOut, now: NOW })).textContent).toBe("Needs signing in");
    const column = mount(createElement(AccountCharge, { rest: signedOut, now: NOW, used: 40 }));
    expect(column.textContent).toBe("Needs signing in");
    expect(column.querySelector("[data-battery]")).toBeNull();
    const columns = mount(createElement(AccountChargeColumns, { rest: failed, now: NOW, used: 40 }));
    expect(columns.textContent).toBe("");
    expect(columns.querySelector("[data-battery]")).toBeNull();
  });

  it("reads a home from before the reason was sent: a sign-in rest by its kind, any other rest as usage", () => {
    expect(restNeedsSignIn({ until: at(HOUR), kind: "setup" })).toBe(true);
    expect(backAt({ until: at(HOUR), kind: "setup" }, NOW)).toBe("Needs signing in");
    expect(restNeedsSignIn({ until: at(HOUR) })).toBe(false);
    expect(restNeedsSignIn({ until: at(HOUR), kind: "rate_limit" })).toBe(false);
    expect(backAt({ until: at(HOUR), kind: "rate_limit" }, NOW)).toMatch(/^Back at /);
    expect(restNeedsSignIn({ until: at(HOUR), why: "somethingNew" })).toBe(false);
  });
});
