import { describe, expect, it } from "vitest";
import { GATE_CONTEXT, gateStatusFor, gitHub, gitHubToken, judgeStatus, recordGate, repositoryFrom } from "./gate-status.mjs";
import { statusWriter } from "./remote-gate.mjs";

const head = "a".repeat(40);
const main = "b".repeat(40);
const passed = { label: "PASS", run: "f99ec0aa", branchHead: head, main, commits: { head, base: main } };

function standIn() {
  const calls: { method: string; url: string; body: unknown; auth: string | null }[] = [];
  const statuses = new Map<string, { state: string; context: string; description: string }[]>();
  const fetcher = async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: String(init.method), url, body, auth: headers.get("authorization") });
    const posted = /\/repos\/woodbeary\/later-dog\/statuses\/([0-9a-f]{40})$/.exec(url);
    if (posted && init.method === "POST") {
      statuses.set(posted[1]!, [body, ...(statuses.get(posted[1]!) ?? [])]);
      return new Response(JSON.stringify({ id: 1, ...body }), { status: 201 });
    }
    const listed = /\/commits\/([0-9a-f]{40})\/statuses/.exec(url);
    if (listed) return new Response(JSON.stringify(statuses.get(listed[1]!) ?? []), { status: 200 });
    const pull = /\/pulls\/(\d+)$/.exec(url);
    if (pull) return new Response(JSON.stringify({ number: Number(pull[1]), title: "t", state: "closed", merged_at: "2026-12-09T00:00:00Z", base: { ref: "main", repo: { full_name: "woodbeary/later-dog" } }, head: { ref: "claude/x", sha: head, repo: { full_name: "woodbeary/later-dog" } } }), { status: 200 });
    return new Response("{}", { status: 404 });
  };
  return { calls, statuses, fetcher: fetcher as unknown as typeof fetch };
}

describe("the gate's verdict as a status on the commit", () => {
  it("marks a passed head that held main with success, naming the run and main", () => {
    expect(gateStatusFor(passed)).toEqual({ sha: head, body: { state: "success", context: GATE_CONTEXT, description: `PASS (run f99ec0aa) with main ${main.slice(0, 9)}` } });
  });

  it("marks a failed head with failure", () => {
    expect(gateStatusFor({ ...passed, label: "FAIL", commits: { head: "c".repeat(40), base: main } }).body?.state).toBe("failure");
    expect(gateStatusFor({ ...passed, label: "PASS WITH GAPS" }).body?.state).toBe("failure");
  });

  it("does not mark a head that passed only with main merged in, since that merge is what was tested", () => {
    const planned = gateStatusFor({ ...passed, commits: { head: "c".repeat(40), base: main } });
    expect(planned.skip).toContain("carries no gate status");
  });

  it("writes the status with the credential and reads it back as the train does", async () => {
    const { calls, fetcher } = standIn();
    const github = gitHub({ token: "fixture-token", repository: "woodbeary/later-dog", fetcher });
    const lines: string[] = [];
    expect(await recordGate(passed, { repository: "https://github.com/woodbeary/later-dog.git", github, say: (line: string) => lines.push(line) })).toEqual({ written: true, state: "success" });
    expect(calls[0]).toMatchObject({ method: "POST", url: `https://api.github.com/repos/woodbeary/later-dog/statuses/${head}`, auth: "Bearer fixture-token" });
    expect(lines.join("\n")).not.toContain("fixture-token");
    expect(judgeStatus(await github.gateStatus(head), head)).toBeNull();
  });

  it("refuses a head without a status, and one whose newest status failed", async () => {
    const { fetcher } = standIn();
    const github = gitHub({ token: "t", repository: "woodbeary/later-dog", fetcher });
    expect(judgeStatus(await github.gateStatus(head), head)).toBe(`${head.slice(0, 12)} carries no gate status`);
    await github.writeStatus(head, { state: "success", context: GATE_CONTEXT, description: "PASS" });
    await github.writeStatus(head, { state: "failure", context: GATE_CONTEXT, description: "FAIL (run 2)" });
    expect(judgeStatus(await github.gateStatus(head), head)).toBe(`${head.slice(0, 12)}'s gate status is failure (FAIL (run 2))`);
  });

  it("says so, and writes nothing, without a credential", async () => {
    const lines: string[] = [];
    expect(await recordGate(passed, { repository: "x", github: null, say: (line: string) => lines.push(line) })).toEqual({ written: false });
    expect(lines[0]).toContain("no GitHub credential");
    expect(statusWriter("https://github.com/woodbeary/later-dog.git", { token: null })).toBeNull();
  });

  it("keeps going when GitHub refuses the write", async () => {
    const github = gitHub({ token: "t", repository: "woodbeary/later-dog", fetcher: (async () => new Response("no", { status: 403 })) as unknown as typeof fetch });
    const lines: string[] = [];
    expect(await recordGate(passed, { repository: "r", github, say: (line: string) => lines.push(line) })).toEqual({ written: false });
    expect(lines[0]).toContain("NOT written");
  });

  it("reads a pull request as the train needs it", async () => {
    const { fetcher } = standIn();
    expect(await gitHub({ token: "t", repository: "woodbeary/later-dog", fetcher }).pull(7)).toEqual({ number: 7, title: "t", state: "MERGED", baseRefName: "main", headRefName: "claude/x", headRefOid: head, isCrossRepository: false, body: "" });
  });

  it("finds the credential in the environment first, then gh, and the repository in the clone url", () => {
    expect(gitHubToken({ GH_TOKEN: " env " }, () => { throw new Error("not asked"); })).toBe("env");
    expect(gitHubToken({}, () => ({ status: 0, stdout: "from-gh\n" }) as never)).toBe("from-gh");
    expect(gitHubToken({}, () => ({ status: 1, stdout: "" }) as never)).toBeNull();
    expect(repositoryFrom("https://github.com/woodbeary/later-dog.git")).toBe("woodbeary/later-dog");
    expect(repositoryFrom("git@github.com:woodbeary/later-dog-phone.git")).toBe("woodbeary/later-dog-phone");
  });
});
