import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeEvent, SendTurnInput } from "../contracts.ts";
import { EngineProcess, NotDispatched, RemoteSession, type EngineLink, type RemoteLaunch } from "./engine-remote.ts";
import { extractGuestDiagnostic, GuestProviderChannel } from "./guest-provider-channel.ts";
import { guestProviderPlan } from "./guest-provider-plan.ts";

const scratch: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
});

function fakeEngineProcess() {
  const proc = new EventEmitter() as unknown as EngineProcess & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    exitCode: number | null;
    notDispatched: boolean;
    kill: () => boolean;
  };
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.exitCode = null;
  proc.notDispatched = false;
  proc.kill = () => true;
  return proc;
}

function baseLaunch(root: string): RemoteLaunch {
  const cwd = join(root, "work");
  const sessions = join(root, "sessions");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessions, { recursive: true });
  return {
    cli: "node",
    args: [],
    cwd,
    env: {},
    roots: [
      { id: "workspace", path: cwd, writable: true, streamedTree: true },
      { id: "providerSessions", path: sessions, writable: true, streamedTree: true },
    ],
    outputIds: ["workspace", "providerSessions"],
    requireCompleteCheckpoint: true,
    mcp: {},
    hooks: [],
    hookEnv: {},
    socketPath: join(root, "engine.sock"),
    stateFile: join(root, "state.json"),
    lockFile: join(root, "engine.lock"),
  };
}

