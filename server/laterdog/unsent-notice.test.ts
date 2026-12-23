import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ComputerRuns, type RunBox } from "./computer-runs.ts";
import { UNSENT_NOTICE, UNSENT_NOTICE_SCRIPT } from "./unsent-notice.ts";

const UNSENT_WORK_MODULE = "../../deploy/laterdog/computers/src/unsent-work.ts";
const unsentWork = await import(UNSENT_WORK_MODULE);

function computer() {
  const root = mkdtempSync(join(tmpdir(), "unsent-notice-"));
  const home = join(root, "home");
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  writeFileSync(join(home, ".local/bin/pnpm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const bash = (command: string) => spawnSync("bash", ["-c", command], { cwd: home, env: { ...process.env, HOME: home }, encoding: "utf8" });
  const box: RunBox = {
    async exec(command) {
      const out = bash(command);
      return { exitCode: out.status, stdout: out.stdout, stderr: out.stderr };
    },
    async write(path, bytes) { writeFileSync(join(home, path), bytes); },
    async read() { return Buffer.alloc(0); },
  };
  return { root, home, bash, box };
}

function setAside(home: string, name: string, secondsAgo: number) {
  mkdirSync(join(home, "unsent-work"), { recursive: true });
  const note = join(home, "unsent-work", `${name}.txt`);
  writeFileSync(note, "These files had not been saved.\n");
  const at = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(note, at, at);
}

describe("telling a dog that files were set aside at a restart", () => {
  it("says it once, and again only for a newer note, without touching the command's exit status", () => {
    const { home, bash } = computer();
    const run = () => bash(`${UNSENT_NOTICE_SCRIPT}\necho out; exit 7`);
    expect(run()).toMatchObject({ status: 7, stdout: "out\n", stderr: "" });
    setAside(home, "gen3-site-aaaaaaaa", 60);
    expect(run()).toMatchObject({ status: 7, stdout: "out\n", stderr: `${UNSENT_NOTICE}\n` });
    expect(run()).toMatchObject({ status: 7, stdout: "out\n", stderr: "" });
    setAside(home, "gen4-site-bbbbbbbb", -60);
    expect(run().stderr).toBe(`${UNSENT_NOTICE}\n`);
  });

  it("speaks up for the note the restart's own rescue program writes", () => {
    const { root, home, bash } = computer();
    const folder = join(root, "work");
    const state = join(root, "state");
    const record = join(state, createHash("sha256").update(folder).digest("hex"));
    mkdirSync(folder);
    mkdirSync(record, { recursive: true });
    writeFileSync(join(folder, "draft.md"), "unsent");
    writeFileSync(join(record, "grant.json"), JSON.stringify({ path: folder }));
    expect(bash(unsentWork.keepUnsentCommand(5, { state })).status).toBe(0);
    expect(readdirSync(join(home, "unsent-work")).filter((name) => name.endsWith(".txt"))).toHaveLength(1);
    expect(bash(`${UNSENT_NOTICE_SCRIPT}\ntrue`).stderr).toBe(`${UNSENT_NOTICE}\n`);
  });

  it("claims no archive when nothing fitted and the rescue wrote only a note", () => {
    const { root, home, bash } = computer();
    const folder = join(root, "work");
    const state = join(root, "state");
    const record = join(state, createHash("sha256").update(folder).digest("hex"));
    mkdirSync(folder);
    mkdirSync(record, { recursive: true });
    writeFileSync(join(folder, "draft.md"), "unsent");
    writeFileSync(join(record, "grant.json"), JSON.stringify({ path: folder }));
    expect(bash(unsentWork.keepUnsentCommand(5, { state, limit: 0 })).status).toBe(unsentWork.PARTLY_PACKED_EXIT);
    expect(readdirSync(join(home, "unsent-work"))).toEqual([expect.stringMatching(/\.txt$/)]);
    expect(bash(`${UNSENT_NOTICE_SCRIPT}\ntrue`).stderr).toBe("A restart left notes about unsaved files in ~/unsent-work/; read the .txt files there.\n");
  });

  it("is carried in the answer of the first run_on_computer command only", async () => {
    const { root, home, box } = computer();
    const folder = join(root, "site");
    mkdirSync(folder);
    writeFileSync(join(folder, "package.json"), "{}");
    setAside(home, "gen3-site-aaaaaaaa", 60);
    const runs = new ComputerRuns(join(root, "runs-state"), { sleep: async () => undefined });
    const first = await runs.run(box, { botId: "dog", folder, outputs: "remote", command: "exit 7" });
    expect(first).toMatchObject({ state: "finished", exitCode: 7, note: UNSENT_NOTICE });
    const second = await runs.run(box, { botId: "dog", folder, outputs: "remote", command: "true" });
    expect(second).toMatchObject({ state: "finished", exitCode: 0 });
    expect(second.note).toBeUndefined();
  });
});
