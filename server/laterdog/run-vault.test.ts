import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { availableTools, catalogProfileFromEnv } from "../drivers/agents-catalog.ts";
import { handleComputerRun } from "./computer-run-route.ts";
import { ComputerRuns, OUTPUT_TAIL_CHARS, type RunBox } from "./computer-runs.ts";
import { CAPTURE_NEEDS_THE_MAC, CWD_NEEDS_THE_MAC, maskRunOutput, prepareRunVault } from "./run-vault.ts";
import { VAULT_OWNER_ONLY, type VaultItems } from "./vault-commands.ts";

const TOKEN = "cf-Token_9f8e7d6c5b4a39281706f5e4d3c2b1a0";
const PASSPHRASE = "open sesame 'quoted' $HOME `tick` \\ end";
const KEY_FILE = "-----BEGIN KEY-----\nline one\nline two\n-----END KEY-----";
const SAVED: Record<string, string> = { "deploy/TOKEN": TOKEN, "deploy/PASSPHRASE": PASSPHRASE, "deploy/KEY": KEY_FILE };
const encoded = (value: string) => Buffer.from(value, "utf8").toString("base64");
const sha = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const HANDED = [TOKEN, PASSPHRASE, "line one", encoded(TOKEN), encoded(PASSPHRASE), encoded(KEY_FILE)];
const TOKEN_AS_ENV = { name: "deploy/TOKEN", as: "env", env: "CLOUDFLARE_API_TOKEN" };

function items(owner = true): VaultItems {
  return { owner, by: "a dog", secret: (name) => SAVED[name] ?? null, names: () => Object.keys(SAVED), save: () => ({ replaced: false }) };
}

