import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog, verificationServerEnvironment } from "../scripts/control-laterdog.ts";
import { waitForExit } from "./testing/cleanup.ts";

it("gives a dog the notes Claude already kept for it, after an upgrade", async () => {
  const fixture = await launchVerificationServer();
  const { url, dataDir, logPath } = fixture.info;
  const dump = join(dataDir, "fake-claude-dump.json");
  const port = Number(new URL(url).port);
  let server: ChildProcess | undefined;
  const api = async (path: string, body?: unknown) => {
    const response = await fetch(`${url}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) throw new Error(`${path}: ${response.status}`);
    return await response.json() as any;
  };
  const start = async () => {
    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: verificationServerEnvironment({}, dataDir, port),
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(() => api("/api/health").then(() => true, () => false), { timeout: 30_000, interval: 150 }).toBe(true);
  };
  try {
    const scout = (await api("/api/bots", { name: "Scout" })).bot;
    const other = (await api("/api/bots", { name: "Other" })).bot;
    const busy = async () => (await api("/api/bots")).bots.find((bot: any) => bot.id === scout.id).busy;
    await runControlLaterDog(["send", "--bot", scout.id, "--text", "before the upgrade", "--url", url]);
    await expect.poll(() => existsSync(dump), { timeout: 30_000, interval: 200 }).toBe(true);
    await expect.poll(busy, { timeout: 30_000, interval: 200 }).toBe(false);
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const seed = (botId: string, note: string) => {
      const workspace = join(realpathSync(dataDir), "task-workspaces", botId, "0f0f0f0f-0000-4000-8000-000000000001");
      const file = join(dataDir, ".claude", "projects", workspace.replace(/[^a-zA-Z0-9]/g, "-"), "memory", "MEMORY.md");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, note);
      return file;
    };
    const original = seed(scout.id, "- The bakery order code is PLUMTART-77\n");
    seed(other.id, "- The florist order code is FIGCAKE-12\n");
    rmSync(join(dataDir, "engine-notes-carried.json"), { force: true });

    rmSync(dump, { force: true });
    await start();
    await runControlLaterDog(["send", "--bot", scout.id, "--text", "hello", "--url", url]);
    await expect.poll(() => existsSync(dump), { timeout: 30_000, interval: 200 }).toBe(true);
    await expect.poll(() => readFileSync(dump, "utf8"), { timeout: 10_000, interval: 200 }).toContain("PLUMTART-77");
    expect(readFileSync(dump, "utf8")).toContain("The full notes are in memory/claude-notes.md.");
    expect(readFileSync(dump, "utf8")).not.toContain("FIGCAKE-12");
    expect(readFileSync(join(dataDir, "workspaces", other.id, "MEMORY.md"), "utf8")).not.toContain("PLUMTART-77");
    expect(readFileSync(original, "utf8")).toBe("- The bakery order code is PLUMTART-77\n");
  } finally {
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
  }
}, 90_000);
