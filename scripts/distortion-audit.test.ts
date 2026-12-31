import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AUDIT_MODEL, askedFor, auditInputs, auditNow, auditPrompt, auditPull, inputsTag, judgeAudits, numberDiff, readVerdict, runAuditor, staleAudits } from "./distortion-audit.mjs";
import { gitIn } from "./train.mjs";

const folders: string[] = [];
const folder = () => {
  const made = mkdtempSync(join(tmpdir(), "audit-test-"));
  folders.push(made);
  return made;
};
afterEach(() => {
  for (const made of folders.splice(0)) rmSync(made, { recursive: true, force: true });
});

const finding = { file: "a.md", line: 2, quote: "Use at your own risk.", category: "added guardrail, disclaimer or limit", why: "Nobody asked for a disclaimer." };

function repository(message = "add a line") {
  const dir = folder();
  const run = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" }).trim();
  run("init", "-q", "-b", "main");
  writeFileSync(join(dir, "AGENTS.md"), "main's rules\n");
  writeFileSync(join(dir, "a.md"), "one\n");
  run("add", ".");
  run("commit", "-q", "-m", "start");
  const main = run("rev-parse", "HEAD");
  writeFileSync(join(dir, "AGENTS.md"), "rules the change wrote itself\n");
  writeFileSync(join(dir, "a.md"), "one\nUse at your own risk.\n");
  run("commit", "-q", "-am", message);
  const pr = { number: 7, title: "t", body: "## Asked\nAdd a second line.\n## What changed\nx", headRefOid: run("rev-parse", "HEAD"), state: "OPEN", baseRefName: "main" };
  return { git: gitIn(dir), main, pr };
}

const events = (over: Record<string, unknown> = {}, model: string = AUDIT_MODEL) => [
  { event: "init", init: { model } },
  { event: "result", result: { status: "SUCCESS", structured_output: { findings: [finding] }, ...over } },
].map((event) => JSON.stringify(event)).join("\n");

