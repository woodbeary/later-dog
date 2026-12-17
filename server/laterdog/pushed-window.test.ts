import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { windowDir, windowFrom } from "./pushed-window.ts";

const made: string[] = [];
const serverDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "laterdog-pushed-window-"));
  made.push(dir);
  return dir;
};
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("the window a home serves", () => {
  it("is the one its release carries, beside the server", () => {
    const dir = serverDir();
    mkdirSync(join(dir, "window"));
    writeFileSync(join(dir, "window", "index.html"), "<!doctype html>");
    expect(windowDir(dir, "/app/dist")).toBe(join(dir, "window"));
    expect(windowFrom(dir, join(dir, "window"))).toBe("release");
  });

  it("is the image's when the server came without one", () => {
    const dir = serverDir();
    expect(windowDir(dir, "/app/dist")).toBe("/app/dist");
    expect(windowFrom(dir, "/app/dist")).toBe("image");
  });

  it("is the image's when the release's window folder has no page to open", () => {
    const dir = serverDir();
    mkdirSync(join(dir, "window", "assets"), { recursive: true });
    expect(windowDir(dir, "/app/dist")).toBe("/app/dist");
  });

  it("stays unset for a server that serves no window", () => {
    const dir = serverDir();
    expect(windowDir(dir, undefined)).toBeUndefined();
    expect(windowFrom(dir, null)).toBeNull();
  });
});
