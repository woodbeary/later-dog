import { describe, expect, it } from "vitest";
import { entryOf, windowEntry } from "./window-entry.ts";

const page = (script: string) => `<!doctype html><html><head><link rel="stylesheet" href="/assets/index-a.css">${script}</head><body><div id="root"></div></body></html>`;

describe("the window code a server serves", () => {
  it("is named by the page's own script", () => {
    expect(entryOf(page('<script type="module" crossorigin src="/assets/index-CZFHie6S.js"></script>'))).toBe("/assets/index-CZFHie6S.js");
    expect(entryOf(page('<script src="/assets/index-B.js" type="module"></script>'))).toBe("/assets/index-B.js");
  });

  it("is unknown for a page served from source, or with no script of its own", () => {
    expect(entryOf(page('<script type="module" src="/src/main.tsx"></script>'))).toBeNull();
    expect(entryOf(page('<script src="/assets/legacy.js"></script>'))).toBeNull();
    expect(entryOf(page(""))).toBeNull();
  });

  it("is read from the folder the server serves, and unknown when that folder has no page", () => {
    const read = (path: string) => {
      if (path !== "/app/dist/index.html") throw new Error("ENOENT");
      return page('<script type="module" src="/assets/index-A.js"></script>');
    };
    expect(windowEntry("/app/dist", read)).toBe("/assets/index-A.js");
    expect(windowEntry("/elsewhere", read)).toBeNull();
    expect(windowEntry(null, read)).toBeNull();
  });
});
