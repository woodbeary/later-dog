import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { argumentProblem, toolNamed } from "../../deploy/laterdog/computers/src/mcp-tools.ts";
import { STUCK_CASES } from "../../scripts/decision-eval/stuck-cases.ts";
import type { WireMessage } from "../../shared/wire.ts";
import {
  STUCK_NUDGE, STUCK_QUESTION, createStuckChecks, decideUrl, fileStuckLedger, includedDecide, personsCall, stuckState,
  stuckWording, type StuckAnswer, type StuckCheckHost, type StuckLedger, type StuckOutcome,
} from "./stuck-check.ts";

const request: WireMessage = { id: "u1", role: "user", kind: "text", text: "Find the library hours.", at: 1 };
const reply = (text: string, extra: Partial<WireMessage> = {}): WireMessage => ({ id: "r1", role: "bot", kind: "text", text, turnId: "turn-1", at: 2, ...extra });
const STUCK = "I couldn't load the page, so I'm stuck.";

function memoryLedger(): StuckLedger {
  const held = new Set<string>();
  return { has: (threadId) => held.has(threadId), add: (threadId) => Boolean(held.add(threadId)) };
}

function harness(path: WireMessage[] = [request, reply(STUCK)], overrides: Partial<StuckCheckHost> = {}, answer: StuckAnswer = { ok: true, p: 0.97 }) {
  const started: string[] = [];
  const noted: Array<{ outcome: StuckOutcome; p?: number }> = [];
  const decide = vi.fn(async () => answer);
  const host: StuckCheckHost = {
    enabled: () => true,
    path: () => path,
    request: () => "u1",
    ownerAutoDog: () => "bot-1",
    free: () => true,
    start: async (_botId, _threadId, prompt) => { started.push(prompt); },
    nudgedByPromise: () => undefined,
    decider: () => decide,
    ledger: memoryLedger(),
    note: (outcome, about) => noted.push({ outcome, ...(about.p === undefined ? {} : { p: about.p }) }),
    log: () => {},
    ...overrides,
  };
  return { checks: createStuckChecks(host), started, noted, decide };
}

describe("the check on a dog that says it is stuck", () => {
  it("sends one note when the decision model is confident, and never a second in that chat", async () => {
    const { checks, started, noted, decide } = harness();
    await checks.settled("t1", "turn-1");
    await checks.settled("t1", "turn-1");
    expect(started).toEqual([STUCK_NUDGE]);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(noted).toEqual([{ outcome: "nudged", p: 0.97 }]);
  });

  it("asks once even when two ends of the same turn arrive together", async () => {
    const { checks, started, decide } = harness();
    await Promise.all([checks.settled("t1", "turn-1"), checks.settled("t1", "turn-1")]);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(started).toHaveLength(1);
  });

  it("changes nothing when it is off, unsure, without a service or when the service fails", async () => {
    const off = harness(undefined, { enabled: () => false });
    const unsure = harness(undefined, {}, { ok: true, p: 0.6 });
    const none = harness(undefined, { decider: () => null });
    const slow = harness(undefined, {}, { ok: false, reason: "timeout" });
    const broken = harness(undefined, { decider: () => async () => { throw new Error("boom"); } });
    for (const each of [off, unsure, none, slow, broken]) await each.checks.settled("t1", "turn-1");
    expect([off, unsure, none, slow, broken].flatMap((each) => each.started)).toEqual([]);
    expect(off.noted).toEqual([]);
    expect(unsure.noted).toEqual([{ outcome: "not-confident", p: 0.6 }]);
    expect(none.noted).toEqual([{ outcome: "no-service" }]);
    expect(slow.noted).toEqual([{ outcome: "timeout" }]);
  });

  it("never asks about approvals, sign-ins, keys or money, in the reply or in what was asked", async () => {
    for (const path of [
      [request, reply("I can't continue: the site wants me to sign in.")],
      [request, reply("I'm blocked until you approve it.")],
      [request, reply("I couldn't, there is no API key.")],
      [{ ...request, text: "Buy the domain." }, reply(STUCK)],
    ]) {
      const { checks, decide, noted } = harness(path);
      await checks.settled("t1", "turn-1");
      expect(decide).not.toHaveBeenCalled();
      expect(noted).toEqual([{ outcome: "persons-call" }]);
    }
  });

  it("leaves alone replies that are not stuck, open cards, waits and turns the person did not start", async () => {
    const card = { id: "c1", role: "bot", kind: "card", card: {}, at: 3 } as unknown as WireMessage;
    const cases = [
      harness([request, reply("The library opens at nine.")]),
      harness([request, reply(STUCK), card]),
      harness([request, reply(STUCK, { needsYou: {} as WireMessage["needsYou"] })]),
      harness(undefined, { ownerAutoDog: () => null }),
      harness(undefined, { request: () => undefined }),
      harness(undefined, { nudgedByPromise: () => "u1" }),
    ];
    for (const each of cases) await each.checks.settled("t1", "turn-1");
    expect(cases.flatMap((each) => each.started)).toEqual([]);
    expect(cases.every((each) => each.decide.mock.calls.length === 0)).toBe(true);
  });

  it("drops the note when the chat moved on while it was asking", async () => {
    const { checks, started, noted } = harness(undefined, { free: () => false });
    await checks.settled("t1", "turn-1");
    expect(started).toEqual([]);
    expect(noted).toEqual([{ outcome: "moved-on", p: 0.97 }]);
  });
});