describe("GuestProviderChannel diagnostics and completed-turn preservation", () => {
  it("extracts specific diagnostics, prefers cloud computer lines, and ignores Node warnings", () => {
    const stderr = [
      "[cloud computer] Computer cmp_xoefmhiqq76m is in an error state (disk full); it was kept for inspection.",
      "The connection to the cloud computer ended during this turn. The engine there was stopped, and the turn was not run again.",
      "(node:4210) ExperimentalWarning: SQLite is an experimental feature and might change at any time",
      "(Use `node --trace-warnings ...` to show where the warning was created)",
      "guest debug log line",
    ].join("\n");
    expect(extractGuestDiagnostic(stderr)).toBe("Computer cmp_xoefmhiqq76m is in an error state (disk full); it was kept for inspection.");
    expect(extractGuestDiagnostic([
      "(node:4210) ExperimentalWarning: SQLite is an experimental feature and might change at any time",
      "(Use `node --trace-warnings ...` to show where the warning was created)",
    ].join("\n"))).toBeNull();
    expect(extractGuestDiagnostic("")).toBeNull();
  });

  it("does not fire onDiagnostic for benign stderr on a clean exitCode 0 close", async () => {
    const proc = fakeEngineProcess();
    const events: RuntimeEvent[] = [];
    const diagnostics: string[] = [];
    const turn: SendTurnInput = { botId: "dog", threadId: "t1", text: "hello" };
    const channel = new GuestProviderChannel(proc, "antigravityAgent", "agy-1", "t1", turn, (e) => events.push(e), (d) => diagnostics.push(d));

    proc.stderr.write("(node:12) ExperimentalWarning: SQLite is an experimental feature\n");
    proc.stderr.write("guest info: shutting down cleanly\n");
    proc.exitCode = 0;
    proc.emit("close", 0, null);
    await channel.closed;

    expect(diagnostics).toEqual([]);
  });

  it("surfaces captured stderr reason instead of generic disconnect text when no completion arrived", async () => {
    const proc = fakeEngineProcess();
    const events: RuntimeEvent[] = [];
    const diagnostics: string[] = [];
    const turn: SendTurnInput = { botId: "dog", threadId: "t1", text: "hello" };
    const channel = new GuestProviderChannel(proc, "antigravityAgent", "agy-1", "t1", turn, (e) => events.push(e), (d) => diagnostics.push(d));

    const openPromise = channel.request({ op: "open", driver: "antigravityAgent", input: { instanceId: "agy-1", displayName: "AGY", enabled: true, config: {}, environment: {} }, threadId: "t1" });
    proc.notDispatched = true;
    proc.exitCode = 1;
    proc.stderr.write("Computer cmp_xoefmhiqq76m is in an error state; it was kept for inspection.\n");
    proc.emit("close", 1, null);

    await expect(openPromise).rejects.toThrow("Computer cmp_xoefmhiqq76m is in an error state; it was kept for inspection.");
    await channel.closed;
    expect(diagnostics).toEqual(["Computer cmp_xoefmhiqq76m is in an error state; it was kept for inspection."]);
  });

  it("preserves an already-received turn.completed reply when the relay exits non-zero and emits a non-fatal notice", async () => {
    const proc = fakeEngineProcess();
    const events: RuntimeEvent[] = [];
    const turn: SendTurnInput = { botId: "dog", threadId: "t1", text: "hello" };
    const channel = new GuestProviderChannel(proc, "antigravityAgent", "agy-1", "t1", turn, (e) => events.push(e));

    proc.stdout.write(JSON.stringify({
      event: {
        eventId: "e1",
        createdAt: new Date().toISOString(),
        provider: "antigravityAgent",
        providerInstanceId: "agy-1",
        threadId: "t1",
        turnId: "turn-1",
        type: "turn.started",
      },
    }) + "\n");
    proc.stdout.write(JSON.stringify({
      event: {
        eventId: "e2",
        createdAt: new Date().toISOString(),
        provider: "antigravityAgent",
        providerInstanceId: "agy-1",
        threadId: "t1",
        turnId: "turn-1",
        type: "turn.completed",
        ok: true,
        stopReason: null,
        cost: null,
      },
    }) + "\n");
    await new Promise((resolve) => setTimeout(resolve, 20));
    proc.exitCode = 1;
    proc.stderr.write("[cloud computer] The cloud computer's checkpoint could not be committed because files conflicted\n");
    proc.emit("close", 1, null);
    await channel.closed;

    expect(events.some((event) => event.type === "runtime.error")).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({
      type: "runtime.notice",
      message: expect.stringContaining("The cloud computer's checkpoint could not be committed"),
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: "turn.completed",
      ok: true,
      stopReason: null,
    }));
  });

  it("does not emit a reply-finished notice when completion.ok is false and the relay exits non-zero", async () => {
    const proc = fakeEngineProcess();
    const events: RuntimeEvent[] = [];
    const turn: SendTurnInput = { botId: "dog", threadId: "t1", text: "hello" };
    const channel = new GuestProviderChannel(proc, "antigravityAgent", "agy-1", "t1", turn, (e) => events.push(e));

    proc.stdout.write(JSON.stringify({
      event: {
        eventId: "e1",
        createdAt: new Date().toISOString(),
        provider: "antigravityAgent",
        providerInstanceId: "agy-1",
        threadId: "t1",
        turnId: "turn-1",
        type: "turn.started",
      },
    }) + "\n");
    proc.stdout.write(JSON.stringify({
      event: {
        eventId: "e2",
        createdAt: new Date().toISOString(),
        provider: "antigravityAgent",
        providerInstanceId: "agy-1",
        threadId: "t1",
        turnId: "turn-1",
        type: "turn.completed",
        ok: false,
        stopReason: "cancelled",
        cost: null,
      },
    }) + "\n");
    await new Promise((resolve) => setTimeout(resolve, 20));
    proc.exitCode = 1;
    proc.stderr.write("[cloud computer] checkpoint interrupted\n");
    proc.emit("close", 1, null);
    await channel.closed;

    expect(events.some((event) => event.type === "runtime.notice")).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({
      type: "turn.completed",
      ok: false,
      stopReason: "cancelled",
    }));
  });
});

