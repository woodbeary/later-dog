import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { UnattendedMarks } from "./unattended-marks.ts";

const dirs: string[] = [];
const file = () => {
  const dir = mkdtempSync(join(tmpdir(), "laterdog-unattended-marks-"));
  dirs.push(dir);
  return join(dir, "unattended-marks.json");
};

afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("chats a webhook started", () => {
  it("stay marked after a restart and after any length of time, until cleared", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const path = file();
    const marks = new UnattendedMarks(path);
    marks.mark("updates");
    vi.setSystemTime(Date.now() + 7 * 24 * 60 * 60_000);
    const restarted = new UnattendedMarks(path);
    expect(restarted.has("updates")).toBe(true);
    expect(restarted.has("main")).toBe(false);
    restarted.clear("updates");
    expect(new UnattendedMarks(path).has("updates")).toBe(false);
  });

  it("starts empty from a file it cannot read", () => {
    const path = file();
    writeFileSync(path, "{not json");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(new UnattendedMarks(path).has("updates")).toBe(false);
  });
});
