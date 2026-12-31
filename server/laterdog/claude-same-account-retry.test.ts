import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { ClaudeDriver } from "../drivers/claude.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { claudeHomeSignInStamp, claudeSignedInAtHome } from "./claude-fresh-sign-in.ts";
import { claudeSignInRefresh } from "./claude-sign-in-refresh.ts";
import { CONTINUE_AFTER_RESET } from "./account-battery.ts";
import { bindDiagnostics, flushDiagnostics, readDiagnostics } from "./diagnostics-journal.ts";
import { readJsonLines } from "../testing/json-lines.ts";

vi.mock("./claude-fresh-sign-in.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./claude-fresh-sign-in.ts")>();
  return { ...real, claudeSignedInAtHome: vi.fn(() => false), claudeHomeSignInStamp: vi.fn(() => null) };
});

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");
const ENV_NAMES = ["FAKE_CLAUDE_TOOL_CALLS", "FAKE_CLAUDE_REVOKED_GATE", "FAKE_CLAUDE_VERSION", "FAKE_CLAUDE_MODE", "FAKE_CLAUDE_SLOW_FINISH_GATE", "FAKE_CLAUDE_LATE_STEER_GATE", "FAKE_CLAUDE_STEER_RECEIVED", "FAKE_CLAUDE_REVOKED_LATE_ONLY", "FAKE_CLAUDE_REVOKED_HELPER", "FAKE_CLAUDE_REVOKED_RECOVERS", "FAKE_CLAUDE_REFRESH_LOCK_FAILS", "FAKE_CLAUDE_REFRESH_LOCK_STATE", "FAKE_CLAUDE_REVOKED_FAILS", "FAKE_CLAUDE_REVOKED_STATE", "FAKE_CLAUDE_PROMPTS", "FAKE_CLAUDE_RETRY_SCALE"];

