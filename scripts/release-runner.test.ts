import { generateKeyPairSync, createSign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { listPage, runPage } from "../cloudflare/release-runner/src/pages.mjs";
import { accessEmail, computersCall, keptLog, LOG_KEEP, machinesFrom, newRun, parseStart, proxyDecision, readProgress, receiptOf, runnerScript, secretsFor, startCommand, step, undoLine, verdictOf } from "../cloudflare/release-runner/src/runs.mjs";

const commit = "a".repeat(40);
const api = "https://release-runner.later.dog/runs/abcdefabcdef/v1";
const secrets = { GH_TOKEN: "fixture-github-token", RUNNER_KEY: "fixture-runner-key" };

function standInComputers({ admitNow = true, bootAfter = 1, jobLog = "train: landed #510 as abc\n", exit = 0 } = {}) {
  const calls: { method: string; path: string; body: unknown; line: string | null }[] = [];
  let ticketState = admitNow ? "admitted" : "queued";
  let polls = 0;
  let reads = 0;
  const machine = { id: "cmp_runner1" };
  const service = {
    async fetch(request: Request) {
      const url = new URL(request.url);
      const path = url.pathname.replace(/^\/v1/, "");
      const body = request.method === "POST" ? JSON.parse((await request.text()) || "null") : undefined;
      calls.push({ method: request.method, path, body, line: request.headers.get("laterdog-line") });
      const ok = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
      if (path === "/task-line/tickets" && request.method === "POST") return ok({ ticket: { id: "tkt_aaaaaaaaaaaaaaaa", state: ticketState, ...(ticketState === "admitted" ? { machine } : {}) } }, 201);
      if (path.startsWith("/task-line/tickets/") && request.method === "GET") {
        polls += 1;
        if (polls >= 2) ticketState = "admitted";
        return ok({ ticket: { id: "tkt_aaaaaaaaaaaaaaaa", state: ticketState, ...(ticketState === "admitted" ? { machine } : {}) } });
      }
      if (path === `/computers/${machine.id}` && request.method === "GET") return ok({ computer: { state: polls >= bootAfter ? "running" : "starting" } });
      if (path === `/computers/${machine.id}/exec`) {
        const command = String((body as { command: string }).command);
        if (command.includes("LATERDOG_RELEASE_ENV")) return ok({ exitCode: 0, stdout: "started\n" });
        reads += 1;
        return ok({ exitCode: 0, stdout: reads === 1 ? "running\n<<<\n[runner] cloning\n" : `${exit}\n<<<\n${jobLog}` });
      }
      return ok({}, 200);
    },
  };
  return { calls, service };
}

async function drive(service: { fetch(request: Request): Promise<Response> }, limit = 12, over: Record<string, unknown> = {}) {
  let run = { ...newRun({ id: "abcdefabcdef", job: "0a1b2c3d", prs: [510, 511], commit, by: "owner@example.com", tokenSha256: "x", now: Date.parse("2026-12-09T17:00:00Z"), ...over }) };
  let clock = Date.parse("2026-12-09T17:00:00Z");
  for (let i = 0; i < limit && ["asking", "booting", "running"].includes(run.state); i++) {
    clock += 15_000;
    run = await step(run, { call: computersCall(service), secrets, api, now: clock });
  }
  return run;
}

describe("the release runner", () => {
  it("takes pull request numbers and nothing else", () => {
    expect(parseStart({ prs: "510, #511 510" })).toEqual({ program: "train", prs: [510, 511] });
    expect(parseStart({ prs: "main" }).error).toContain("by number");
    expect(parseStart({ prs: "510; rm -rf /" }).error).toBeTruthy();
    expect(parseStart({ prs: "510", program: "release" }).error).toContain("runs train, phone-train, phone-ota");
    expect(parseStart({ prs: "341", program: "phone-train" })).toEqual({ program: "phone-train", prs: [341] });
    expect(parseStart({ program: "phone-ota", message: "  Usage ring fix " })).toEqual({ program: "phone-ota", prs: [], message: "Usage ring fix" });
    expect(parseStart({ program: "phone-ota", message: "" }).error).toContain("say what");
    expect(parseStart({ program: "phone-ota", message: "two\nlines" }).error).toContain("one line");
    expect(parseStart({ program: "phone-ota", message: "x".repeat(201) }).error).toContain("one line");
  });

  it("gives each program only the credentials it needs, under the one name its job reads", () => {
    const env = { GH_TOKEN: "dog-rw", PHONE_GH_TOKEN: "phone-rw", PHONE_READ_TOKEN: "phone-read", EXPO_TOKEN: "expo" };
    expect(secretsFor("train", env)).toEqual({ secrets: { GH_TOKEN: "dog-rw" } });
    expect(secretsFor("phone-train", env)).toEqual({ secrets: { GH_TOKEN: "phone-rw" } });
    expect(secretsFor("phone-ota", env)).toEqual({ secrets: { GH_TOKEN: "phone-read", EXPO_TOKEN: "expo" } });
    expect(secretsFor("phone-ota", { PHONE_READ_TOKEN: "phone-read" })).toEqual({ missing: ["EXPO_TOKEN"] });
    expect(secretsFor("phone-train", { GH_TOKEN: "dog-rw" })).toEqual({ missing: ["PHONE_GH_TOKEN"] });
  });

  it("runs the phone's own train and its update publish from a pinned phone main", () => {
    const train = runnerScript({ run: "abcdefabcdef", job: "0a1b2c3d", commit, prs: [341, 342], api, program: "phone-train" });
    expect(train).toContain("clone --quiet --filter=blob:none --no-checkout 'https://github.com/woodbeary/later-dog-phone.git' repo");
    expect(train).toContain("pnpm --silent train 341 342 --trailer 'Run-By: release runner abcdefabcdef'");
    const ota = runnerScript({ run: "abcdefabcdef", job: "0a1b2c3d", commit, prs: [], api, program: "phone-ota", message: "Usage ring's fix", channel: "gap-proof" });
    expect(ota).toContain(`pnpm --silent ota 'Usage ring'\\''s fix' ${commit} --remote --channel gap-proof`);
    expect(ota).toContain('LATERDOG_OTA_RECEIPTS="$work/receipts"');
    expect(ota).toContain('echo "[receipt]');
    expect(() => runnerScript({ run: "r", job: "0a1b2c3d", commit, prs: [], api, program: "phone-ota", message: "x", channel: null })).toThrow("channel");
  });

  it("follows a phone update to its verdict and keeps what it replaced, so the owner can take it back", async () => {
    const receipt = { kind: "publish", channel: "gap-proof", group: "11111111-2222-3333-4444-555555555555", commit, replaced: { group: "66666666-7777-8888-9999-000000000000", commit: "b".repeat(40) } };
    const jobLog = `ota: gap-proof serves group 66666666\nota: gap-proof serves group 11111111-2222-3333-4444-555555555555 from aaaaaaaaaaaa (runtime 1.0.1, android and ios, published now); receipt x\n[receipt] ${JSON.stringify(receipt)}\n`;
    const { service } = standInComputers({ jobLog });
    const run = await drive(service, 12, { program: "phone-ota", prs: [], message: "fix", channel: "gap-proof" });
    expect(run.state).toBe("landed");
    expect(run.verdict).toContain("gap-proof serves group 11111111-2222-3333-4444-555555555555");
    expect(run.receipt).toEqual({ channel: "gap-proof", group: receipt.group, commit, replaced: receipt.replaced });
    expect(undoLine(run)).toBe("to take it back: pnpm ota rollback --to 66666666-7777-8888-9999-000000000000 --channel gap-proof, from a checkout of the phone repo");
    expect(undoLine({ ...run, channel: "beta" })).toContain("--to 66666666-7777-8888-9999-000000000000, from");
    expect(receiptOf("[receipt] {broken")).toBeNull();
    expect(verdictOf("ota: 0123 does not contain 4567; not publishing\n", 1, "phone-ota")).toEqual({ ok: false, line: "0123 does not contain 4567; not publishing" });
  });

  it("runs the train program of a pinned main commit, never the pull request's own scripts", () => {
    const script = runnerScript({ run: "abcdefabcdef", job: "0a1b2c3d", commit, prs: [510, 511], api });
    expect(script).toContain(`checkout --quiet --detach ${commit}`);
    expect(script).toContain("node scripts/train.mjs 510 511 --trailer 'Run-By: release runner abcdefabcdef'");
    expect(script).toContain(`LATERDOG_COMPUTERS_API="\${LATERDOG_COMPUTERS_API:-${api}}"`);
    expect(script).not.toContain("fixture-github-token");
    expect(() => runnerScript({ run: "r", job: "0a1b2c3d", commit: "main", prs: [1], api })).toThrow("full commit");
  });

  it("hands the run's credentials over in a file the job reads and removes, and starts the job once even when asked twice", () => {
    const command = startCommand({ job: "0a1b2c3d", script: "echo hi", secrets });
    expect(command).toContain("umask 077");
    expect(command.split("\n")[0]).toBe('if [ -e "$HOME/runs/.logs/0a1b2c3d.command" ]; then echo started; exit 0; fi');
    expect(command).toContain("GH_TOKEN='fixture-github-token'");
    const script = runnerScript({ run: "r", job: "0a1b2c3d", commit, prs: [1], api });
    expect(script).toContain('rm -f "$secrets"');
    expect(script).toContain("unset RUNNER_KEY");
  });

  it("takes a machine on the gate line, starts the runner once it runs, follows its log and ends with its verdict", async () => {
    const { calls, service } = standInComputers();
    const run = await drive(service);
    expect(run.state).toBe("landed");
    expect(run.verdict).toBe("landed #510 as abc");
    expect(run.log).toContain("[runner] cloning");
    expect(calls.every((call) => call.line === "gate")).toBe(true);
    expect(calls[0]).toMatchObject({ method: "POST", path: "/task-line/tickets", body: { size: "large", class: "task" } });
    expect(calls.at(-2)).toMatchObject({ method: "DELETE", path: "/task-line/tickets/tkt_aaaaaaaaaaaaaaaa" });
    expect(calls.at(-1)).toMatchObject({ method: "POST", path: "/computers/cmp_runner1/sleep" });
  });

  it("waits in the queue, renewing nothing it does not hold, and reports a refused train", async () => {
    const { service } = standInComputers({ admitNow: false, bootAfter: 3, jobLog: "train: not merged: the gate says FAIL, not PASS\n", exit: 1 });
    const run = await drive(service);
    expect(run.state).toBe("failed");
    expect(run.verdict).toBe("not merged: the gate says FAIL, not PASS");
    expect(run.ticket).toBeNull();
  });

  it("lets the runner's gate reach only the task line and the machines its own tickets gave it", () => {
    expect(proxyDecision({ method: "POST", path: "/task-line/tickets", machines: [] })).toEqual({ ok: true });
    expect(proxyDecision({ method: "POST", path: "/computers/cmp_1/exec", machines: ["cmp_1"] })).toEqual({ ok: true });
    expect(proxyDecision({ method: "POST", path: "/computers/cmp_2/exec", machines: ["cmp_1"] })).toEqual({ refuse: 403 });
    expect(proxyDecision({ method: "DELETE", path: "/computers/cmp_1", machines: ["cmp_1"] })).toEqual({ refuse: 405 });
    expect(proxyDecision({ method: "PUT", path: "/computers/cmp_1/files", machines: ["cmp_1"] })).toEqual({ ok: true });
    expect(proxyDecision({ method: "PUT", path: "/computers/cmp_2/files", machines: ["cmp_1"] })).toEqual({ refuse: 403 });
    expect(proxyDecision({ method: "PUT", path: "/task-line/settings", machines: [] })).toEqual({ refuse: 404 });
    expect(proxyDecision({ method: "POST", path: "/boxes/x", machines: [] })).toEqual({ refuse: 404 });
    expect(machinesFrom({ ticket: { machine: { id: "cmp_9" } } })).toEqual(["cmp_9"]);
    expect(machinesFrom({ ticket: { state: "queued" } })).toEqual([]);
  });

  it("reads progress and keeps the log bounded", () => {
    expect(readProgress("running\n<<<\nline\n")).toEqual({ exit: null, chunk: "line\n" });
    expect(readProgress("3\n<<<\n")).toEqual({ exit: 3, chunk: "" });
    expect(readProgress("garbage")).toBeNull();
    expect(keptLog("x".repeat(LOG_KEEP), "tail").endsWith("tail")).toBe(true);
    expect(keptLog("x".repeat(LOG_KEEP), "tail")).toHaveLength(LOG_KEEP);
    expect(verdictOf("", 23)).toEqual({ ok: false, line: "the runner stopped with exit 23" });
  });

  it("lets only an owner signed in through Cloudflare Access in", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256" };
    const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const token = (claims: Record<string, unknown>) => {
      const unsigned = `${b64({ alg: "RS256", kid: "k1" })}.${b64(claims)}`;
      return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(privateKey).toString("base64url")}`;
    };
    const now = Date.parse("2026-12-09T17:00:00Z");
    const ask = (jwt: string, over = {}) => accessEmail(new Request("https://release.later.dog/", { headers: { "cf-access-jwt-assertion": jwt } }), { team: "team", audience: "aud1", owners: ["owner@example.com"], keys: async () => [jwk], now, ...over });
    const good = { aud: ["aud1"], email: "Owner@example.com", exp: now / 1000 + 60 };
    expect(await ask(token(good))).toEqual({ email: "owner@example.com" });
    expect((await ask(token({ ...good, email: "dog@example.com" }))).refuse).toContain("may not start trains");
    expect((await ask(token({ ...good, aud: ["other"] }))).refuse).toContain("another application");
    expect((await ask(token({ ...good, exp: now / 1000 - 1 }))).refuse).toContain("expired");
    expect((await ask(`${token(good).slice(0, -4)}AAAA`)).refuse).toContain("does not verify");
    expect((await ask("")).refuse).toContain("sign in");
    expect((await ask(token(good), { audience: "" })).refuse).toContain("not behind Cloudflare Access");
  });

  it("shows runs in plain words and escapes what it shows", () => {
    const run = { ...newRun({ id: "abcdefabcdef", job: "0a1b2c3d", prs: [510], commit, by: "o@e.com", tokenSha256: "x" }), log: "<script>x</script>" };
    expect(runPage(run)).toContain("&lt;script&gt;");
    expect(runPage(run)).toContain('http-equiv="refresh"');
    expect(listPage([run], "at most <12>")).toContain("at most &lt;12&gt;");
    expect(listPage([{ ...run, program: "phone-ota", prs: [], message: "<b>fix</b>" }])).toContain("Phone update: &lt;b&gt;fix&lt;/b&gt;");
    expect(listPage([])).toContain('value="phone-ota"');
  });
});
