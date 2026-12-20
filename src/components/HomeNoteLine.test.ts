import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HomeNoteLine } from "./HomeNoteLine";

describe("the line a chat shows for a note later.dog left the dog", () => {
  it("shows the short title, never the longer text written for the dog", () => {
    const html = renderToStaticMarkup(createElement(HomeNoteLine, { title: "This dog's cloud computer went back to its copy saved 2026-12-17 20:47 UTC" }));
    expect(html).toContain("data-home-note-row");
    expect(html).toContain("This dog&#x27;s cloud computer went back to its copy saved 2026-12-17 20:47 UTC");
    expect(html).not.toContain("check what is on the computer");
  });
});
