import { readContainerFile as read } from "./container-file";
import { describe, expect, it } from "vitest";

const childProcessModule = "node:child_process";
const urlModule = "node:url";
const { spawnSync } = await import(childProcessModule);
const { fileURLToPath } = await import(urlModule);

const FLAGS: string = fileURLToPath(new URL("../container/chromium-flags", (import.meta as ImportMeta & { url: string }).url));
const flagsFor = (...args: string[]) =>
  spawnSync("sh", ["-c", `CHROMIUM_FLAGS=""; . "$0"; printf %s "$CHROMIUM_FLAGS"`, FLAGS, ...args], { encoding: "utf8" }).stdout;

const chromiumInstallStep = (dockerfile: string) =>
  dockerfile.split(/\n(?=RUN |COPY |FROM |ENV |EXPOSE |ENTRYPOINT )/).find((step) => /\bchromium\b/.test(step) && step.startsWith("RUN ")) ?? "";

describe("the computer's Chromium launcher", () => {
  it("drops Debian's /dev/shm size check, whose unquoted test breaks under dash on a computer with /dev/shm mounted twice", () => {
    expect(chromiumInstallStep(read("../container/Dockerfile"))).toContain("rm /etc/chromium.d/dev-shm");
  });

  it("still keeps Chromium's shared memory out of the small /dev/shm, which is all that check did", () => {
    expect(read("../container/chromium-flags")).toMatch(/^export CHROMIUM_FLAGS="\$CHROMIUM_FLAGS [^"\n]*--disable-dev-shm-usage[ "]/m);
    expect(read("../container/Dockerfile")).toContain("COPY chromium-flags /etc/chromium.d/laterdog");
  });

  it("lets a headless Chromium a dog starts from a shell finish and exit, so session restore and the shared debugging port are for the windowed browser only", () => {
    const windowed = flagsFor("https://example.com");
    expect(windowed).toContain("--restore-last-session");
    expect(windowed).toContain("--remote-debugging-port=9339");
    for (const headless of [flagsFor("--headless=new", "--dump-dom", "https://example.com"), flagsFor("--headless", "--screenshot")]) {
      expect(headless).toContain("--disable-dev-shm-usage");
      expect(headless).not.toContain("--restore-last-session");
      expect(headless).not.toContain("--remote-debugging-port");
    }
  });
});
