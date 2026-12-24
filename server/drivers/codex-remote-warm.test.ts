import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { DATA_DIR, ensureDirs } from "../config.ts";
import { recordEvents } from "../testing/events.ts";
import { CodexDriver } from "./codex.ts";
import * as placement from "../laterdog/engine-placement.ts";
import { CODEX_UUID } from "../laterdog/codex-rollout.ts";
import { setEngineOpener, type PlacedEnginePlan } from "../laterdog/engine-placement.ts";
import { commandLink, EngineProcess } from "../laterdog/engine-remote.ts";
import { codexExternalAccount } from "../laterdog/codex-external-auth.ts";
import { CODEX_MODEL_LIST_TRIES, codexModelUnlisted } from "../laterdog/codex-model-catalog.ts";

const computer = vi.hoisted(() => ({ planned: [] as Array<{ publish: ReturnType<typeof vi.fn>; staysWarm: ReturnType<typeof vi.fn> }>, plan: null as null | ((input: { threadId: string; cwd: string }) => unknown) }));
vi.mock("../laterdog/codex-placement.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../laterdog/codex-placement.ts")>(),
  planCodexRemote: async (input: { threadId: string; cwd: string }) => computer.plan!(input),
}));

const here = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(here, "..", "testing", "fake-codex-app-server.ts");
const RELAY = join(here, "..", "laterdog", "engine-relay.ts");
const PROXY = join(here, "..", "laterdog", "engine-proxy.ts");
const scratch: string[] = [];
afterEach(() => {
  setEngineOpener(null);
  computer.planned.length = 0;
  computer.plan = null;
  vi.restoreAllMocks();
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

function processIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function computerDog(unfit: () => string | null, fakeEnv: Record<string, string> = {}) {
  ensureDirs();
  const base = realpathSync(mkdtempSync("/tmp/ldcodex-warm-"));
  scratch.push(base);
  const cwd = join(base, "work");
  const remoteRoot = join(base, "computer");
  const sessions = join(base, "sessions");
  const account = join(base, "account");
  for (const dir of [cwd, remoteRoot, sessions, account]) mkdirSync(dir, { recursive: true });
  const cli = join(base, "codex");
  writeFileSync(cli, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLI}" "$@"\n`);
  chmodSync(cli, 0o755);
  chmodSync(FAKE_CLI, 0o755);
  const dump = join(base, "seen.json");
  const auth = { tokens: { account_id: "selected", access_token: "scoped-access" } };
  computer.plan = ({ threadId }) => {
    const run = String(computer.planned.length);
    const stagingDir = join(base, "staging", run);
    mkdirSync(stagingDir, { recursive: true });
    const plan: PlacedEnginePlan = {
      cli: { name: "@openai/codex", version: "0.0.0" }, threadId, stagingDir, mkdirs: [cwd, sessions],
      launch: {
        cli, args: [], cwd,
        env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: base, FAKE_CODEX_DUMP: dump, FAKE_CODEX_THREAD_PATH: join(sessions, "rollout.jsonl"), FAKE_CODEX_MCP_CONFIG: "{}", FAKE_CODEX_MODE: "resume", ...fakeEnv },
        roots: [{ id: "workspace", path: cwd, writable: true }, { id: "sessions", path: sessions, writable: true, transcript: true, files: [] }],
        outputIds: ["workspace", "sessions"], mcp: {}, hookEnv: {}, proxyEnv: {}, hooks: [],
        socketPath: join(base, `${run}.sock`), stateFile: join(remoteRoot, `${run}.state.json`), lockFile: join(remoteRoot, `${run}.lock`),
      },
    };
    const publish = vi.fn(async () => {});
    const staysWarm = vi.fn(unfit);
    computer.planned.push({ publish, staysWarm });
    return {
      plan, binding: undefined, imagePaths: [], fresh: false,
      selectedRollout: () => ({ name: "rollout.jsonl", needsSelection: false }),
      account: codexExternalAccount("selected", { read: async () => auth, refresh: async () => auth }),
      proxy: () => { throw new Error("The fixture mounts no tools."); },
      publish, staysWarm,
    };
  };
  vi.spyOn(placement, "remoteEngineChoice").mockImplementation((_dir, botId) => ({ botId, computer: true, fromEnvironment: false }));
  const opened: string[] = [];
  setEngineOpener({ proxyPath: PROXY, open: async (botId) => {
    opened.push(botId);
    return commandLink(process.execPath, [RELAY], { ...process.env, LATERDOG_ENGINE_TEST_ROOT: remoteRoot });
  } });
  writeFileSync(join(account, "auth.json"), JSON.stringify(auth));
  const instance = await CodexDriver.create({ instanceId: "codex-computer", displayName: "Codex", enabled: true,
    environment: { HOME: base, CODEX_HOME: account }, config: { cli: FAKE_CLI, fullAuto: true } });
  onTestFinished(() => instance.dispose());
  const recorder = recordEvents(instance.adapter);
  const send = async (text: string, resumeCursor?: string) => {
    const began = performance.now();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "computer-chat", botId: "computer-dog", text, cwd, approvalMode: "full", model: "gpt-fixture", resumeCursor });
    const completed = await recorder.until(event => event.type === "turn.completed" && event.turnId === turnId, 30_000);
    if (!existsSync(dump)) throw new Error(JSON.stringify(recorder.events.filter(event => event.type === "runtime.error" || event.type === "turn.completed")));
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    return { completed, seen, ms: performance.now() - began, turnId };
  };
  return { send, opened, recorder, instance };
}

