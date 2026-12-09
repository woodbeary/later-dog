import { describe, expect, it } from "vitest";
import { previewTarget } from "./link-preview-target.ts";

describe("link preview targets", () => {
  it("only reads plain https addresses on public names", () => {
    expect(previewTarget("https://bluebottlecoffee.com/cafes#oakland")?.toString()).toBe("https://bluebottlecoffee.com/cafes");
    expect(previewTarget("https://example.com:443/menu")?.toString()).toBe("https://example.com/menu");
    for (const bad of ["http://example.com", "https://user:pw@example.com", "https://example.com:8443/", "https://127.0.0.1/", "https://[::1]/",
      "https://localhost/", "https://email.internal/", "https://printer.local/", "https://intranet/", "javascript:alert(1)", "not a url"]) {
      expect(previewTarget(bad), bad).toBeNull();
    }
  });

  it("refuses an address however it is written, since a browser and the home both spell it out first", () => {
    for (const address of ["https://0x7f.1/", "https://2130706433/", "https://10.0.0.8/menu", "https://[::ffff:10.0.0.8]/", "https://[2606:4700::1111]/"]) {
      expect(previewTarget(address), address).toBeNull();
    }
    expect(previewTarget("https://1.example/")?.hostname).toBe("1.example");
  });
});
