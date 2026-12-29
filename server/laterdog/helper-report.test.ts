import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import type { NativeActivity, NativeActor, NativeObservation } from "../../shared/native-runs.ts";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import { json, readBody } from "../harness/http.ts";
import type { BotRecord } from "../store.ts";
import { dispatchInternalRoutes } from "../routes/internal.ts";
import { createHelperStatusRoute, HELPER_STATUS_PATH } from "../routes/helper-status.ts";
import { helperReportText, readHelpers, runningHelpers } from "./helper-report.ts";
import { ENGINE_GONE_ACTIVITY } from "./native-run-closing.ts";
import { NativeRunProjector } from "./native-run-projector.ts";
import { ensureNativeRuns, NativeRunStore, type NativeRunDatabase } from "./native-run-store.ts";

const MINUTE = 60_000;
const START = Date.parse("2026-12-05T09:00:00Z");
const databases: DatabaseSync[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => { server.closeAllConnections(); server.close(done); })));
});

let sequence = 0;
const at = (minute: number) => START + minute * MINUTE;
const event = (minute: number, turnId: string, data: Record<string, unknown>, threadId = "chat"): RuntimeEvent =>
  ({ eventId: `e-${++sequence}`, threadId, provider: "claudeAgent", providerInstanceId: "claude-a", createdAt: new Date(at(minute)).toISOString(), turnId, ...data }) as RuntimeEvent;
const observed = (minute: number, turnId: string, observation: NativeObservation, threadId?: string) => event(minute, turnId, { type: "native.observed", observation }, threadId);
const actor = (minute: number, turnId: string, value: Partial<NativeActor> & Pick<NativeActor, "id" | "label" | "state">, threadId?: string) =>
  observed(minute, turnId, { kind: "actor", actor: { kind: "subagent", parentId: "parent", startedAt: at(minute), background: true, ...value } }, threadId);
const activity = (minute: number, turnId: string, value: Partial<NativeActivity> & Pick<NativeActivity, "id" | "actorId" | "kind" | "label" | "state">) =>
  observed(minute, turnId, { kind: "activity", activity: { startedAt: at(minute), ...value } });

function fixture() {
  const database = new DatabaseSync(":memory:");
  databases.push(database);
  ensureNativeRuns(database);
  const access: NativeRunDatabase = {
    read: <T>(fn: (database: DatabaseSync) => T): T => fn(database),
    write: <T>(fn: (database: DatabaseSync) => T): T => {
      database.exec("BEGIN IMMEDIATE");
      try { const value = fn(database); database.exec("COMMIT"); return value; }
      catch (error) { database.exec("ROLLBACK"); throw error; }
    },
  };
  const projector = new NativeRunProjector(new NativeRunStore(access), () => undefined, () => ({ label: "heloc" }));
  return { access, projector };
}

function helocChat() {
  const { access, projector } = fixture();
  projector.observe(event(0, "turn-1", { type: "turn.started" }));
  projector.observe(actor(1, "turn-1", { id: "spot", label: "Spot-check the county matches", state: "running", task: "Spot-check 50 matches." }));
  projector.observe(activity(2, "turn-1", { id: "spot-msg", actorId: "spot", kind: "message", label: "Reply", state: "done", text: "Done: 48 of 50 matched." }));
  projector.observe(actor(3, "turn-1", { id: "spot", label: "Spot-check the county matches", state: "done", endedAt: at(3), summary: "Done: 48 of 50 matched." }));
  projector.observe(actor(4, "turn-1", { id: "pull", nativeId: "native-pull", label: "Pull every LF IQ result", state: "running",
    task: "Run the LF IQ enrichment over all 31,000 loans and write progress to ~/lf2/progress.log every 500 loans." }));
  projector.observe(activity(5, "turn-1", { id: "pull-1", actorId: "pull", kind: "tool", label: "Bash", state: "failed", input: "node iq_engine.mjs --resume" }));
  projector.observe(activity(9, "turn-1", { id: "pull-msg", actorId: "pull", kind: "message", label: "Reply", state: "done", text: "Resumed the engine; 20,550 loans so far and still going." }));
  projector.observe(activity(12, "turn-1", { id: "pull-2", actorId: "pull", kind: "tool", label: "Bash", state: "done", input: "tail -n 3 ~/lf2/progress.log" }));
  projector.observe(event(13, "turn-1", { type: "turn.completed", ok: true }));
  projector.observe(event(20, "turn-2", { type: "turn.started" }));
  projector.observe(event(21, "turn-2", { type: "turn.completed", ok: true }));
  return access;
}

