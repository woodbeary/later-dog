import { spawnSync } from "node:child_process";

export const GATE_CONTEXT = "gate";
export const SECOND_LOOK_CONTEXT = "second-look";
export const AUDIT_CONTEXT = "distortion-audit";
export const GITHUB_API = "https://api.github.com";

export function repositoryFrom(url) {
  const match = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url ?? "");
  return match ? match[1] : null;
}

export function gitHubToken(env = process.env, gh = () => spawnSync("gh", ["auth", "token"], { encoding: "utf8" })) {
  const fromEnv = (env.GH_TOKEN || env.GITHUB_TOKEN || "").trim();
  if (fromEnv) return fromEnv;
  const asked = gh();
  const token = asked.status === 0 ? String(asked.stdout ?? "").trim() : "";
  return token || null;
}

export function gateStatusFor({ label, run, branchHead, main, commits }) {
  const tested = commits?.head;
  if (label === "PASS" && tested !== branchHead) return { skip: `the gate tested ${String(tested).slice(0, 12)}, ${branchHead.slice(0, 12)} with main ${main.slice(0, 9)} merged in, so ${branchHead.slice(0, 12)} itself carries no gate status; build a train on main to land it` };
  const state = label === "PASS" ? "success" : "failure";
  const description = `${label} (run ${run}) with main ${main.slice(0, 9)}`.slice(0, 140);
  return { sha: branchHead, body: { state, context: GATE_CONTEXT, description } };
}

export function gitHub({ token, repository, fetcher = fetch, api = GITHUB_API }) {
  const call = async (method, path, body) => {
    const response = await fetcher(`${api}/repos/${repository}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`GitHub ${method} ${path}: HTTP ${response.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  };
  const latestStatus = async (sha, context) => {
    for (let page = 1; ; page += 1) {
      const statuses = await call("GET", `/commits/${sha}/statuses?per_page=100&page=${page}`);
      const newest = statuses.find((status) => status.context === context);
      if (newest || statuses.length < 100) return newest ?? null;
    }
  };
  return {
    async pull(number) {
      const pr = await call("GET", `/pulls/${number}`);
      return { number: pr.number, title: pr.title, body: pr.body ?? "", state: pr.merged_at ? "MERGED" : String(pr.state).toUpperCase(), baseRefName: pr.base.ref, headRefName: pr.head.ref, headRefOid: pr.head.sha, isCrossRepository: pr.head.repo?.full_name !== pr.base.repo?.full_name };
    },
    writeStatus: (sha, body) => call("POST", `/statuses/${sha}`, body),
    gateStatus: (sha) => latestStatus(sha, GATE_CONTEXT),
    secondLookStatus: (sha) => latestStatus(sha, SECOND_LOOK_CONTEXT),
    auditStatuses: async (sha) => {
      const found = [];
      for (let page = 1; ; page += 1) {
        const statuses = await call("GET", `/commits/${sha}/statuses?per_page=100&page=${page}`);
        found.push(...statuses.filter((status) => status.context === AUDIT_CONTEXT));
        if (statuses.length < 100) return found;
      }
    },
  };
}

export async function recordGate(results, { repository, github, say }) {
  const planned = gateStatusFor(results);
  if (planned.skip) {
    say(`gate status: ${planned.skip}`);
    return { written: false };
  }
  if (!github) {
    say(`gate status: not written on ${planned.sha.slice(0, 12)}, because no GitHub credential was found (GH_TOKEN, or gh signed in)`);
    return { written: false };
  }
  try {
    await github.writeStatus(planned.sha, planned.body);
    say(`gate status: ${planned.body.state} written on ${repository}@${planned.sha.slice(0, 12)} as "${planned.body.description}"`);
    return { written: true, state: planned.body.state };
  } catch (error) {
    say(`gate status: NOT written on ${planned.sha.slice(0, 12)}: ${error.message}`);
    return { written: false };
  }
}

export function judgeStatus(status, head, context = GATE_CONTEXT) {
  if (!status) return `${head.slice(0, 12)} carries no ${context} status`;
  if (status.state !== "success") return `${head.slice(0, 12)}'s ${context} status is ${status.state}${status.description ? ` (${status.description})` : ""}`;
  return null;
}