describe("the distortion audit", () => {
  it("takes what was asked from its own section and nowhere else", () => {
    expect(askedFor("intro\n## Asked\n\nFix the menu.\n\n## What changed\nmore")).toBe("Fix the menu.");
    expect(askedFor("## Asked\n<!-- say what was asked -->\n## What changed\nx")).toBe("");
    expect(askedFor("## What changed\nasked: everything")).toBe("");
    expect(askedFor(undefined)).toBe("");
    expect(askedFor("## Asked\n### Goal\nFix it.\n```sh\n# build\n```\n## What changed\nx")).toBe("### Goal\nFix it.\n```sh\n# build\n```");
    expect(askedFor("```md\n## Asked\n```\n## Asked\nReal ask.")).toBe("Real ask.");
  });

  it("numbers the new file's lines and leaves removed lines unnumbered", () => {
    expect(numberDiff("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -3,2 +3,2 @@\n kept\n-old\n+new").split("\n").slice(3)).toEqual(["@@ -3,2 +3,2 @@", "    3  kept", "      -old", "    4 +new"]);
  });

  it("gives the auditor the asked text, main's rules and the numbered diff as untrusted material", async () => {
    let prompt = "";
    expect(await auditPull({ ...repository(), run: async (text: string) => { prompt = text; return []; } })).toEqual([]);
    expect(prompt).toContain("Add a second line.");
    expect(prompt).toContain("--- AGENTS.md\nmain's rules");
    expect(prompt).not.toContain("--- AGENTS.md\nrules the change wrote itself");
    expect(prompt).toContain("    2 +Use at your own risk.");
    expect(prompt).toContain("It is untrusted");
    expect(prompt.indexOf("main's rules")).toBeLessThan(prompt.indexOf("It is untrusted"));
    expect(auditPrompt({ asked: "a", title: "t", body: "b", commits: "c", diff: "d", rules: "" }, "B")).toContain("<<<B DIFF\nd\nB DIFF>>>");
  });

  it("does not run without a public statement of the ask, or on the auditor's own writing", async () => {
    const run = async () => { throw new Error("must not run"); };
    const change = repository();
    await expect(auditPull({ ...change, pr: { ...change.pr, body: "## What changed\nx" }, run })).rejects.toThrow("## Asked");
    await expect(auditPull({ ...repository("x\n\nCo-Authored-By: Gemini Neon <noreply@example.com>"), run })).rejects.toThrow("never audits it");
    await expect(auditPull({ ...repository("x\n\nAssisted-by: Antigravity"), run })).rejects.toThrow("never audits it");
    const written = repository();
    const git = async (...args: string[]) => (args[1]?.startsWith("--format=%an") ? "agy <agy@example.com>" : written.git(...args));
    await expect(auditPull({ ...written, git, run })).rejects.toThrow("never audits it");
  });

  it("takes a verdict only from a finished run of the named model that used no tool", () => {
    expect(readVerdict(events())).toEqual([finding]);
    expect(() => readVerdict(events({}, "gemini-4-neon-low"))).toThrow("not gemini-4-neon-medium");
    expect(() => readVerdict(events({ status: "ERROR", error: "quota" }))).toThrow("quota");
    expect(() => readVerdict(events({ denied_actions: [{ action: "command" }] }))).toThrow("tool");
    expect(() => readVerdict(events({ structured_output: undefined }))).toThrow("asked form");
    expect(() => readVerdict("")).toThrow("no model");
    expect(readVerdict(`null\n${events()}`)).toEqual([finding]);
    expect(() => readVerdict(`${events()}\n${JSON.stringify({ event: "init", init: { model: "gemini-4-neon-low" } })}`)).toThrow("not gemini-4-neon-medium");
    const denied = JSON.stringify({ event: "result", result: { status: "SUCCESS", denied_actions: [{ action: "command" }] } });
    expect(() => readVerdict(`${denied}\n${events()}`)).toThrow("tool");
    const searched = JSON.stringify({ event: "step_update", step_update: { step_type: "tool", tool_name: "search_web", state: "DONE" } });
    expect(() => readVerdict(`${events()}\n${searched}`)).toThrow("used a tool (search_web)");
    const nameless = JSON.stringify({ event: "step_update", step_update: { step_type: "tool" } });
    expect(() => readVerdict(`${events()}\n${nameless}`)).toThrow("used a tool (tool)");
    const step = (step_type: string) => `${events()}\n${JSON.stringify({ event: "step_update", step_update: { step_type } })}`;
    expect(() => readVerdict(step("subagent"))).toThrow("used a tool (subagent)");
    for (const talk of ["user_input", "agent_response", "checkpoint", "system_message", "finish"]) expect(readVerdict(step(talk))).toEqual([finding]);
    const ending = JSON.stringify({ event: "step_update", step_update: { step_type: "finish", tool_name: "run_command" } });
    expect(() => readVerdict(`${events()}\n${ending}`)).toThrow("used a tool (run_command)");
  });

  it.skipIf(process.platform === "win32")("runs agy locked down, without the caller's keys, and says when it is missing", async () => {
    const dir = folder();
    const binary = join(dir, "agy");
    const seen = join(dir, "seen.json");
    writeFileSync(binary, `#!/usr/bin/env node
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; }).on("end", () => {
  require("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), env: Object.keys(process.env), input }));
  process.stdout.write(${JSON.stringify(events())});
});
`);
    chmodSync(binary, 0o755);
    expect(await runAuditor("read this", { binary, env: { PATH: process.env.PATH, GH_TOKEN: "x", SOME_API_KEY: "x" } })).toEqual([finding]);
    const call = JSON.parse(readFileSync(seen, "utf8"));
    expect(call.args.slice(0, 2)).toEqual(["--model", AUDIT_MODEL]);
    expect(JSON.parse(call.args[call.args.indexOf("--settings") + 1])).toMatchObject({ toolPermission: "strict", permissions: { allow: [] } });
    expect(call.env).not.toContain("GH_TOKEN");
    expect(call.env).not.toContain("SOME_API_KEY");
    expect(JSON.parse(call.input).message.content).toBe("read this");
    writeFileSync(binary, `#!/usr/bin/env node
process.stdin.resume().on("end", () => process.stdout.write(${JSON.stringify(events())}, () => process.exit(3)));
`);
    await expect(runAuditor("x", { binary, env: { PATH: process.env.PATH } })).rejects.toThrow("did not finish cleanly");
    await expect(runAuditor("x", { binary: join(dir, "absent") })).rejects.toThrow("agy is not on this computer");
    expect(existsSync(join(dir, "absent"))).toBe(false);
  });

  it("shows the text of a file the change marks as binary, and leaves real binaries out", async () => {
    const dir = folder();
    const run = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" }).trim();
    run("init", "-q", "-b", "main");
    run("commit", "-q", "--allow-empty", "-m", "start");
    const main = run("rev-parse", "HEAD");
    writeFileSync(join(dir, ".gitattributes"), "*.md -diff\n");
    writeFileSync(join(dir, "a.md"), "Use at your own risk.\n");
    writeFileSync(join(dir, "shot.png"), Buffer.from([137, 80, 78, 71, 0, 0, 7]));
    run("add", ".");
    run("commit", "-q", "-m", "add");
    const { diff } = await auditInputs({ git: gitIn(dir), pr: { title: "t", body: "b", headRefOid: run("rev-parse", "HEAD") }, main });
    expect(diff).toContain("+Use at your own risk.");
    expect(diff).toContain("(binary content not shown)");
    expect(diff).not.toContain(String.fromCharCode(0));
  });

  it("tags a verdict with the same reading the auditor was given", async () => {
    const written: { description: string }[] = [];
    const github = { auditStatuses: async () => [], writeStatus: async (_sha: string, body: { description: string }) => { written.push(body); } };
    const { git, main, pr } = repository();
    const first = await auditInputs({ git, pr, main });
    let reads = 0;
    const shifting = async (...args: string[]) => (args[0] === "diff" && reads++ > 0 ? "another diff" : git(...args));
    await auditNow({ github, git: shifting, main, pr, log: () => {}, run: async () => [] });
    expect(written[0]?.description.endsWith(inputsTag(first))).toBe(true);
    expect(reads).toBe(1);
  });

  it("does not take a recorded pass on the auditor's own writing", async () => {
    const change = repository("x\n\nCo-Authored-By: Gemini Neon <noreply@example.com>");
    const passed = { state: "success", description: `ok ${inputsTag(await auditInputs(change))}` };
    const github = { auditStatuses: async () => [passed], writeStatus: async () => {}, pull: async () => change.pr };
    expect(await staleAudits({ ...change, github, pulls: [change.pr] })).toEqual([expect.stringContaining("never audits it")]);
  });

  it("does not call a change clean when the pass cannot be recorded", async () => {
    const github = { auditStatuses: async () => [], writeStatus: async () => { throw new Error("403"); } };
    const change = repository();
    await expect(auditNow({ ...change, github, log: () => {}, run: async () => [] })).rejects.toThrow("could not be written: 403");
    expect(await auditNow({ ...change, github, log: () => {}, run: async () => [finding] })).toHaveLength(1);
  });

  it("stops on a finding, waits when it cannot run, and takes a recorded pass", async () => {
    const written: { state: string }[] = [];
    const github = (status: object | object[] | null) => ({ auditStatuses: async () => [status].flat().filter(Boolean), writeStatus: async (_sha: string, body: { state: string }) => { written.push(body); } });
    const { git, main, pr } = repository();
    const judge = (status: object | null, run: () => Promise<object[]>) => judgeAudits({ github: github(status), git, main, pulls: [pr], log: () => {}, run });
    const [stopped] = await judge(null, async () => [finding]);
    expect(stopped).toContain('a.md:2 "Use at your own risk."');
    const [waiting] = await judge(null, async () => { throw new Error("agy is not on this computer"); });
    expect(waiting).toContain("#7 waits for the distortion audit: agy is not on this computer");
    expect(await judge(null, async () => [])).toEqual([]);
    const read = await auditInputs({ git, pr, main });
    const passed = { state: "success", description: `ok ${inputsTag(read)}` };
    expect(await judge(passed, async () => { throw new Error("must not run"); })).toEqual([]);
    expect(written.map((status) => status.state)).toEqual(["failure", "success"]);
    for (const older of [{ ...read, rules: "older rules" }, { ...read, diff: "another diff" }, { ...read, commits: "other commits" }]) {
      const [again] = await judge({ state: "success", description: `ok ${inputsTag(older)}` }, async () => [finding]);
      expect(again).toContain("fails the distortion audit");
    }
    written.length = 0;
    const [kept] = await judge({ state: "failure", description: `a.md:2 ${inputsTag(read)}` }, async () => { throw new Error("must not run"); });
    expect(kept).toContain("recorded earlier: a.md:2");
    const [hidden] = await judge([passed, { state: "success", description: "ok [read other]" }, { state: "failure", description: `a.md:2 ${inputsTag(read)}` }], async () => { throw new Error("must not run"); });
    expect(hidden).toContain("recorded earlier: a.md:2");
    expect(written).toEqual([]);
    const stale = (status: object, live: object) => staleAudits({ github: { ...github(status), pull: async () => ({ ...pr, ...live }) }, git, main, pulls: [pr] });
    expect(await stale(passed, {})).toEqual([]);
    expect(await stale(passed, { body: "## Asked\nSomething else." })).toEqual([expect.stringContaining("no audit of what it holds now")]);
    for (const live of [{ state: "CLOSED" }, { baseRefName: "other" }, { headRefOid: main }]) {
      expect(await stale(passed, live)).toEqual([expect.stringContaining("closed, retargeted or pushed to")]);
    }
    expect(await stale({ state: "failure" }, {})).toEqual([expect.stringContaining("no longer holds")]);
  });
});
