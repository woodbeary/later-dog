import { chmodSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { ClaudeDriver } from "../drivers/claude.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { claudeSignedInAtHome } from "./claude-fresh-sign-in.ts";
import { bindDiagnostics, flushDiagnostics, readDiagnostics } from "./diagnostics-journal.ts";
import { readJsonLines } from "../testing/json-lines.ts";

vi.mock("./claude-fresh-sign-in.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./claude-fresh-sign-in.ts")>();
  return { ...real, claudeSignedInAtHome: vi.fn(() => false) };
});

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");
const ENV_NAMES = ["FAKE_CLAUDE_REFRESH_LOCK_FAILS", "FAKE_CLAUDE_REFRESH_LOCK_STATE", "FAKE_CLAUDE_REVOKED_FAILS", "FAKE_CLAUDE_REVOKED_STATE", "FAKE_CLAUDE_PROMPTS", "FAKE_CLAUDE_RETRY_SCALE"];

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
    recorder?.stop();
    await instance?.dispose();
    bindDiagnostics(null);
    await removeTempDir(scratch);
  });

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
      instanceId: "adam",
      displayName: "adam",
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
    expect(await retriedSame()).toEqual([{ account: "adam", cause: "refresh-lock-busy", outcome: "ok", stopReason: "end_turn" }]);
  });

  it("starts a fresh engine on the same account after a revoked copy while the home still holds the sign-in, with no sign-in line", async () => {
    vi.mocked(claudeSignedInAtHome).mockReturnValue(true);
    await create({ revoked: 1 });
    expect(await finish("t-revoked", "Check the rates")).toMatchObject({ ok: true });
    expect(vi.mocked(claudeSignedInAtHome)).toHaveBeenCalledWith("adam", expect.any(Object));
    expect(prompts()).toEqual(["Check the rates", "Check the rates"]);
    expect(errors()).toEqual([]);
    expect(JSON.stringify(recorder.events.filter((event) => event.type !== "native.observed"))).not.toContain("OAuth token revoked");
    expect(await retriedSame()).toEqual([{ account: "adam", cause: "token-revoked", outcome: "ok", stopReason: "end_turn" }]);
  });

  it("falls back to the sign-in line when the fresh engine is refused the same way", async () => {
    vi.mocked(claudeSignedInAtHome).mockReturnValue(true);
    await create({ revoked: 2 });
    expect(await finish("t-twice", "Check the rates")).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(prompts()).toEqual(["Check the rates", "Check the rates"]);
    expect(errors()).toEqual([expect.objectContaining({ setup: true, cause: "token-revoked" })]);
    expect(await retriedSame()).toEqual([{ account: "adam", cause: "token-revoked", outcome: "failed-again", stopReason: "auth_required" }]);
  });

  it("falls back to the sign-in line when the fresh engine also finds the refresh lock busy", async () => {
    await create({ lock: 4 });
    expect(await finish("t-lock-twice", "Check the rates")).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(prompts()).toHaveLength(4);
    expect(errors()).toEqual([expect.objectContaining({ message: "adam needs signing in again.", setup: true, cause: "refresh-lock-busy" })]);
  });

  it("treats a rejection on an account the home does not hold as a real sign-in failure, with no retry", async () => {
    await create({ revoked: 1 });
    expect(await finish("t-real", "Check the rates")).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(prompts()).toEqual(["Check the rates"]);
    expect(errors()).toEqual([expect.objectContaining({ setup: true, cause: "token-revoked" })]);
    expect(await retriedSame()).toEqual([]);
  });
});