function computer() {
  const root = mkdtempSync(join(tmpdir(), "run-vault-"));
  const home = join(root, "computer");
  const folder = join(root, "site");
  const state = join(root, "state");
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  writeFileSync(join(home, ".local/bin/pnpm"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(home, ".local/bin/pnpm"), 0o755);
  mkdirSync(folder);
  writeFileSync(join(folder, "package.json"), "{}");
  const launches: number[] = [];
  const box: RunBox = {
    async exec(command) {
      const started = Date.now();
      const out = spawnSync("bash", ["-c", command], { cwd: home, env: { ...process.env, HOME: home }, encoding: "utf8" });
      if (command.includes("echo started")) launches.push(Date.now() - started);
      return { exitCode: out.status, stdout: out.stdout, stderr: out.stderr };
    },
    async write(path, bytes) {
      mkdirSync(dirname(join(home, path)), { recursive: true });
      writeFileSync(join(home, path), bytes);
    },
    async read(path) { return readFileSync(join(home, path)); },
  };
  const runs = (mask = true) => new ComputerRuns(state, { sleep: () => new Promise((done) => setTimeout(done, 50)), ...(mask ? { mask: maskRunOutput((name) => SAVED[name] ?? null) } : {}) });
  const ask = (body: Record<string, unknown>, vault: VaultItems | null = items()) => handleComputerRun(
    { botId: "dog", body: { folder, outputs: "remote", ...body }, workingFolder: null, allowedRoots: [], home: root, ...(vault ? { vault } : {}) },
    { runs: runs(), computer: async () => ({ box }) },
  );
  const read = (dir: string, wanted: (name: string) => boolean): string => !existsSync(dir) ? "" : readdirSync(dir, { withFileTypes: true })
    .map((entry) => entry.isDirectory() ? read(join(dir, entry.name), wanted) : wanted(entry.name) ? readFileSync(join(dir, entry.name), "latin1") : "")
    .join("\n");
  const keptByTheHome = () => read(state, () => true);
  const keptBesideTheRun = () => read(join(home, "runs/.logs"), (name) => !name.endsWith(".log"));
  return { root, home, folder, state, box, launches, runs, ask, keptByTheHome, keptBesideTheRun };
}

describe("vault items handed to a command on the dog's own cloud computer", () => {
  it("reach the command as an environment variable, its input and a file, and stay out of what is shown and what is kept", async () => {
    const { ask, keptByTheHome, keptBesideTheRun } = computer();
    const answer = await ask({
      command: [
        `python3 -c 'import hashlib,os; print("env", hashlib.sha256(os.environ["CLOUDFLARE_API_TOKEN"].encode()).hexdigest())'`,
        `python3 -c 'import hashlib,sys; print("input", hashlib.sha256(sys.stdin.buffer.read()).hexdigest())'`,
        `python3 -c 'import hashlib; print("file", hashlib.sha256(open("key.pem","rb").read()).hexdigest())'`,
        "ls -l key.pem | cut -c1-10",
        'echo "the token is $CLOUDFLARE_API_TOKEN"',
        'printf %s "$CLOUDFLARE_API_TOKEN" | base64',
      ].join("\n"),
      vault: [TOKEN_AS_ENV, { name: "deploy/PASSPHRASE", as: "stdin" }, { name: "deploy/KEY", as: "file", path: "key.pem" }],
    });
    expect(answer.status).toBe(200);
    expect(answer.text).toContain(`env ${sha(TOKEN)}`);
    expect(answer.text).toContain(`input ${sha(PASSPHRASE)}`);
    expect(answer.text).toContain(`file ${sha(KEY_FILE)}`);
    expect(answer.text).toContain("-rw-------");
    expect(answer.text).toContain("the token is ••••\n••••");
    for (const secret of HANDED) {
      expect(answer.text).not.toContain(secret);
      expect(keptByTheHome()).not.toContain(secret);
      expect(keptBesideTheRun()).not.toContain(secret);
    }
    expect(keptByTheHome()).toContain('"vault":["deploy/TOKEN","deploy/PASSPHRASE","deploy/KEY"]');
    expect(keptBesideTheRun()).toContain("CLOUDFLARE_API_TOKEN");
  });

  it("stay masked when a later call reads the command's output after the home restarted", async () => {
    const { box, folder, runs, keptByTheHome } = computer();
    const handed = prepareRunVault({ vault: [TOKEN_AS_ENV] }, items());
    if (!handed.ok || !handed.vault) throw new Error("the vault items were not prepared");
    const started = await runs().start(box, { botId: "dog", folder, outputs: "remote", command: 'echo "deploying with $CLOUDFLARE_API_TOKEN"; sleep 1; echo deployed', vault: handed.vault });
    const afterRestart = runs();
    const outcome = await afterRestart.finish(box, afterRestart.record("dog", started.id)!);
    expect(outcome).toMatchObject({ state: "finished", exitCode: 0, output: "deploying with ••••\ndeployed\n" });
    expect(keptByTheHome()).not.toContain(TOKEN);
    await expect(runs(false).poll(box, afterRestart.record("dog", started.id)!)).rejects.toThrow(/cannot be shown without a mask/);
    await expect(runs(false).start(box, { botId: "dog", folder, command: "true", vault: handed.vault })).rejects.toThrow(/need a mask/);
  });

  it("are masked whole when the end of the output that is shown begins inside one", async () => {
    const { ask } = computer();
    const answer = await ask({ command: `echo "$CLOUDFLARE_API_TOKEN"; head -c ${OUTPUT_TAIL_CHARS - 10} /dev/zero | tr '\\0' x`, vault: [TOKEN_AS_ENV] });
    expect(answer.status).toBe(200);
    expect(answer.text).toContain("x".repeat(OUTPUT_TAIL_CHARS - 10));
    expect(answer.text).not.toContain(TOKEN.slice(-8));
  });

  it("let the call return while a command that was handed its input is still running", async () => {
    const { box, folder, runs, launches } = computer();
    const handed = prepareRunVault({ vault: [{ name: "deploy/PASSPHRASE", as: "stdin" }] }, items());
    if (!handed.ok || !handed.vault) throw new Error("the vault items were not prepared");
    const started = await runs().start(box, { botId: "dog", folder, outputs: "remote", command: "sleep 2; wc -c | tr -d ' '", vault: handed.vault });
    expect(launches).toHaveLength(1);
    expect(launches[0]).toBeLessThan(1500);
    const outcome = await runs().finish(box, started);
    expect(outcome).toMatchObject({ state: "finished", exitCode: 0, output: `${Buffer.byteLength(PASSPHRASE)}\n` });
  });

  it("start nothing, and say why, when an item cannot be handed over", async () => {
    const { ask, launches, state, keptBesideTheRun } = computer();
    expect(await ask({ command: "true", vault: [TOKEN_AS_ENV] }, items(false))).toEqual({ status: 403, error: VAULT_OWNER_ONLY });
    expect(await ask({ command: "true", vault: [TOKEN_AS_ENV] }, null)).toEqual({ status: 403, error: VAULT_OWNER_ONLY });
    expect(await ask({ command: "true", vault: [{ name: "deploy/MISSING", as: "env", env: "X" }] })).toMatchObject({ status: 404, error: expect.stringContaining("No vault item named deploy/MISSING") });
    expect(await ask({ command: "true", vault: [{ name: "deploy/TOKEN", as: "env" }] })).toMatchObject({ status: 400 });
    expect(await ask({ command: "true", vault: "deploy/TOKEN" })).toMatchObject({ status: 400 });
    expect(launches).toHaveLength(0);
    const unwritable = await ask({ command: "echo ran", vault: [{ name: "deploy/KEY", as: "file", path: "no-such-folder/key.pem" }, TOKEN_AS_ENV] });
    expect(unwritable.status).toBe(502);
    expect(unwritable.error).toMatch(/starting the command on the cloud computer failed/);
    for (const secret of HANDED) expect(`${unwritable.error}\n${keptBesideTheRun()}`).not.toContain(secret);
    expect(existsSync(state) ? readdirSync(join(state, "dog")).filter((name) => name.startsWith("run-")) : []).toEqual([]);
    expect(readdirSync(join(dirname(state), "computer/runs/.logs")).filter((name) => name.endsWith(".log") || name.endsWith(".exit"))).toEqual([]);
  });
});

describe("the options run_on_computer shows a dog", () => {
  const shown = (env: Record<string, string>) => {
    const tool = availableTools(catalogProfileFromEnv({ LATERDOG_CLOUD_HOME: "1", ...env })).find((candidate) => candidate.name === "run_on_computer")!;
    return (tool.inputSchema as { properties: Record<string, { description?: string }> }).properties;
  };

  it("include vault on a home with no Mac connected", () => {
    expect(Object.keys(shown({}))).toEqual(["command", "folder", "subdir", "outputs", "run_id", "wait_minutes", "vault"]);
  });

  it("each either work on the cloud computer or are refused there, never dropped", async () => {
    const onTheCloudComputer = new Set(Object.keys(shown({})));
    const withAMac = shown({ LATERDOG_SHARED_COMPUTERS_ENABLED: "1" });
    const forTheMac = Object.keys(withAMac).filter((name) => !onTheCloudComputer.has(name));
    expect(forTheMac).toEqual(["computer", "computer_id", "cwd", "vault_capture"]);
    const choosesTheComputer = new Set(["computer", "computer_id"]);
    const { ask, launches } = computer();
    for (const name of forTheMac.filter((candidate) => !choosesTheComputer.has(candidate))) {
      expect(withAMac[name]!.description).toMatch(/^computer mac: /);
      const answer = await ask({ command: "true", [name]: "anything" });
      expect(answer.status).toBe(400);
      expect(answer.error).toContain(`${name} goes with computer "mac"`);
    }
    expect((await ask({ command: "true", cwd: "/tmp" })).error).toBe(CWD_NEEDS_THE_MAC);
    expect((await ask({ command: "true", vault_capture: "deploy/NEW" })).error).toBe(CAPTURE_NEEDS_THE_MAC);
    expect(launches).toHaveLength(0);
  });
});
