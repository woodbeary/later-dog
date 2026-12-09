import { describe, expect, it } from "vitest";
import { previewLinks as homeRule } from "../../shared/link-previews";
import { linkHost, previewLinks } from "./link-previews";

describe("links worth a preview", () => {
  it("are the ones the home picks, by the same rule", () => {
    expect(previewLinks).toBe(homeRule);
  });

  it("names a link by its host", () => {
    expect(linkHost("https://www.tartine.com/menu")).toBe("tartine.com");
  });
});