describe("a sign-in error on one copy of an account that is still signed in", () => {
  let scratch: string;
  let instance: ProviderInstance;
  let recorder: EventRecorder;

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "laterdog-same-account-retry-"));
    bindDiagnostics(scratch);
  });

  afterEach(async () => {
    for (const name of ENV_NAMES) delete process.env[name];
    vi.mocked(claudeSignedInAtHome).mockReset().mockReturnValue(false);
    vi.mocked(claudeHomeSignInStamp).mockReset().mockReturnValue(null);
    recorder?.stop();
    await instance?.dispose();
    bindDiagnostics(null);
    await removeTempDir(scratch);
  });

  const stamped = (sends: number) => Date.now() + 8 * 60 * 60_000 + sends * 1_000;
  const create = async (failures: { lock?: number; revoked?: number }) => {
    if (failures.lock) {
      process.env.FAKE_CLAUDE_REFRESH_LOCK_FAILS = String(failures.lock);
      process.env.FAKE_CLAUDE_REFRESH_LOCK_STATE = join(scratch, "refresh-lock-state");
    }
    if (failures.revoked) {
      process.env.FAKE_CLAUDE_REVOKED_FAILS = String(failures.revoked);
      process.env.FAKE_CLAUDE_REVOKED_STATE = join(scratch, "revoked-state");
    }
    process.env.FAKE_CLAUDE_PROMPTS = join(scratch, "prompts.jsonl");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    instance = await ClaudeDriver.create({
      instanceId: "abel",
      displayName: "abel",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "acceptEdits" },
    });
    recorder = recordEvents(instance.adapter);
  };
  const prompts = () => existsSync(join(scratch, "prompts.jsonl"))
    ? readJsonLines(join(scratch, "prompts.jsonl")).map((prompt) => prompt.message.content)
    : [];
  const errors = () => recorder.events.filter((event) => event.type === "runtime.error");
  const retriedSame = async () => {
    await flushDiagnostics(scratch);
    return (await readDiagnostics(scratch, { since: 0, limit: 50, kind: "account.retried-same" })).map((entry) => entry.fields);
  };
  const finish = async (threadId: string, text: string) => {
    const { turnId } = await instance.adapter.sendTurn({ threadId, text });
    return recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
  };

  it("starts a fresh engine on the same account once the refresh-lock retries run out, and answers with no sign-in line", async () => {
    await create({ lock: 3 });
    expect(await finish("t-lock", "Check the rates")).toMatchObject({ ok: true });
    expect(prompts()).toEqual(["Check the rates", "Check the rates", "Check the rates", "Check the rates"]);
    expect(errors()).toEqual([]);
    expect(recorder.events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
    expect(await retriedSame()).toEqual([{ account: "abel", cause: "refresh-lock-busy", outcome: "ok", stopReason: "end_turn" }]);
  });

  it("starts a fresh engine on the same account after a revoked copy while the home still holds the sign-in, with no sign-in line", async () => {
    vi.mocked(claudeSignedInAtHome).mockReturnValue(true);
    await create({ revoked: 1 });
    expect(await finish("t-revoked", "Check the rates")).toMatchObject({ ok: true });
    expect(vi.mocked(claudeSignedInAtHome)).toHaveBeenCalledWith("abel", expect.any(Object));
    expect(prompts()).toEqual(["Check the rates", "Check the rates"]);
    expect(errors()).toEqual([]);
    expect(JSON.stringify(recorder.events.filter((event) => event.type !== "native.observed"))).not.toContain("OAuth token revoked");
    expect(await retriedSame()).toEqual([{ account: "abel", cause: "token-revoked", outcome: "ok", stopReason: "end_turn" }]);
  });

  it("falls back to the sign-in line when the fresh engine is refused the same way", async () => {
    vi.mocked(claudeSignedInAtHome).mockReturnValue(true);
    await create({ revoked: 2 });
    expect(await finish("t-twice", "Check the rates")).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(prompts()).toEqual(["Check the rates", "Check the rates"]);
    expect(errors()).toEqual([expect.objectContaining({ setup: true, cause: "token-revoked" })]);
    expect(await retriedSame()).toEqual([{ account: "abel", cause: "token-revoked", outcome: "failed-again", stopReason: "auth_required" }]);
  });

  it("falls back to the sign-in line when the fresh engine also finds the refresh lock busy", async () => {
    await create({ lock: 4 });
    expect(await finish("t-lock-twice", "Check the rates")).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(prompts()).toHaveLength(4);
    expect(errors()).toEqual([expect.objectContaining({ message: "abel needs signing in again.", setup: true, cause: "refresh-lock-busy" })]);
  });

  it("waits for a sign-in being renewed at the moment of the refusal, then carries on with no sign-in line", async () => {
    vi.mocked(claudeHomeSignInStamp).mockReturnValue(stamped(0));
    const ensure = vi.spyOn(claudeSignInRefresh, "ensure").mockResolvedValue("renewed");
    vi.mocked(claudeSignedInAtHome).mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValue(true);
    await create({ revoked: 1 });
    expect(await finish("t-renewing", "Check the rates")).toMatchObject({ ok: true });
    expect(ensure).toHaveBeenCalled();
    ensure.mockRestore();
    expect(prompts()).toEqual(["Check the rates", "Check the rates"]);
    expect(errors()).toEqual([]);
  });

  it("retries again in the same turn once the sign-in has been renewed since the last retry", async () => {
    vi.mocked(claudeSignedInAtHome).mockReturnValue(true);
    const signedInAt = Date.now();
    vi.mocked(claudeHomeSignInStamp).mockImplementation(() => signedInAt + 8 * 60 * 60_000 + prompts().length * 1_000);
    await create({ revoked: 2 });
    expect(await finish("t-long", "Check the rates")).toMatchObject({ ok: true });
    expect(prompts()).toHaveLength(3);
    expect(errors()).toEqual([]);
  });

  it("says once that the account needs signing in when the same sign-in is refused twice", async () => {
    vi.mocked(claudeSignedInAtHome).mockReturnValue(true);
    vi.mocked(claudeHomeSignInStamp).mockReturnValue(stamped(0));
    await create({ revoked: 2 });
    expect(await finish("t-gone", "Check the rates")).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(prompts()).toEqual(["Check the rates", "Check the rates"]);
    expect(errors()).toEqual([expect.objectContaining({ message: "abel needs signing in again. Sign in to Claude to carry on.", setup: true, cause: "token-revoked" })]);
    expect(await retriedSame()).toEqual([{ account: "abel", cause: "token-revoked", outcome: "no-new-sign-in" }]);
  });

  it("stops retrying after three in an hour, however often the sign-in changes", async () => {
    vi.mocked(claudeSignedInAtHome).mockReturnValue(true);
    const signedInAt = Date.now();
    vi.mocked(claudeHomeSignInStamp).mockImplementation(() => signedInAt + 8 * 60 * 60_000 + prompts().length * 1_000);
    await create({ revoked: 9 });
    expect(await finish("t-cap", "Check the rates")).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(prompts()).toHaveLength(4);
    expect(errors()).toHaveLength(1);
  });

  it("leaves a helper's refused call to the helper", async () => {
    process.env.FAKE_CLAUDE_REVOKED_HELPER = "1";
    await create({ revoked: 1 });
    expect(await finish("t-helper", "Check the rates")).toMatchObject({ ok: true });
    expect(prompts()).toEqual(["Check the rates"]);
    expect(errors()).toEqual([]);
  });

  it("does not run a turn again when it finished after a refusal", async () => {
    process.env.FAKE_CLAUDE_REVOKED_RECOVERS = "1";
    vi.mocked(claudeSignedInAtHome).mockReturnValue(true);
    await create({ revoked: 1 });
    expect(await finish("t-recovered", "Check the rates")).toMatchObject({ ok: true });
    expect(prompts()).toEqual(["Check the rates"]);
    expect(errors()).toEqual([]);
  });

  it("does not start again on a refused sign-in that is nearly over before it has been renewed", async () => {
    let renewed = false;
    const soon = Date.now() + 3 * 60_000;
    const later = Date.now() + 8 * 60 * 60_000;
    const ensure = vi.spyOn(claudeSignInRefresh, "ensure").mockImplementation(async () => { renewed = true; return "renewed"; });
    vi.mocked(claudeSignedInAtHome).mockReturnValue(true);
    vi.mocked(claudeHomeSignInStamp).mockImplementation(() => renewed ? later : soon);
    await create({ revoked: 1 });
    expect(await finish("t-nearly-over", "Check the rates")).toMatchObject({ ok: true });
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(errors()).toEqual([]);
    ensure.mockRestore();
  });

  it("ends a stopped turn at once while a renewal is still running", async () => {
    const ensure = vi.spyOn(claudeSignInRefresh, "ensure").mockImplementation(() => new Promise<never>(() => {}));
    vi.mocked(claudeHomeSignInStamp).mockReturnValue(Date.now() + 60_000);
    await create({ revoked: 1 });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-stop", text: "Check the rates" });
    await vi.waitFor(() => expect(ensure).toHaveBeenCalled(), { timeout: 10_000 });
    await instance.adapter.interruptTurn("t-stop");
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: false, stopReason: "interrupted" });
    await expect(instance.adapter.steer!("t-stop", "and the fees")).resolves.toBe("refused");
    expect(errors()).toEqual([]);
    ensure.mockRestore();
  });

  it("carries on after an answered turn without asking the answered question again", async () => {
    process.env.FAKE_CLAUDE_VERSION = "2.1.284";
    process.env.FAKE_CLAUDE_MODE = "slow";
    process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = join(scratch, "answer");
    process.env.FAKE_CLAUDE_LATE_STEER_GATE = join(scratch, "late");
    process.env.FAKE_CLAUDE_STEER_RECEIVED = join(scratch, "received");
    process.env.FAKE_CLAUDE_REVOKED_LATE_ONLY = "1";
    process.env.FAKE_CLAUDE_TOOL_CALLS = "[]";
    writeFileSync(join(scratch, "late"), "go");
    vi.mocked(claudeSignedInAtHome).mockReturnValue(true);
    await create({ revoked: 1 });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-waiting", text: "Check the rates" });
    await expect(instance.adapter.steer!("t-waiting", "and the fees")).resolves.toBe("steered");
    await vi.waitFor(() => expect(existsSync(join(scratch, "received"))).toBe(true), { timeout: 10_000 });
    writeFileSync(join(scratch, "answer"), "go");
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    const sent = prompts().map((content) => JSON.stringify(content));
    expect(sent).toHaveLength(3);
    expect(sent[2]).toContain(JSON.stringify(CONTINUE_AFTER_RESET).slice(1, 40));
    expect(errors()).toEqual([]);
  });

  it("hands a message the refused engine never read to the new engine", async () => {
    process.env.FAKE_CLAUDE_VERSION = "2.1.284";
    process.env.FAKE_CLAUDE_MODE = "slow";
    process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = join(scratch, "answer");
    process.env.FAKE_CLAUDE_REVOKED_GATE = join(scratch, "refuse");
    process.env.FAKE_CLAUDE_STEER_RECEIVED = join(scratch, "received");
    vi.mocked(claudeSignedInAtHome).mockReturnValue(true);
    await create({ revoked: 1 });
    const read = vi.fn();
    const received = () => vi.waitFor(() => expect(existsSync(join(scratch, "received"))).toBe(true), { timeout: 10_000 });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-unread", text: "Check the rates" });
    await expect(instance.adapter.steer!("t-unread", "and the fees", undefined, read)).resolves.toBe("steered");
    await received();
    rmSync(join(scratch, "received"));
    writeFileSync(join(scratch, "refuse"), "go");
    await received();
    writeFileSync(join(scratch, "answer"), "go");
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    expect(JSON.stringify(recorder.events)).toContain("steered: and the fees");
    expect(read).toHaveBeenCalledTimes(1);
    expect(errors()).toEqual([]);
  });

  it("leaves a message sent while it waits for the new sign-in to the queue, and still hands the earlier one on", async () => {
    process.env.FAKE_CLAUDE_VERSION = "2.1.284";
    process.env.FAKE_CLAUDE_MODE = "slow";
    process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = join(scratch, "answer");
    process.env.FAKE_CLAUDE_REVOKED_GATE = join(scratch, "refuse");
    process.env.FAKE_CLAUDE_STEER_RECEIVED = join(scratch, "received");
    let renewed = false;
    let renew = () => {};
    const ensure = vi.spyOn(claudeSignInRefresh, "ensure").mockImplementation(() => new Promise((resolve) => { renew = () => { renewed = true; resolve("renewed"); }; }));
    vi.mocked(claudeSignedInAtHome).mockImplementation(() => renewed);
    vi.mocked(claudeHomeSignInStamp).mockReturnValue(stamped(0));
    await create({ revoked: 1 });
    const first = vi.fn();
    const received = () => vi.waitFor(() => expect(existsSync(join(scratch, "received"))).toBe(true), { timeout: 10_000 });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-both", text: "Check the rates" });
    await expect(instance.adapter.steer!("t-both", "and the fees", undefined, first)).resolves.toBe("steered");
    await received();
    rmSync(join(scratch, "received"));
    writeFileSync(join(scratch, "refuse"), "go");
    await vi.waitFor(() => expect(ensure).toHaveBeenCalled(), { timeout: 10_000 });
    await expect(instance.adapter.steer!("t-both", "and the taxes")).resolves.toBe("refused");
    renew();
    await received();
    writeFileSync(join(scratch, "answer"), "go");
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    expect(JSON.stringify(recorder.events)).toContain("steered: and the fees");
    expect(JSON.stringify(recorder.events)).not.toContain("and the taxes");
    expect(first).toHaveBeenCalledTimes(1);
    expect(errors()).toEqual([]);
    ensure.mockRestore();
  });

  it("does not send a message again on an engine that cannot say whether it read it", async () => {
    process.env.FAKE_CLAUDE_MODE = "slow";
    process.env.FAKE_CLAUDE_REVOKED_GATE = join(scratch, "refuse");
    process.env.FAKE_CLAUDE_STEER_RECEIVED = join(scratch, "received");
    vi.mocked(claudeSignedInAtHome).mockReturnValue(true);
    await create({ revoked: 1 });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-old", text: "Check the rates" });
    await expect(instance.adapter.steer!("t-old", "and the fees")).resolves.toBe("steered");
    await vi.waitFor(() => expect(existsSync(join(scratch, "received"))).toBe(true), { timeout: 10_000 });
    writeFileSync(join(scratch, "refuse"), "go");
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    expect(prompts()).toHaveLength(2);
    expect(JSON.stringify(recorder.events)).not.toContain("steered: and the fees");
  });

  it("treats a rejection on an account the home does not hold as a real sign-in failure, with no retry", async () => {
    await create({ revoked: 1 });
    expect(await finish("t-real", "Check the rates")).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(prompts()).toEqual(["Check the rates"]);
    expect(errors()).toEqual([expect.objectContaining({ setup: true, cause: "token-revoked" })]);
    expect(await retriedSame()).toEqual([]);
  });
});
