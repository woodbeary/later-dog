import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DETACHED_JOB_PROBE, detachedJobStart, detachedJobState, shellQuote } from "../src/detached-jobs";

const settle = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
};

describe("detached jobs", () => {
  it("starts a job the sleep probe recognises: an 8-hex lock held on descriptor 9 in runs/.logs, its group and its exit", async () => {
    const lockPattern = /re\.fullmatch\(r"\[0-9a-f\]\{8\}\\\.lock"/;
    expect(DETACHED_JOB_PROBE).toMatch(lockPattern);
    expect(DETACHED_JOB_PROBE).toContain('Path("/home/dog/runs/.logs")');
    expect(DETACHED_JOB_PROBE).toContain('"fd/9"');
    const start = detachedJobStart("0a1b2c3d", "echo hi");
    expect(start).toContain('exec 9> "$HOME/runs/.logs/0a1b2c3d.lock"');
    expect(start).toContain("setsid nohup bash -lc");
    expect(() => detachedJobStart("../x", "true")).toThrow(/8 lowercase hex/);
    expect(() => detachedJobState("ABCDEF12")).toThrow(/8 lowercase hex/);
  });

  it.skipIf(process.platform !== "linux")("runs the script detached, writes its group, its output and its exit code", async () => {
    const home = mkdtempSync(join(tmpdir(), "detached-"));
    try {
      const env = { ...process.env, HOME: home };
      expect(execFileSync("bash", ["-c", detachedJobStart("00c0ffee", "echo out; exit 7")], { env, encoding: "utf8" }).trim()).toBe("started");
      const logs = join(home, "runs/.logs");
      await settle(() => existsSync(join(logs, "00c0ffee.exit")));
      expect(readFileSync(join(logs, "00c0ffee.exit"), "utf8").trim()).toBe("7");
      expect(readFileSync(join(logs, "00c0ffee.log"), "utf8")).toBe("out\n");
      expect(readFileSync(join(logs, "00c0ffee.pgid"), "utf8")).toMatch(/^\d+$/);
      expect(execFileSync("bash", ["-c", detachedJobState("00c0ffee")], { env, encoding: "utf8" }).trim()).toBe("7");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("quotes for the shell", () => {
    expect(execFileSync("bash", ["-c", `printf %s ${shellQuote("it's $HOME `x`")}`], { encoding: "utf8" })).toBe("it's $HOME `x`");
  });
});
