import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { endProcess } from "../runtime/work-folder-mounts.mjs";

async function started(code: string) {
  const child = spawn(process.execPath, ["-e", `${code};process.stdout.write("ready\\n")`], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((resolve) => child.stdout.once("data", resolve));
  return child;
}

describe("ending a working folder process when the home stops", () => {
  it("lets a process that stops on SIGTERM stop", async () => {
    const child = await started("setInterval(() => {}, 1000)");
    expect(await endProcess(child, 5_000)).toBe("exited");
    expect(child.signalCode).toBe("SIGTERM");
  });

  it("kills a process that ignores SIGTERM once its time is up, so the home can still stop", async () => {
    const child = await started("process.on('SIGTERM', () => {});setInterval(() => {}, 1000)");
    expect(await endProcess(child, 300)).toBe("killed");
    expect(child.signalCode).toBe("SIGKILL");
  });

  it("counts a process that already ended as stopped", async () => {
    const child = await started("");
    await new Promise((resolve) => child.once("exit", resolve));
    expect(await endProcess(child, 300)).toBe("exited");
  });
});