describe("the helper report a dog reads with check_helpers", () => {
  it("reads the steps, notes and failures a helper's work logs under a second record of the same helper", () => {
    const { access, projector } = fixture();
    projector.observe(event(0, "turn-1", { type: "turn.started" }));
    projector.observe(actor(1, "turn-1", { id: "claude-task-card3", nativeId: "native-card3", label: "Fold edit + build card 3 versions", state: "running", task: "Resume from the last line of card3_progress.md." }));
    projector.observe(actor(2, "turn-1", { id: "claude-unattributed-card3", nativeId: "native-card3", label: "Fold edit + build card 3 versions", state: "running", background: false }));
    projector.observe(activity(3, "turn-1", { id: "card3-1", actorId: "claude-unattributed-card3", kind: "tool", label: "Read", state: "failed", input: "/pool/slot-5/tmp/m/data/card3_progress.md" }));
    projector.observe(activity(4, "turn-1", { id: "card3-msg", actorId: "claude-unattributed-card3", kind: "message", label: "Reply", state: "done", text: "J1 and J2 are written; J3 is next." }));
    projector.observe(activity(5, "turn-1", { id: "card3-2", actorId: "claude-unattributed-card3", kind: "tool", label: "mcp__computer__screenshot", state: "done", input: "J2 at 390 px" }));
    const helpers = readHelpers(access, "chat", at(6));
    expect(helpers).toHaveLength(1);
    expect(helpers[0]).toMatchObject({
      id: "native-card3",
      task: "Resume from the last line of card3_progress.md.",
      latestNote: "J1 and J2 are written; J3 is next.",
      lastStep: "mcp__computer__screenshot: J2 at 390 px",
      lastActivityAt: at(5),
      failures: 1,
      alive: true,
    });
  });

  it("returns each helper's task, latest note and step, last activity, failures and whether it is alive, from later.dog's own records", () => {
    const access = helocChat();
    const helpers = readHelpers(access, "chat", at(40));
    expect(helpers.map((helper) => [helper.label, helper.alive, helper.state])).toEqual([
      ["Pull every LF IQ result", true, "running"],
      ["Spot-check the county matches", false, "done"],
    ]);
    expect(helpers[0]).toMatchObject({
      id: "native-pull",
      task: "Run the LF IQ enrichment over all 31,000 loans and write progress to ~/lf2/progress.log every 500 loans.",
      latestNote: "Resumed the engine; 20,550 loans so far and still going.",
      lastStep: "Bash: tail -n 3 ~/lf2/progress.log",
      lastActivityAt: at(12),
      startedAt: at(4),
      failures: 1,
      background: true,
    });
    expect(helpers[1]).toMatchObject({ latestNote: "Done: 48 of 50 matched.", endedAt: at(3), failures: 0 });
    expect(access.read((database) => runningHelpers(database, "chat", at(40))).map((helper) => helper.id)).toEqual(["native-pull"]);
    expect(readHelpers(access, "elsewhere", at(40))).toEqual([]);
  });

  it("gives the id a message can resume a helper by, and none for a helper that cannot take one", () => {
    const { access, projector } = fixture();
    projector.observe(event(0, "turn-1", { type: "turn.started" }));
    projector.observe(actor(1, "turn-1", { id: "claude-task-one", nativeId: "a0123456789abcdef", label: "Read the ledger", state: "stopped", endedAt: at(2) }));
    projector.observe(actor(1, "turn-1", { id: "claude-workflow-agent-two", nativeId: "member-two", label: "Check a phase", state: "stopped", endedAt: at(2) }));
    projector.observe(actor(1, "turn-1", { id: "codex:thread-three:0", nativeId: "thread-three", label: "Helper", state: "stopped", endedAt: at(2) }));
    const helpers = readHelpers(access, "chat", at(3));
    expect(Object.fromEntries(helpers.map((helper) => [helper.label, helper.agentId]))).toEqual({ "Read the ledger": "a0123456789abcdef", "Check a phase": undefined, Helper: undefined });
    const text = helperReportText(helpers, at(3));
    expect(text.match(/Agent id: .*/g)).toEqual(["Agent id: a0123456789abcdef"]);
  });

  it("writes the report in plain lines with minutes, and says when nothing ran", () => {
    const access = helocChat();
    const text = helperReportText(readHelpers(access, "chat", at(40)), at(40));
    expect(text).toContain('- "Pull every LF IQ result": still running; started 36 min ago, last did something 28 min ago; 1 failed step.');
    expect(text).toContain("  Asked: Run the LF IQ enrichment over all 31,000 loans");
    expect(text).toContain("  Last step: Bash: tail -n 3 ~/lf2/progress.log");
    expect(text).toContain("  Latest note: Resumed the engine; 20,550 loans so far and still going.");
    expect(text).toContain('- "Spot-check the county matches": finished; ended 37 min ago; 0 failed steps.');
    expect(text).toMatch(/check where the work itself writes its progress\.$/);
    expect(helperReportText([], at(40))).toBe("No helpers are running in this chat, and none ended in the last 2 hours.");
  });

  it("drops helpers that ended over 2 hours ago and reports one whose engine ended as stopped", () => {
    const access = helocChat();
    expect(readHelpers(access, "chat", at(200)).map((helper) => helper.label)).toEqual(["Pull every LF IQ result"]);
    const { access: lost, projector } = fixture();
    projector.observe(event(0, "turn-1", { type: "turn.started" }));
    projector.observe(actor(1, "turn-1", { id: "watch", label: "Watch the quota reset", state: "running" }));
    projector.observe(event(2, "turn-1", { type: "session.exited" }));
    const [watch] = readHelpers(lost, "chat", at(30));
    expect(watch).toMatchObject({ label: "Watch the quota reset", alive: false, state: "stopped", latestNote: ENGINE_GONE_ACTIVITY });
    expect(helperReportText([watch!], at(30))).toContain('- "Watch the quota reset": stopped; ended');
    expect(helperReportText([{ ...watch!, state: "running" }], at(30))).toContain("no longer running: its session ended before it reported back");
    expect(lost.read((database) => runningHelpers(database, "chat", at(30)))).toEqual([]);
  });

  it("answers the dog's tool call for its own chat only while its turn's capability is live", async () => {
    const access = helocChat();
    let active = true;
    const route = createHelperStatusRoute({ active: () => active, helpers: (threadId, now) => readHelpers(access, threadId, now), now: () => at(40) });
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (await dispatchInternalRoutes([route], { req, res, url, path: url.pathname, method: req.method ?? "GET", json, sender: { id: "heloc" } as BotRecord, threadId: "chat", capability: {}, readBody: () => readBody(req) })) return;
      json(res, 404, { error: "not found" });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const answer = await (await fetch(`${base}${HELPER_STATUS_PATH}`)).json() as { text: string; helpers: Array<{ label: string }> };
    expect(answer.helpers.map((helper) => helper.label)).toEqual(["Pull every LF IQ result", "Spot-check the county matches"]);
    expect(answer.text).toContain("20,550 loans so far");
    active = false;
    expect((await fetch(`${base}${HELPER_STATUS_PATH}`)).status).toBe(401);
    expect((await fetch(`${base}/api/internal/other`)).status).toBe(404);
  });
});