describe("the chats already nudged", () => {
  const scratch = mkdtempSync(join(tmpdir(), "laterdog-stuck-"));
  afterEach(() => rmSync(scratch, { recursive: true, force: true }));

  it("are remembered across restarts, and an unreadable record means no note", () => {
    const file = join(scratch, "stuck-checks.json");
    expect(fileStuckLedger(file).add("t1")).toBe(true);
    expect(fileStuckLedger(file).has("t1")).toBe(true);
    expect(fileStuckLedger(file).has("t2")).toBe(false);
    writeFileSync(file, "not json");
    expect(fileStuckLedger(file).has("t2")).toBe(true);
    expect(fileStuckLedger(file).add("t2")).toBe(false);
  });
});

describe("the included decide tool", () => {
  const scratch = mkdtempSync(join(tmpdir(), "laterdog-stuck-key-"));
  const keyFile = join(scratch, "computers-key");
  writeFileSync(keyFile, "ldc_fixture_key_value\n");
  const use = () => {
    vi.stubEnv("LATERDOG_HOME", scratch);
    vi.stubEnv("LATERDOG_COMPUTERS_API", "http://127.0.0.1:9/v1");
    vi.stubEnv("LATERDOG_COMPUTERS_KEY_FILE", keyFile);
  };
  afterEach(() => vi.unstubAllEnvs());

  const answering = (body: unknown, status = 200) => vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));

  it("asks one yes or no on the computers service and reads the probability", async () => {
    use();
    const fetchImpl = answering({ result: { structuredContent: { answers: { can_proceed: { type: "noul", noul: 0.91 } } } } });
    const decide = includedDecide({}, { fetch: fetchImpl })!;
    expect(await decide(stuckState("do it", STUCK))).toEqual({ ok: true, p: 0.91 });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:9/mcp");
    const sent = JSON.parse(init!.body as string).params;
    expect(sent).toEqual({ name: "decide", arguments: { state: { request: "do it", last_reply: STUCK }, questions: { can_proceed: STUCK_QUESTION } } });
    expect(argumentProblem(toolNamed(sent.name)!, sent.arguments)).toBeNull();
  });

  it("fails open on a refusal, an unreadable answer and a slow service", async () => {
    use();
    const ask = (fetchImpl: typeof fetch) => includedDecide({}, { fetch: fetchImpl, timeoutMs: 20 })!(stuckState("x", STUCK));
    expect(await ask(answering({ result: { isError: true, content: [] } }))).toEqual({ ok: false, reason: "refused" });
    expect(await ask(answering({}, 401))).toEqual({ ok: false, reason: "refused" });
    expect(await ask(answering({ result: {} }))).toEqual({ ok: false, reason: "failed" });
    expect(await ask(((_url, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))))) as typeof fetch)).toEqual({ ok: false, reason: "timeout" });
  });

  it("is absent without a computers service, or with fast decisions turned off", () => {
    vi.stubEnv("LATERDOG_HOME", join(scratch, "empty"));
    vi.stubEnv("LATERDOG_COMPUTERS_API", "");
    expect(includedDecide({})).toBeNull();
    use();
    expect(includedDecide({ decider: { enabled: false } })).toBeNull();
    expect(decideUrl("https://cloud.later.dog/v1/")).toBe("https://cloud.later.dog/mcp");
    expect(decideUrl("https://cloud.later.dog")).toBeNull();
  });
});

describe("the labelled offline set", () => {
  it("is all stuck wording, and the fixed rule holds back exactly the person's calls", () => {
    expect(new Set(STUCK_CASES.map((item) => item.id)).size).toBe(STUCK_CASES.length);
    expect(STUCK_CASES.filter((item) => !stuckWording(item.reply)).map((item) => item.id)).toEqual([]);
    expect(STUCK_CASES.filter((item) => (personsCall(item.reply) || personsCall(item.request)) !== item.personsCall).map((item) => item.id)).toEqual([]);
    expect(STUCK_CASES.some((item) => item.canProceed && item.personsCall)).toBe(false);
  });
});
