import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { verificationServerEnvironment } from "../scripts/control-laterdog.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { leasePortBlock } from "./testing/ports.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const homes: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) await waitForExit(child, { signal: "SIGTERM" });
  for (const home of homes.splice(0)) await removeTempDir(home);
});

it("reads the Apple push key a self-run home was started with", async () => {
  const home = mkdtempSync(join(tmpdir(), "laterdog-live-status-boot-"));
  homes.push(home);
  mkdirSync(join(home, "tmp"), { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify({
    features: { liveStatus: true },
    instances: { claude: { driver: "claudeAgent", displayName: "Verification fixture", config: { cli: join(ROOT, "server/testing/fake-claude-cli.ts") } } },
  }));
  const port = await leasePortBlock([0, 1]);
  const base = `http://127.0.0.1:${port}`;
  const key = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const child = spawn(process.execPath, ["--experimental-strip-types", join(ROOT, "server/index.ts")], {
    cwd: ROOT,
    env: { ...verificationServerEnvironment(process.env, home, port), LATERDOG_APNS_KEY: key, LATERDOG_APNS_KEY_ID: "TESTKEYID1", LATERDOG_APNS_TEAM_ID: "TESTTEAM01" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let output = "";
  child.stdout!.on("data", (chunk) => { output += chunk; });
  child.stderr!.on("data", (chunk) => { output += chunk; });
  await expect.poll(async () => {
    if (child.exitCode !== null) throw new Error(`server exited during boot:\n${output}`);
    try { return (await fetch(base + "/api/health")).ok; } catch { return false; }
  }, { timeout: 20_000, interval: 50 }).toBe(true);
  const response = await fetch(base + "/api/phone/live-status", { headers: { origin: base } });
  expect(await response.json()).toEqual({ on: true, ready: true });
});