it("keeps a Codex dog's engine running on its computer between messages and saves each message's checkpoint", async () => {
  const dog = await computerDog(() => null);
  const first = await dog.send("One");
  expect(first.completed).toMatchObject({ ok: true });
  const started = dog.recorder.events.find(event => event.type === "session.started" && event.turnId === first.turnId);
  const session = started?.type === "session.started" ? started.sessionId ?? "" : "";
  expect(session).toBe("codex-thread-1");
  expect(processIsAlive(first.seen.pid)).toBe(true);

  const second = await dog.send("Two", session);
  const third = await dog.send("Three", session);
  expect([second.completed, third.completed]).toMatchObject([{ ok: true }, { ok: true }]);
  expect(dog.recorder.events.filter(event => event.type === "runtime.error")).toEqual([]);
  expect(dog.opened).toHaveLength(1);
  expect(computer.planned).toHaveLength(1);
  expect(third.seen.pid).toBe(first.seen.pid);
  expect(third.seen.calls.filter((call: { method: string }) => call.method === "initialize")).toHaveLength(1);
  expect(third.seen.calls.filter((call: { method: string }) => call.method === "turn/start").map((call: { params: { input: Array<{ text?: string }> } }) => call.params.input[0]?.text))
    .toEqual(["One", "Two", "Three"]);
  expect(computer.planned[0]!.publish).toHaveBeenCalledTimes(3);
  expect(computer.planned[0]!.publish.mock.calls.every(([cursor]) => cursor === session)).toBe(true);
  console.log(`[codex computer warm engine] first message ${first.ms.toFixed(0)} ms (new engine), second ${second.ms.toFixed(0)} ms, third ${third.ms.toFixed(0)} ms (warm)`);
}, 60_000);

it("summarizes a resting computer engine and saves the summary's checkpoint", async () => {
  onTestFinished(() => rmSync(join(DATA_DIR, "config.json"), { force: true }));
  const dog = await computerDog(() => null);
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ features: { codexIdleCompaction: true } }));
  const first = await dog.send("One");
  expect(first.completed).toMatchObject({ ok: true });

  await expect(dog.instance.adapter.compactIdle!("computer-chat", new AbortController().signal)).resolves.toMatchObject({ kind: "compacted" });

  expect(computer.planned[0]!.publish).toHaveBeenCalledTimes(2);
  expect(computer.planned[0]!.publish.mock.calls[1]).toEqual(["codex-thread-1", expect.any(String), expect.stringMatching(CODEX_UUID)]);
  const second = await dog.send("Two", "codex-thread-1");
  expect(second.completed).toMatchObject({ ok: true });
  expect(second.seen.pid).toBe(first.seen.pid);
  expect(dog.opened).toHaveLength(1);
}, 60_000);

