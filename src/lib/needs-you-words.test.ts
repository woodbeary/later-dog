import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import { needsYouWordsKey } from "./needs-you-words";

describe("needsYouWordsKey", () => {
  it("says who waits, then Answered or Closed once settled", () => {
    const words = (status: Parameters<typeof needsYouWordsKey>[0]) => en[needsYouWordsKey(status)].replace("{name}", "Kennel").replace("{label}", "Sign in to Cloudflare");
    expect(words("waiting")).toBe("Kennel needs you: Sign in to Cloudflare");
    expect(words("answered")).toBe("Kennel: Sign in to Cloudflare · Answered");
    expect(words("dismissed")).toBe("Kennel: Sign in to Cloudflare · Closed");
  });
});
