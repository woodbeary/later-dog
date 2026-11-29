import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { executablePath, warmExecutable } from "./warm-executable.ts";

describe("reading a program in before the home starts it", () => {
  it("reads each program found on the path once, in the background, and never the home's own node", async () => {
    const dir = mkdtempSync(join(tmpdir(), "laterdog-warm-"));
    const program = join(dir, "engine-cli");
    writeFileSync(program, "#!/bin/sh\necho hi\n");
    chmodSync(program, 0o755);
    writeFileSync(join(dir, "notes.txt"), "not a program");
    const env = { PATH: `${join(dir, "missing")}:${dir}` };
    expect(executablePath("engine-cli", env)).toBe(program);
    expect(executablePath("notes.txt", env)).toBeNull();
    const read = vi.fn(async () => {});
    await Promise.all([warmExecutable("engine-cli", env, read), warmExecutable(program, env, read)]);
    await warmExecutable(process.execPath, env, read);
    await warmExecutable("nowhere-to-be-found", env, read);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(program);
  });
});