it("waits for the computer's save after a stopped summary and publishes no checkpoint for it", async () => {
  onTestFinished(() => rmSync(join(DATA_DIR, "config.json"), { force: true }));
  const dog = await computerDog(() => null, { FAKE_CODEX_IDLE_COMPACT: "hang" });
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ features: { codexIdleCompaction: true } }));
  const first = await dog.send("One");
  expect(first.completed).toMatchObject({ ok: true });

  const saves = vi.spyOn(EngineProcess.prototype, "savedCheckpoint");
  const abort = new AbortController();
  const running = dog.instance.adapter.compactIdle!("computer-chat", abort.signal);
  await dog.recorder.until((event) => event.type === "session.compacting", 30_000);
  abort.abort();
  await expect(running).resolves.toEqual({ kind: "failed", why: "stopped" });

  expect(saves).toHaveBeenCalledTimes(1);
  expect(computer.planned[0]!.publish).toHaveBeenCalledTimes(1);
  const second = await dog.send("Two", "codex-thread-1");
  expect(second.completed).toMatchObject({ ok: true });
  expect(second.seen.pid).toBe(first.seen.pid);
}, 60_000);

it("starts a new computer engine when the resting one can no longer be trusted to stay warm", async () => {
  let reason: string | null = null;
  const dog = await computerDog(() => reason);
  const first = await dog.send("One");
  expect(first.completed).toMatchObject({ ok: true });
  reason = "the selected Codex account changed";
  const second = await dog.send("Two", "codex-thread-1");
  expect(second.completed).toMatchObject({ ok: true });
  expect(dog.opened).toHaveLength(2);
  expect(second.seen.pid).not.toBe(first.seen.pid);
  expect(processIsAlive(first.seen.pid)).toBe(false);
}, 60_000);

it("does not keep a computer engine that cannot refresh its working folders", async () => {
  const dog = await computerDog(() => "its computer does not refresh the working folders before each message");
  const first = await dog.send("One");
  expect(first.completed).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(processIsAlive(first.seen.pid)).toBe(false), { timeout: 20_000 });
  const second = await dog.send("Two", "codex-thread-1");
  expect(second.completed).toMatchObject({ ok: true });
  expect(dog.opened).toHaveLength(2);
  expect(existsSync(join(dirname(first.seen.env.FAKE_CODEX_DUMP), "staging", "0"))).toBe(false);
}, 60_000);

const calledMethods = (seen: { calls: Array<{ method: string }> }) => seen.calls.map((call) => call.method);
const notices = (dog: Awaited<ReturnType<typeof computerDog>>) =>
  dog.recorder.events.flatMap((event) => event.type === "runtime.notice" ? [event.message] : []);

it("opens a computer engine's thread only once Codex there lists the dog's model", async () => {
  const dog = await computerDog(() => null);
  const first = await dog.send("One");
  expect(first.completed).toMatchObject({ ok: true });
  const methods = calledMethods(first.seen);
  expect(methods.indexOf("model/list")).toBeGreaterThan(methods.indexOf("account/login/start"));
  expect(methods.lastIndexOf("model/list")).toBeLessThan(methods.indexOf("thread/start"));
  expect(first.seen.calls.find((call: { method: string }) => call.method === "model/list").params).toMatchObject({ includeHidden: true });
  expect(notices(dog)).toEqual([]);
}, 60_000);

it("waits for a model list that loads late before opening the thread on the computer", async () => {
  const dog = await computerDog(() => null, { FAKE_CODEX_UNLISTED_TRIES: "1" });
  const first = await dog.send("One");
  expect(first.completed).toMatchObject({ ok: true });
  const methods = calledMethods(first.seen);
  expect(methods.filter((method) => method === "model/list")).toHaveLength(4);
  expect(methods.lastIndexOf("model/list")).toBeLessThan(methods.indexOf("thread/start"));
  expect(notices(dog)).toEqual([]);
}, 60_000);

it("says so when Codex on the computer never lists the dog's model, and still answers", async () => {
  const dog = await computerDog(() => null, { FAKE_CODEX_UNLISTED_TRIES: "99" });
  const first = await dog.send("One");
  expect(first.completed).toMatchObject({ ok: true });
  expect(calledMethods(first.seen).filter((method) => method === "model/list")).toHaveLength(2 * CODEX_MODEL_LIST_TRIES);
  expect(notices(dog)).toEqual([codexModelUnlisted("gpt-fixture")]);
}, 60_000);