describe("guestProviderPlan workspace mirroring", () => {
  it("keeps streamedTree enabled and marks workspace best-effort", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "guest-plan-")));
    scratch.push(root);
    const cwd = join(root, "task-workspaces", "dog", "t1");
    mkdirSync(cwd, { recursive: true });
    const profile = {
      input: { instanceId: "agy-1", displayName: "AGY", enabled: true, config: {}, environment: {} },
      roots: [{ id: "providerSessions", path: join(root, "guest-cli-sessions", "a".repeat(64)), writable: true, streamedTree: true }],
    };
    const opener = {
      proxyPath: "/engine/proxy",
      guestProvider: { entry: "/engine/guest", proxy: "/engine/proxy" },
      open: async () => { throw new Error("unexpected"); },
    };

    const planned = await guestProviderPlan(root, "antigravityAgent", profile, { botId: "dog", threadId: "t1", cwd, text: "hi" }, opener);
    const ws = planned.plan.launch.roots.find((entry) => entry.id === "workspace");
    expect(ws).toMatchObject({ id: "workspace", writable: true, streamedTree: true });
    expect(planned.plan.launch.bestEffortRoots).toEqual(["workspace"]);
    rmSync(planned.plan.stagingDir, { recursive: true, force: true });
  });
});

describe("engine-remote NotDispatched pre-dispatch errors and best-effort workspace conflicts", () => {
  it("wraps busy refusal and workspace recovery conflicts as NotDispatched without triggering local fallback", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "remote-nd-")));
    scratch.push(root);

    const busyLink = new EventEmitter() as EngineLink;
    busyLink.send = (line) => {
      const frame = JSON.parse(line);
      if (frame.type === "configure") {
        setImmediate(() => busyLink.emit("line", JSON.stringify({ type: "reply", id: frame.id, body: { refused: "busy", files: [] } })));
      }
    };
    busyLink.close = () => {};
    const busySession = new RemoteSession(busyLink, baseLaunch(root));
    setImmediate(() => busyLink.emit("line", JSON.stringify({ type: "ready" })));
    let localFallbackCalled = false;
    const placed: Array<[string, string | undefined]> = [];
    const engine = new EngineProcess(
      busySession,
      () => { localFallbackCalled = true; throw new Error("fallback should not run"); },
      (where, why) => placed.push([where, why]),
    );
    const stderr: string[] = [];
    engine.stderr.on("data", (chunk) => stderr.push(String(chunk)));
    await new Promise<void>((resolve) => engine.once("close", () => resolve()));

    expect(engine.notDispatched).toBe(true);
    expect(localFallbackCalled).toBe(false);
    expect(stderr.join("")).toContain("still running on the cloud computer");
    expect(placed).toEqual([["computer", expect.stringContaining("still running on the cloud computer")]]);

    const recoverLink = new EventEmitter() as EngineLink;
    const launch = baseLaunch(root);
    writeFileSync(join(launch.cwd, "note.txt"), "home-v2");
    recoverLink.send = (line) => {
      const frame = JSON.parse(line);
      if (frame.type === "configure") {
        setImmediate(() => {
          recoverLink.emit("line", JSON.stringify({ type: "inventory_page", kind: "resident", files: [{ root: "workspace", path: "note.txt", hash: "b".repeat(64), size: 8, mode: 0o600 }] }));
          recoverLink.emit("line", JSON.stringify({ type: "inventory_page", kind: "previous", files: [{ root: "workspace", path: "note.txt", hash: "a".repeat(64), size: 7, mode: 0o600 }] }));
          recoverLink.emit("line", JSON.stringify({ type: "reply", id: frame.id, body: { files: [], trees: ["workspace", "providerSessions"] } }));
        });
      }
    };
    recoverLink.close = () => {};
    const recoverSession = new RemoteSession(recoverLink, launch);
    setImmediate(() => recoverLink.emit("line", JSON.stringify({ type: "ready" })));
    const err = await recoverSession.start().then(() => null, (error: unknown) => error);
    expect(err).toBeInstanceOf(NotDispatched);
    expect((err as NotDispatched).refused).toBe("recover_workspace");
    expect((err as NotDispatched).noFallback).toBe(true);
    expect((err as Error).message).toContain("changed on both computers");
  });

  it("keeps checkpoint alive with a notice when only a bestEffortRoots workspace file conflicts", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "remote-be-")));
    scratch.push(root);
    const launch = baseLaunch(root);
    launch.bestEffortRoots = ["workspace"];
    writeFileSync(join(launch.cwd, "out.txt"), "v0");

    const sent: any[] = [];
    const link = new EventEmitter() as EngineLink;
    link.send = (line) => {
      const frame = JSON.parse(line);
      sent.push(frame);
      if (frame.type === "configure") {
        setImmediate(() => link.emit("line", JSON.stringify({ type: "reply", id: frame.id, body: { files: [], trees: ["workspace", "providerSessions"] } })));
      } else if (frame.type === "prepared") {
        setImmediate(() => link.emit("line", JSON.stringify({ type: "reply", id: frame.id, body: { prepared: true } })));
      } else if (frame.type === "launch") {
        setImmediate(() => link.emit("line", JSON.stringify({ type: "reply", id: frame.id, body: { started: true, pid: 123 } })));
      }
    };
    link.close = () => {};

    const session = new RemoteSession(link, launch);
    const notices: string[] = [];
    session.on("notice", (msg: string) => notices.push(msg));
    setImmediate(() => link.emit("line", JSON.stringify({ type: "ready" })));
    await session.start();

    writeFileSync(join(launch.cwd, "out.txt"), "home-updated-by-run-on-computer");
    link.emit("line", JSON.stringify({
      type: "file_begin",
      file: { root: "workspace", path: "out.txt", hash: "c".repeat(64), size: 5, mode: 0o600 },
    }));
    link.emit("line", JSON.stringify({ type: "checkpoint", id: 99 }));
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(sent).toContainEqual({ type: "ack", id: 99 });
    expect(notices.some((msg) => msg.includes("kept newer working folder files on the home"))).toBe(true);
  });

  it("handles symlinks and tolerates pre-dispatch workspaceRecovery conflicts on bestEffortRoots", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "remote-recover-be-")));
    scratch.push(root);
    const launch = baseLaunch(root);
    launch.bestEffortRoots = ["workspace"];
    writeFileSync(join(launch.cwd, "note.txt"), "home-v2");
    symlinkSync("note.txt", join(launch.cwd, "note-link.txt"));

    const link = new EventEmitter() as EngineLink;
    const sent: any[] = [];
    link.send = (line) => {
      const frame = JSON.parse(line);
      sent.push(frame);
      if (frame.type === "configure") {
        setImmediate(() => {
          link.emit("line", JSON.stringify({ type: "inventory_page", kind: "resident", files: [{ root: "workspace", path: "note.txt", hash: "b".repeat(64), size: 8, mode: 0o600 }] }));
          link.emit("line", JSON.stringify({ type: "inventory_page", kind: "previous", files: [{ root: "workspace", path: "note.txt", hash: "a".repeat(64), size: 7, mode: 0o600 }] }));
          link.emit("line", JSON.stringify({ type: "reply", id: frame.id, body: { files: [], trees: ["workspace", "providerSessions"] } }));
        });
      } else if (frame.type === "file_window") {
        setImmediate(() => link.emit("line", JSON.stringify({ type: "ack", id: frame.id })));
      } else if (frame.type === "prepared") {
        setImmediate(() => link.emit("line", JSON.stringify({ type: "reply", id: frame.id, body: { prepared: true } })));
      } else if (frame.type === "launch") {
        setImmediate(() => link.emit("line", JSON.stringify({ type: "reply", id: frame.id, body: { started: true, pid: 456 } })));
      }
    };
    link.close = () => {};

    const session = new RemoteSession(link, launch);
    const notices: string[] = [];
    session.on("notice", (msg: string) => notices.push(msg));
    setImmediate(() => link.emit("line", JSON.stringify({ type: "ready" })));
    await session.start();

    expect(notices).toContainEqual(expect.stringContaining("kept newer working folder files on the home before launch (note.txt)"));
    expect(sent.some((frame) => frame.type === "file_begin" && frame.file?.path === "note-link.txt" && frame.file?.link === "note.txt")).toBe(true);
    expect(sent.some((frame) => frame.type === "launch")).toBe(true);
  });
});
