import { describe, expect, it } from "vitest";

import { markScale, shownSiteIcon, siteHost, siteIconQuery } from "./site-icon";

describe("site icons on cards", () => {
  it("reads a host from a link or a bare host", () => {
    expect(siteHost("https://www.GitHub.com/login/device")).toBe("github.com");
    expect(siteHost("console.x.ai/team/keys")).toBe("console.x.ai");
    expect(siteHost("")).toBeNull();
    expect(siteHost("localhost")).toBeNull();
    expect(siteHost("not a host")).toBeNull();
  });

  it("asks the home by host or by app", () => {
    expect(siteIconQuery({ host: "https://platform.openai.com/api-keys" })).toBe("host=platform.openai.com");
    expect(siteIconQuery({ app: "GoogleCalendar" })).toBe("app=googlecalendar");
    expect(siteIconQuery({ app: " " })).toBeNull();
    expect(siteIconQuery(null)).toBeNull();
  });

  it("shows only pictures the home sent as data", () => {
    expect(shownSiteIcon({ src: "data:image/png;base64,AAAA", kind: "full", size: 180 })).toEqual({ src: "data:image/png;base64,AAAA", kind: "full", size: 180 });
    expect(shownSiteIcon({ src: "https://elsewhere.com/x.png", kind: "full", size: 180 })).toBeNull();
    expect(shownSiteIcon({ src: "data:image/png;base64,AAAA", kind: "banner", size: 180 })).toBeNull();
    expect(shownSiteIcon(null)).toBeNull();
  });

  it("draws a small favicon smaller so it stays sharp", () => {
    expect(markScale({ size: 32 })).toBe(0.5);
    expect(markScale({ size: 256 })).toBe(0.62);
  });
});
