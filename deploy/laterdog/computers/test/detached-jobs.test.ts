import { describe, expect, it } from "vitest";
import { DETACHED_JOB_PROBE, detachedJobStart, detachedJobState, shellQuote } from "../src/detached-jobs";

describe("detached jobs", () => {
  it("starts a job the sleep probe recognises: an 8-hex lock held on descriptor 9 in runs/.logs, its group and its exit", () => {
    expect(DETACHED_JOB_PROBE).toMatch(/re\.fullmatch\(r"\[0-9a-f\]\{8\}\\\.lock"/);
    expect(DETACHED_JOB_PROBE).toContain('Path("/home/dog/runs/.logs")');
    expect(DETACHED_JOB_PROBE).toContain('"fd/9"');
    expect(DETACHED_JOB_PROBE).toContain('with_suffix(".pgid")');
    expect(DETACHED_JOB_PROBE).toContain('with_suffix(".exit")');
    const start = detachedJobStart("0a1b2c3d", "echo hi");
    expect(start).toContain('exec 9> "$HOME/runs/.logs/0a1b2c3d.lock"');
    expect(start).toContain('> "$HOME/runs/.logs/0a1b2c3d.pgid"');
    expect(start).toContain(`printf '%s\\n' 'echo hi' > "$HOME/runs/.logs/0a1b2c3d.command"`);
    expect(start).toContain('( . "$HOME/runs/.logs/0a1b2c3d.command" )');
    expect(start).toContain("setsid nohup bash -lc");
    expect(detachedJobState("0a1b2c3d")).toBe('cat "$HOME/runs/.logs/0a1b2c3d.exit" 2>/dev/null || echo running');
    expect(() => detachedJobStart("../x", "true")).toThrow(/8 lowercase hex/);
    expect(() => detachedJobState("ABCDEF12")).toThrow(/8 lowercase hex/);
  });

  it("quotes single quotes for the shell", () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });
});
