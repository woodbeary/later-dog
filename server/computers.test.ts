import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComputerRuns } from "./laterdog/computer-runs.ts";
import { STILL_STARTING_TEXT, handleComputerRun } from "./laterdog/computer-run-route.ts";
import { RETRY_FAILED_START_AFTER_MS } from "./laterdog/computer-start.ts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type State = "starting" | "running" | "sleeping" | "stopping" | "error";
type FakeComputer = { id: string; name: string; state: State; size?: string; error?: string; lastStart?: { generation: number; outcome: string; at?: string; ms?: number; patient?: boolean } };
type Recorded = { method: string; path: string; headers: IncomingMessage["headers"]; body: string };

const KEY = `ldc_${"f".repeat(48)}`;
const TRIAL_KEY = `ldt_${"t".repeat(43)}`;
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const noBoat = {} as any;
const withBoat = { box: { token: "box_test" } } as any;
const owner = (botId: string, name = botId, inUse = false) => ({ botId, name, inUse });

describe("the cloud computer facade", () => {
  let api: Server;
  let port = 0;
  let keyDir = "";
  let environmentId = "";
  let computers: typeof import("./computers.ts");
  let boat: typeof import("./boat.ts");
  let config: typeof import("./config.ts");
  const fleet = new Map<string, FakeComputer>();
  const keys = new Map<string, FakeComputer>();
  const requests: Recorded[] = [];
  const failures = new Map<string, { status: number; error?: { code?: string; message?: string }; times?: number }>();
  let nextId = 1;
  let wakeTo: State = "running";
  let startsOnPoll = false;
  let runsAt = 0;
  let failsAt = 0;
  let pollStepMs = 0;
  let onStartingPoll: (() => void) | null = null;
  let dropCreateAnswer = false;
  let trialOne = false;
  let concurrentCreate: string | null = null;
  let frame = JPEG;

  const nameFor = (botId: string) => `dog-${sha256(environmentId).slice(0, 12)}-${botId.slice(0, 8).toLowerCase().replace(/[^a-z0-9]/g, "") || "bot"}-${sha256(botId).slice(0, 6)}`;
  const keyFor = (botId: string, replacing = "") => `ldc-create-${sha256(`${environmentId}\0${botId}\0${replacing}`).slice(0, 40)}`;
  const ours = () => requests.filter((request) => request.path.startsWith("/v1/"));
  const creates = () => ours().filter((request) => request.method === "POST" && request.path === "/v1/computers");
  const add = (botId: string, state: State, name = nameFor(botId)) => {
    const computer: FakeComputer = { id: `cmp_${nextId++}`, name, state };
    fleet.set(computer.id, computer);
    return computer;
  };

  beforeAll(async () => {
    api = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://stub.test");
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const method = req.method ?? "GET";
        requests.push({ method, path: url.pathname, headers: req.headers, body });
        const send = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value)); };
        if (url.pathname.startsWith("/api/box/v1/")) {
          if (url.pathname === "/api/box/v1/boxes" && method === "GET") return send(200, { ok: true, boxes: [] });
          if (url.pathname.endsWith("/commands")) return send(200, { ok: true, exitCode: 0, stdout: "boat", stderr: "" });
          return send(404, { ok: false, message: "not found" });
        }
        if (req.headers.authorization !== `Bearer ${KEY}` && req.headers.authorization !== `Bearer ${TRIAL_KEY}`) return send(401, { error: { code: "unauthorized", message: "unknown key" } });
        const failure = failures.get(`${method} ${url.pathname}`);
        if (failure) {
          if ((failure.times ?? 1) > 1) failure.times = (failure.times ?? 1) - 1;
          else failures.delete(`${method} ${url.pathname}`);
          return send(failure.status, { error: failure.error ?? {} });
        }
        const [, id, action] = /^\/v1\/computers(?:\/(cmp_[\w-]+)(?:\/(\w+))?)?$/.exec(url.pathname) ?? [];
        if (url.pathname === "/v1/computers" && method === "GET") return send(200, { computers: [...fleet.values()] });
        if (url.pathname === "/v1/computers" && method === "POST") {
          const name = JSON.parse(body).name as string;
          if (trialOne && fleet.size > 0) return send(409, { error: { code: "trial_one_computer", message: "the free trial includes one cloud computer" } });
          if (concurrentCreate) {
            add("", "sleeping", concurrentCreate); concurrentCreate = null;
            return send(409, { error: { code: "idempotency_in_progress", message: "a create with this key is in progress" } });
          }
          const key = String(req.headers["idempotency-key"] ?? "");
          const replay = keys.get(key);
          if (replay) return send(201, { computer: replay });
          const computer = add("", "sleeping", name);
          keys.set(key, { ...computer });
          if (dropCreateAnswer) { dropCreateAnswer = false; req.socket.destroy(); return; }
          return send(201, { computer });
        }
        const computer = id ? fleet.get(id) : undefined;
        if (!computer) return send(404, { error: { code: "not_found", message: "no such computer" } });
        if (!action && method === "GET") {
          if (startsOnPoll && computer.state === "starting") computer.state = "running";
          if (pollStepMs) vi.setSystemTime(Date.now() + pollStepMs);
          if (failsAt && computer.state === "starting" && Date.now() >= failsAt) Object.assign(computer, { state: "error", error: "The desktop did not become ready within 5 minutes." });
          if (runsAt && computer.state === "starting" && Date.now() >= runsAt) computer.state = "running";
          if (computer.state === "starting" && onStartingPoll) {
            const notify = onStartingPoll;
            onStartingPoll = null;
            notify();
          }
          return send(200, { computer });
        }
        if (!action && method === "PATCH") { Object.assign(computer, JSON.parse(body)); return send(200, { computer }); }
        if (!action && method === "DELETE") { fleet.delete(computer.id); return send(200, { deleted: true }); }
        if (action === "wake") { computer.state = wakeTo; return send(200, { computer }); }
        if (action === "sleep") { computer.state = "sleeping"; return send(200, { computer }); }
        if (action === "reset") { computer.state = "starting"; return send(200, { computer }); }
        if (computer.state !== "running") return send(409, { error: { code: "asleep", message: "the computer is asleep" } });
        if (action === "update") { computer.state = "starting"; return send(200, { computer }); }
        if (action === "exec") return send(200, { exitCode: 0, stdout: `ran ${String(JSON.parse(body).command).length} characters`, stderr: "" });
        if (action === "screenshot") { res.writeHead(200, { "content-type": "image/jpeg" }).end(frame); return; }
        if (action === "desktop") return send(200, { url: `https://desktop.example.test/${computer.id}?token=signed`, expiresAt: "2026-10-08T12:00:00Z" });
        return send(404, { error: { code: "not_found", message: "no such route" } });
      });
    });
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    port = (api.address() as { port: number }).port;
    keyDir = mkdtempSync(join(tmpdir(), "laterdog-computers-key-"));
    writeFileSync(join(keyDir, "computers-key"), `${KEY}\n`, { mode: 0o600 });
    vi.stubEnv("LATERDOG_BOX_API", `http://127.0.0.1:${port}/api/box/v1`);
    vi.stubEnv("LATERDOG_CLOUD_BOAT_URL", undefined);
    vi.stubEnv("LATERDOG_CLOUD_BOAT_TOKEN", undefined);
    vi.resetModules();
    computers = await import("./computers.ts");
    boat = await import("./boat.ts");
    config = await import("./config.ts");
    environmentId = (await import("./environment.ts")).loadEnvironmentId(config.DATA_DIR);
  });

  beforeEach(() => {
    fleet.clear(); keys.clear(); failures.clear(); requests.length = 0;
    wakeTo = "running"; startsOnPoll = false; runsAt = 0; failsAt = 0; pollStepMs = 0; onStartingPoll = null; dropCreateAnswer = false; trialOne = false; concurrentCreate = null; frame = JPEG;
    vi.stubEnv("LATERDOG_COMPUTERS_API", `http://127.0.0.1:${port}/v1`);
    vi.stubEnv("LATERDOG_COMPUTERS_KEY_FILE", join(keyDir, "computers-key"));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    rmSync(keyDir, { recursive: true, force: true });
    await new Promise<void>((resolve) => api.close(() => resolve()));
  });

  it("leaves every call to Boat until later.dog's computers are set up", async () => {
    vi.stubEnv("LATERDOG_COMPUTERS_API", "");
    expect(computers.boatConfigured(noBoat)).toBe(false);
    expect(computers.boatConfigured(withBoat)).toBe(true);
    expect(computers.describeBoatAccount(withBoat)).toEqual(boat.describeBoatAccount(withBoat));
    expect(computers.boatAccount(withBoat)).toEqual(boat.boatAccount(withBoat));
    expect(await computers.findBoat(withBoat, "boat-bot")).toBeNull();
    expect(await computers.listManagedBoats(withBoat, [owner("boat-bot")])).toEqual({ configured: true, available: true, problem: null, instances: [] });
    expect(await computers.runCommand(withBoat, "bx_23456789", "true")).toEqual({ ok: true, exitCode: 0, stdout: "boat", stderr: "" });
    expect(await computers.inspectBoatIdentity(withBoat, "bx_23456789")).toEqual({ available: true, identity: null, problem: null });
    expect(ours()).toHaveLength(0);
    expect(requests.map((request) => request.path)).toEqual(["/api/box/v1/boxes", "/api/box/v1/boxes", "/api/box/v1/boxes/bx_23456789/commands", "/api/box/v1/boxes/bx_23456789"]);
    expect(computers.boatTurnLifecycleAction).toBe(boat.boatTurnLifecycleAction);
    expect(computers.isolatedRemoteCommand).toBe(boat.isolatedRemoteCommand);
    expect(computers.MAX_REMOTE_COMMAND_LENGTH).toBe(boat.MAX_REMOTE_COMMAND_LENGTH);
  });

  it("uses later.dog's computers once they are set up, with no Boat key", () => {
    expect(computers.boatConfigured(noBoat)).toBe(true);
    expect(computers.describeBoatAccount(noBoat)).toEqual({ configured: true, provider: "laterdog" });
    expect(computers.boatAccount(noBoat)).toEqual({ token: KEY, api: `http://127.0.0.1:${port}/v1`, included: false });
  });

  it("provisions one named computer per dog, wakes it and mints a fresh desktop link", async () => {
    const botId = "Research-Bot-0001";
    const first = await computers.provisionBoat(noBoat, botId, "Research");
    expect(nameFor(botId)).toMatch(/^dog-[a-f0-9]{12}-research-[a-f0-9]{6}$/);
    expect(first).toEqual({ boxId: expect.stringMatching(/^cmp_/), machineName: nameFor(botId), reused: false, state: "running",
      joinUrl: `https://desktop.example.test/${first.boxId}?token=signed` });
    expect(creates().map((request) => [request.headers["idempotency-key"], JSON.parse(request.body)])).toEqual([[keyFor(botId), { name: nameFor(botId) }]]);
    expect(ours().filter((request) => request.path.endsWith("/wake"))).toHaveLength(1);

    expect(await computers.provisionBoat(noBoat, botId, "Research")).toMatchObject({ boxId: first.boxId, reused: true, state: "running" });
    expect(creates()).toHaveLength(1);
    expect(fleet.size).toBe(1);
    expect(await computers.findBoat(noBoat, botId)).toEqual({ id: first.boxId, name: nameFor(botId), state: "running" });
    expect(await computers.boatStatus(noBoat, botId)).toEqual({ configured: true, box: { boxId: first.boxId, state: "running", desktopAvailable: null } });
    expect(await computers.boatStatus(noBoat, "never-made")).toEqual({ configured: true, box: null });
  });

  it("retries a create whose answer was lost with the same key, making one computer", async () => {
    dropCreateAnswer = true;
    const made = await computers.provisionBoat(noBoat, "lost-answer", "Lost");
    expect(fleet.size).toBe(1);
    expect(made).toMatchObject({ boxId: [...fleet.keys()][0], reused: false, state: "running" });
    expect(creates().map((request) => request.headers["idempotency-key"])).toEqual([keyFor("lost-answer"), keyFor("lost-answer")]);
  });

  it("uses the computer a concurrent create made instead of failing on the conflict", async () => {
    concurrentCreate = nameFor("racing-bot");
    const made = await computers.provisionBoat(noBoat, "racing-bot", "Racing");
    expect(fleet.size).toBe(1);
    expect(made).toMatchObject({ boxId: [...fleet.keys()][0], machineName: nameFor("racing-bot"), state: "running" });
  });

  it("gives a dog whose computer was deleted a new one, keyed by the one it replaces", async () => {
    const botId = "replaced-bot";
    const owners = [owner(botId)];
    const first = await computers.provisionBoat(noBoat, botId, "Replaced");
    expect(await computers.deleteManagedBoat(noBoat, owners, first.boxId, nameFor(botId))).toEqual({ ok: true });
    const second = await computers.provisionBoat(noBoat, botId, "Replaced");
    expect(await computers.deleteManagedBoat(noBoat, owners, second.boxId, nameFor(botId))).toEqual({ ok: true });
    const third = await computers.provisionBoat(noBoat, botId, "Replaced");
    expect(new Set([first.boxId, second.boxId, third.boxId]).size).toBe(3);
    expect([...fleet.keys()]).toEqual([third.boxId]);
    expect(creates().map((request) => request.headers["idempotency-key"])).toEqual([
      keyFor(botId), keyFor(botId), keyFor(botId, first.boxId), keyFor(botId), keyFor(botId, first.boxId), keyFor(botId, second.boxId),
    ]);
  });

  it("names a computer made under a dog's key for that dog again if something renamed it", async () => {
    const first = await computers.provisionBoat(noBoat, "renamed-bot", "Renamed");
    fleet.get(first.boxId)!.name = "renamed-by-hand";
    const again = await computers.provisionBoat(noBoat, "renamed-bot", "Renamed");
    expect(again).toMatchObject({ boxId: first.boxId, machineName: nameFor("renamed-bot") });
    expect(fleet.get(first.boxId)?.name).toBe(nameFor("renamed-bot"));
    expect(ours().filter((request) => request.method === "PATCH")).toHaveLength(1);
  });

  it("speaks the server's lifecycle words for the service's states", async () => {
    const cases: Array<[State, string, string]> = [
      ["running", "running", "attach"], ["sleeping", "archived", "wake"], ["stopping", "archiving", "wake"], ["starting", "starting", "wake"], ["error", "error", "wake"],
    ];
    for (const [state, word, action] of cases) {
      add(`state-${state}`, state);
      const found = await computers.findBoat(noBoat, `state-${state}`);
      expect(found.state).toBe(word);
      expect(computers.boatTurnLifecycleAction(found.state)).toBe(action);
    }
    expect(computers.boatTurnLifecycleAction((await computers.findBoat(noBoat, "state-none"))?.state ?? null)).toBe("provision");
    const inventory = await computers.listManagedBoats(noBoat, cases.map(([state]) => owner(`state-${state}`, state)));
    expect(Object.fromEntries(inventory.instances.map((instance) => [instance.ownerName, instance.state])))
      .toEqual({ running: "running", sleeping: "archived", stopping: "archiving", starting: "starting", error: "error" });
    add("twice-named", "running"); add("twice-named", "sleeping");
    await expect(computers.findBoat(noBoat, "twice-named")).rejects.toMatchObject({ status: 503, message: expect.stringMatching(/Two cloud computers/) });
  });

  it("wakes a sleeping computer on demand, but never for a ready-only join", async () => {
    const computer = add("sleepy-bot", "sleeping");
    await expect(computers.joinReadyBoat(noBoat, "sleepy-bot")).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/sleeping or starting/) });
    expect(ours().some((request) => request.path.endsWith("/wake"))).toBe(false);
    wakeTo = "starting"; startsOnPoll = true;
    expect(await computers.readyBoat(noBoat, "sleepy-bot")).toEqual({ id: computer.id, name: computer.name, state: "running" });
    expect(ours().filter((request) => request.path.endsWith("/wake"))).toHaveLength(1);
    const link = { joinUrl: `https://desktop.example.test/${computer.id}?token=signed`, state: "running" };
    expect(await computers.joinReadyBoat(noBoat, "sleepy-bot")).toEqual(link);
    computer.state = "sleeping"; wakeTo = "running";
    expect(await computers.joinBoat(noBoat, "sleepy-bot")).toEqual(link);
    await expect(computers.joinBoat(noBoat, "no-computer-bot")).rejects.toMatchObject({ message: expect.stringContaining("no computer yet"), status: 409 });
  });

  it("hands back the desktop link within one short poll of a waking computer running", async () => {
    const computer = add("quick-bot", "sleeping");
    wakeTo = "starting";
    const woke = Date.now();
    runsAt = woke + 1_600;
    expect(await computers.joinBoat(noBoat, "quick-bot")).toEqual({ joinUrl: `https://desktop.example.test/${computer.id}?token=signed`, state: "running" });
    const waited = Date.now() - woke;
    expect(waited).toBeGreaterThanOrEqual(1_600);
    expect(waited).toBeLessThan(2_300);
  });

  it("keeps a refused wake's status and code for reading the failed place, and stops on a computer that keeps failing", async () => {
    const limited = add("limited-bot", "sleeping");
    failures.set(`POST /v1/computers/${limited.id}/wake`, { status: 402, error: { code: "at_once", message: "Your Pro plan includes 2 cloud computers at once" } });
    const refused = await computers.readyBoat(noBoat, "limited-bot").catch((error: unknown) => error as Record<string, unknown>);
    expect(refused).toMatchObject({ boatStatus: 402, boatCode: "at_once", message: "Your Pro plan includes 2 cloud computers at once" });
    expect(refused?.status).toBeUndefined();
    add("broken-bot", "error"); wakeTo = "error";
    expect(await computers.readyBoat(noBoat, "broken-bot")).toBeNull();
    expect(ours().filter((request) => request.path.endsWith("/wake"))).toHaveLength(2);
  });

  it("stops at once when a free trial refuses a wake", async () => {
    for (const [status, code] of [[409, "trial_used_up"], [409, "trial_ended"], [503, "trials_off"]] as const) {
      const computer = add(`${code}-bot`, "sleeping");
      failures.set(`POST /v1/computers/${computer.id}/wake`, { status, error: { code, message: `refused: ${code}` } });
      expect(await computers.readyBoat(noBoat, `${code}-bot`).catch((error: unknown) => error)).toMatchObject({ boatStatus: status, boatCode: code, message: `refused: ${code}` });
    }
    expect(ours().filter((request) => request.path.endsWith("/wake"))).toHaveLength(3);
  });

  it("tells Settings when the cloud computers are a free trial, and never counts the trial as other computers", () => {
    const trialHome = mkdtempSync(join(tmpdir(), "laterdog-trial-home-"));
    try {
      vi.stubEnv("LATERDOG_HOME", trialHome);
      vi.stubEnv("LATERDOG_COMPUTERS_API", "");
      expect(computers.describeBoatAccount(noBoat)).toEqual(boat.describeBoatAccount(noBoat));
      writeFileSync(join(trialHome, "computers-trial-key"), `ldt_${"t".repeat(43)}\n`, { mode: 0o600 });
      writeFileSync(join(trialHome, "computers-trial.json"), JSON.stringify({ api: `http://127.0.0.1:${port}/v1`, confirmed: true }));
      expect(computers.describeBoatAccount(withBoat)).toEqual({ configured: true, provider: "laterdog", trial: true });
      expect(computers.boatConfigured(noBoat)).toBe(true);
      expect(computers.otherComputersConfigured(noBoat)).toBe(false);
      expect(computers.otherComputersConfigured(withBoat)).toBe(true);
      writeFileSync(join(trialHome, "computers.json"), JSON.stringify({ api: `http://127.0.0.1:${port}/v1` }));
      expect(computers.describeBoatAccount(noBoat)).toEqual({ configured: true, provider: "laterdog" });
      expect(computers.otherComputersConfigured(noBoat)).toBe(true);
    } finally {
      vi.stubEnv("LATERDOG_HOME", undefined);
      rmSync(trialHome, { recursive: true, force: true });
    }
  });

  describe("a deleted dog frees the free trial's one computer", () => {
    let trialHome = "";
    const startTrial = () => {
      trialHome = mkdtempSync(join(tmpdir(), "laterdog-trial-release-"));
      vi.stubEnv("LATERDOG_HOME", trialHome);
      vi.stubEnv("LATERDOG_COMPUTERS_API", "");
      writeFileSync(join(trialHome, "computers-trial-key"), `${TRIAL_KEY}\n`, { mode: 0o600 });
      writeFileSync(join(trialHome, "computers-trial.json"), JSON.stringify({ api: `http://127.0.0.1:${port}/v1`, confirmed: true }));
      trialOne = true;
    };
    afterEach(() => {
      vi.stubEnv("LATERDOG_HOME", undefined);
      if (trialHome) rmSync(trialHome, { recursive: true, force: true });
      trialHome = "";
      computers.useBoatOwners(() => []);
    });

    it("releases the computer of a dog that is gone, so the next dog gets one", async () => {
      startTrial();
      const first = await computers.provisionBoat(noBoat, "first-dog", "First");
      await expect(computers.provisionBoat(noBoat, "second-dog", "Second")).rejects.toMatchObject({ boatCode: "trial_one_computer" });
      expect(await computers.releaseDeletedDogsComputers(noBoat, [owner("second-dog", "Second")])).toBe(1);
      expect(fleet.has(first.boxId)).toBe(false);
      const second = await computers.provisionBoat(noBoat, "second-dog", "Second");
      expect([...fleet.values()].map((computer) => computer.name)).toEqual([nameFor("second-dog")]);
      expect(second.reused).toBe(false);
    });

    it("frees the slot by itself when the next dog is refused for it, once, and then makes the computer", async () => {
      startTrial();
      await computers.provisionBoat(noBoat, "gone-dog", "Gone");
      computers.useBoatOwners(() => [owner("next-dog", "Next")]);
      const next = await computers.provisionBoat(noBoat, "next-dog", "Next");
      expect([...fleet.keys()]).toEqual([next.boxId]);
      expect(fleet.get(next.boxId)?.name).toBe(nameFor("next-dog"));
      expect(ours().filter((request) => request.method === "DELETE")).toHaveLength(1);
    });

    it("never releases a computer that still has a dog, and keeps the refusal when nothing can be freed", async () => {
      startTrial();
      const kept = await computers.provisionBoat(noBoat, "kept-dog", "Kept");
      expect(await computers.releaseDeletedDogsComputers(noBoat, [owner("kept-dog", "Kept", true)])).toBe(0);
      expect(fleet.has(kept.boxId)).toBe(true);
      computers.useBoatOwners(() => [owner("kept-dog", "Kept"), owner("other-dog", "Other")]);
      await expect(computers.provisionBoat(noBoat, "other-dog", "Other")).rejects.toMatchObject({ boatCode: "trial_one_computer", message: expect.stringMatching(/free trial includes one/) });
      expect(fleet.has(kept.boxId)).toBe(true);
      expect(ours().filter((request) => request.method === "DELETE")).toHaveLength(0);
    });

    it("leaves a paid plan's or the person's own computers alone", async () => {
      add("old-dog", "sleeping");
      expect(await computers.releaseDeletedDogsComputers(noBoat, [])).toBe(0);
      expect(fleet.size).toBe(1);
      startTrial();
      writeFileSync(join(trialHome, "computers.json"), JSON.stringify({ api: `http://127.0.0.1:${port}/v1` }));
      expect(await computers.releaseDeletedDogsComputers(noBoat, [])).toBe(0);
      expect(fleet.size).toBe(1);
    });
  });

  it("runs console commands in the clean environment and refuses oversized ones before any request", async () => {
    add("console-bot", "running");
    await expect(computers.execOnBoat(noBoat, "console-bot", "x".repeat(4001))).rejects.toThrow("maximum 4000 characters");
    expect(requests).toHaveLength(0);
    expect(await computers.execOnBoat(noBoat, "console-bot", `printf '%s' "$HOME"`)).toEqual({ exitCode: 0, stdout: expect.stringMatching(/^ran \d+ characters$/), stderr: "" });
    const sent = JSON.parse(ours().find((request) => request.path.endsWith("/exec"))!.body);
    expect(sent.command).toContain('exec env -i HOME="$HOME"');
    expect(sent.command).toContain("/bin/bash -c");
    expect(sent.timeoutMs).toBe(120_000);
  });

  it("routes a computer's commands and frames by its id, without resolving the dog again", async () => {
    const computer = add("tool-bot", "running");
    expect(await computers.runCommand(noBoat, computer.id, "xdotool getdisplaygeometry", { timeoutMs: 5_000 }))
      .toEqual({ ok: true, exitCode: 0, stdout: expect.any(String), stderr: "" });
    expect(await computers.screenshotBoat(noBoat, "", computer.id, { nativeSize: true })).toEqual({ png: JPEG.toString("base64"), format: "jpeg" });
    expect(ours().map((request) => `${request.method} ${request.path}`)).toEqual([`POST /v1/computers/${computer.id}/exec`, `GET /v1/computers/${computer.id}/screenshot`]);
    expect(await computers.screenshotBoat(noBoat, "tool-bot")).toEqual({ png: JPEG.toString("base64"), format: "jpeg" });

    computer.state = "sleeping";
    expect(await computers.runCommand(noBoat, computer.id, "true")).toEqual({ ok: false, exitCode: null, stdout: "", stderr: "the computer is asleep" });
    await expect(computers.screenshotBoat(noBoat, "tool-bot")).rejects.toThrow("the cloud computer is asleep");
    computer.state = "running"; frame = Buffer.alloc(8 * 1024 * 1024 + 1, 0xff);
    await expect(computers.screenshotBoat(noBoat, "", computer.id)).rejects.toThrow(/8 MB/);

    expect(await computers.runCommand(withBoat, "bx_23456789", "true")).toEqual({ ok: true, exitCode: 0, stdout: "boat", stderr: "" });
    expect(requests.at(-1)?.path).toBe("/api/box/v1/boxes/bx_23456789/commands");
    vi.stubEnv("LATERDOG_COMPUTERS_API", "");
    const count = requests.length;
    await expect(computers.runCommand(withBoat, computer.id, "true")).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/not set up/) });
    expect(requests).toHaveLength(count);
  });

  it("asks the browser to quit before the computer sleeps, and reports a refused sleep", async () => {
    const computer = add("bedtime-bot", "running");
    expect(await computers.sleepBoat(noBoat, "bedtime-bot")).toEqual({ ok: true });
    expect(ours().filter((request) => request.method === "POST").map((request) => request.path.split("/").at(-1))).toEqual(["exec", "sleep"]);
    expect(JSON.parse(ours().find((request) => request.path.endsWith("/exec"))!.body).command).toContain("kill -TERM");
    expect(computer.state).toBe("sleeping");
    requests.length = 0;
    expect(await computers.sleepBoat(noBoat, "bedtime-bot")).toEqual({ ok: true });
    expect(ours().filter((request) => request.method === "POST")).toHaveLength(0);
    computer.state = "running";
    failures.set(`POST /v1/computers/${computer.id}/sleep`, { status: 503, error: { message: "snapshot store unavailable" } });
    await expect(computers.sleepBoat(noBoat, "bedtime-bot")).rejects.toMatchObject({ status: 503, message: expect.stringMatching(/snapshot store unavailable/) });
    await expect(computers.sleepBoat(noBoat, "no-computer-bot")).rejects.toThrow("no computer for this dog");
  });

  it("resets a dog's computer from its snapshot and updates it after waking it, only on later.dog's computers", async () => {
    const computer = add("refresh-bot", "running");
    expect(await computers.resetBoat(noBoat, "refresh-bot")).toEqual({ state: "starting" });
    expect(ours().filter((request) => request.method === "POST").map((request) => request.path)).toEqual([`/v1/computers/${computer.id}/reset`]);
    requests.length = 0;
    computer.state = "sleeping";
    expect(await computers.updateBoat(noBoat, "refresh-bot")).toEqual({ state: "starting" });
    expect(ours().filter((request) => request.method === "POST").map((request) => request.path.split("/").at(-1))).toEqual(["wake", "update"]);
    computer.state = "running";
    failures.set(`POST /v1/computers/${computer.id}/update`, { status: 413, error: { code: "too_large", message: "Its files are larger than 1 GB" } });
    await expect(computers.updateBoat(noBoat, "refresh-bot")).rejects.toMatchObject({ status: 413, code: "too_large", message: expect.stringMatching(/larger than 1 GB/) });
    await expect(computers.resetBoat(noBoat, "no-computer-bot")).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/no cloud computer yet/) });
    vi.stubEnv("LATERDOG_COMPUTERS_API", "");
    await expect(computers.resetBoat(withBoat, "refresh-bot")).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/later.dog cloud computers only/) });
  });

  it("lists only this installation's computers for Settings, owned first, and nothing it did not name", async () => {
    const owned = add("owned-bot", "running");
    const orphan = add("deleted-dog", "sleeping");
    add("", "running", "dog-ffffffffffff-other-123456");
    add("", "running", "my-production-box");
    const inventory = await computers.listManagedBoats(noBoat, [owner("owned-bot", "Research", true)]);
    expect(inventory).toEqual({ configured: true, available: true, problem: null, changeable: true, instances: [
      { boxId: owned.id, name: nameFor("owned-bot"), state: "running", ownerBotId: "owned-bot", ownerName: "Research", orphaned: false, inUse: true },
      { boxId: orphan.id, name: nameFor("deleted-dog"), state: "archived", ownerBotId: null, ownerName: null, orphaned: true, inUse: false },
    ] });
    expect(JSON.stringify(inventory)).not.toMatch(/other-123456|my-production-box/);
    failures.set("GET /v1/computers", { status: 503 });
    expect(await computers.listManagedBoats(noBoat, [])).toMatchObject({ available: true, problem: null });
    failures.set("GET /v1/computers", { status: 503, times: 2 });
    expect(await computers.listManagedBoats(noBoat, [])).toMatchObject({ configured: true, available: false, problem: expect.stringMatching(/503/), credentialRejected: false, instances: [] });
    failures.set("GET /v1/computers", { status: 401 });
    expect(await computers.listManagedBoats(noBoat, [])).toMatchObject({ available: false, credentialRejected: true, problem: expect.stringContaining("computers-key") });
  });

  it("sleeps and deletes only a freshly listed computer, under the route's claim", async () => {
    const computer = add("settings-bot", "running");
    const release = vi.fn();
    const claim = vi.fn((_instance: unknown) => release);
    const owners = [owner("settings-bot")];
    await expect(computers.sleepManagedBoat(noBoat, owners, "cmp_missing", claim)).rejects.toMatchObject({ status: 404 });
    await expect(computers.sleepManagedBoat(noBoat, [owner("settings-bot", "Busy", true)], computer.id, claim))
      .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/in use/) });
    expect(await computers.sleepManagedBoat(noBoat, owners, computer.id, claim)).toEqual({ ok: true });
    expect(computer.state).toBe("sleeping");
    expect(claim.mock.calls.map(([instance]) => instance)).toEqual([expect.objectContaining({ boxId: computer.id, ownerBotId: "settings-bot" })]);
    expect(release).toHaveBeenCalledTimes(1);

    await expect(computers.deleteManagedBoat(noBoat, owners, computer.id, "not-its-name", claim)).rejects.toMatchObject({ status: 409 });
    expect(await computers.deleteManagedBoat(noBoat, owners, computer.id, computer.name, claim)).toEqual({ ok: true });
    expect(fleet.has(computer.id)).toBe(false);
    expect(release).toHaveBeenCalledTimes(2);

    const raced = add("raced-bot", "sleeping");
    failures.set(`DELETE /v1/computers/${raced.id}`, { status: 404 });
    expect(await computers.deleteManagedBoat(noBoat, [owner("raced-bot")], raced.id, raced.name)).toEqual({ ok: true });
    failures.set(`DELETE /v1/computers/${raced.id}`, { status: 500, error: { message: "snapshot store unavailable" } });
    await expect(computers.deleteManagedBoat(noBoat, [owner("raced-bot")], raced.id, raced.name))
      .rejects.toMatchObject({ status: 500, message: expect.stringMatching(/snapshot store unavailable/) });
  });

  it("inspects an identity at the service that issued its id", async () => {
    const computer = add("inspect-bot", "stopping");
    expect(await computers.inspectBoatIdentity(noBoat, computer.id)).toEqual({ available: true, identity: { boxId: computer.id, name: computer.name, state: "archiving" }, problem: null });
    fleet.delete(computer.id);
    expect(await computers.inspectBoatIdentity(noBoat, computer.id)).toEqual({ available: true, identity: null, problem: null });
  });

  it("fails a broken choice where the person sees it, never falling back to Boat", async () => {
    vi.stubEnv("LATERDOG_COMPUTERS_API", "http://computers.example.test/v1");
    expect(computers.boatConfigured(withBoat)).toBe(true);
    expect(computers.describeBoatAccount(withBoat)).toEqual({ configured: true, provider: "laterdog" });
    expect(computers.boatAccount(withBoat)).toBeNull();
    await expect(computers.findBoat(withBoat, "some-bot")).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/HTTPS/) });
    expect(await computers.listManagedBoats(withBoat, [])).toMatchObject({ configured: true, available: false, problem: expect.stringMatching(/HTTPS/) });
    vi.stubEnv("LATERDOG_COMPUTERS_API", `http://127.0.0.1:${port}/v1`);
    vi.stubEnv("LATERDOG_COMPUTERS_KEY_FILE", join(keyDir, "missing"));
    await expect(computers.provisionBoat(withBoat, "some-bot", "Some")).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/does not exist/) });
    expect(requests).toHaveLength(0);
  });
  it("keeps every dog's computers readable when one computer carries a very long reason, and cuts that reason short", async () => {
    const long = add("dog-long-reason", "error");
    long.error = `The computer could not start: ${"x".repeat(2_500)}`;
    add("dog-next-door", "running");
    const inventory = await computers.listManagedBoats(noBoat, [owner("dog-long-reason"), owner("dog-next-door")]);
    expect(inventory).toMatchObject({ available: true, problem: null });
    expect(inventory.instances.map((instance) => instance.ownerBotId).sort()).toEqual(["dog-long-reason", "dog-next-door"]);
    expect(await computers.findBoat(noBoat, "dog-next-door")).toMatchObject({ state: "running" });
  });

  it.each(["command", "engine"] as const)("uses the owner's chosen size when a %s starts the dog's first computer", async (purpose) => {
    const sizing = vi.spyOn(config, "loadConfig").mockReturnValue({ box: { size: "xlarge" } });
    try {
      const botId = `sized-${purpose}`;
      if (purpose === "command") await computers.heavyRunBox(botId, { repository: "owner/repo" });
      else await computers.engineComputer(botId);
      expect(creates().map(({ body }) => JSON.parse(body))).toEqual([{
        name: nameFor(botId), size: "xlarge", ...(purpose === "command" ? { repository: "owner/repo" } : {}),
      }]);
    } finally {
      sizing.mockRestore();
    }
  });

  it("applies an engine computer's new size before it wakes without replacing it", async () => {
    const sizing = vi.spyOn(config, "loadConfig").mockReturnValue({ box: { size: "xlarge" } });
    try {
      const botId = "resize-sleeping-engine";
      const machine = add(botId, "sleeping");
      machine.size = "standard";
      await computers.engineComputer(botId);
      expect(creates()).toHaveLength(0);
      expect(ours().filter(({ method }) => method !== "GET").map(({ method, path, body }) => ({ method, path, body }))).toEqual([
        { method: "PATCH", path: `/v1/computers/${machine.id}`, body: '{"size":"xlarge"}' },
        { method: "POST", path: `/v1/computers/${machine.id}/wake`, body: "{}" },
      ]);
    } finally {
      sizing.mockRestore();
    }
  });

  it("can select a previously used size again without restarting the home", async () => {
    const sizing = vi.spyOn(config, "loadConfig");
    try {
      const botId = "resized-repeatedly";
      const machine = add(botId, "running");
      machine.size = "standard";
      for (const size of ["xlarge", "large", "xlarge"] as const) {
        sizing.mockReturnValue({ box: { size } });
        await computers.engineComputer(botId);
        expect(machine.size).toBe(size);
      }
      expect(ours().filter(({ method }) => method === "PATCH")).toHaveLength(3);
      expect(creates()).toHaveLength(0);
    } finally {
      sizing.mockRestore();
    }
  });

  it("never opens, wakes or makes a computer for a deleted dog, and deletes only its own named computers", async () => {
    const retired = await import("./laterdog/retired-dogs.ts");
    const dir = mkdtempSync(join(tmpdir(), "laterdog-retired-"));
    const file = join(dir, "dog-retirements.json");
    retired.useRetiredDogs(file);
    try {
      const sleeper = add("deleted-sleeper", "sleeping");
      add("neighbour", "running");
      retired.writeRetiredDogs(file, { "deleted-new": { folders: ["dog"], box: false, claimedAt: 1 }, "deleted-sleeper": { folders: ["dog"], box: false, claimedAt: 1 } });
      await expect(computers.engineComputer("deleted-new")).rejects.toMatchObject({ code: "EDOGGONE" });
      await expect(computers.engineComputer("deleted-sleeper")).rejects.toMatchObject({ code: "EDOGGONE" });
      await expect(computers.heavyRunBox("deleted-new")).rejects.toMatchObject({ code: "EDOGGONE" });
      await expect(computers.provisionBoat(noBoat, "deleted-new", "Gone")).rejects.toMatchObject({ code: "EDOGGONE" });
      expect(await computers.jobComputer("deleted-sleeper")).toEqual({ state: "gone" });
      expect(creates()).toHaveLength(0);
      expect(ours().filter((request) => request.path.endsWith("/wake"))).toHaveLength(0);
      expect(await computers.dogComputerIds("deleted-sleeper")).toEqual([sleeper.id]);
      expect(await computers.removeDogComputers("deleted-sleeper")).toEqual([sleeper.id]);
      expect([...fleet.values()].map((computer) => computer.name)).toEqual([nameFor("neighbour")]);
      expect(await computers.removeDogComputers("deleted-new")).toEqual([]);
      expect(creates()).toHaveLength(0);
    } finally {
      retired.useRetiredDogs(undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("waking a computer for run_on_computer", () => {
    const wakes = () => ours().filter((request) => request.method === "POST" && request.path.endsWith("/wake")).length;
    const sleeping = (botId: string) => { const computer = add(botId, "sleeping"); wakeTo = "starting"; pollStepMs = 10_000; return computer; };
    let savedWakePoll: string | undefined;
    beforeEach(() => {
      savedWakePoll = process.env.LATERDOG_COMPUTER_WAKE_POLL_MS;
      process.env.LATERDOG_COMPUTER_WAKE_POLL_MS = "1";
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-10T01:00:00Z"));
    });
    afterEach(() => {
      vi.useRealTimers();
      if (savedWakePoll === undefined) delete process.env.LATERDOG_COMPUTER_WAKE_POLL_MS;
      else process.env.LATERDOG_COMPUTER_WAKE_POLL_MS = savedWakePoll;
    });

    it("opens one native engine after a 184-second snapshot boot without replacing or rewaking its computer", async () => {
      const bot = "dog-native-cold";
      const computer = sleeping(bot);
      pollStepMs = 23_000;
      const began = Date.now();
      runsAt = began + 184_000;
      const { box } = await computers.engineComputer(bot);
      expect(Date.now() - began).toBeGreaterThanOrEqual(184_000);
      await box.exec("native dispatch", 10_000);
      expect(ours().filter(request => request.path === `/v1/computers/${computer.id}/exec`)).toHaveLength(1);
      expect(wakes()).toBe(1);
      expect(creates()).toHaveLength(0);
    });

    it("stops waiting for a cancelled native engine before dispatch", async () => {
      const bot = "dog-cancelled-engine";
      sleeping(bot);
      const abort = new AbortController();
      onStartingPoll = () => abort.abort();
      const opening = computers.engineComputer(bot, abort.signal);
      await expect(opening).rejects.toMatchObject({ name: "AbortError" });
      expect(wakes()).toBe(1);
      expect(ours().filter(request => request.path.endsWith("/exec"))).toHaveLength(0);
      expect(creates()).toHaveLength(0);
    });

    it.each([95_000, 240_000])("waits for a snapshot boot of %i ms with one wake and no create", async (bootMs) => {
      const computer = sleeping("dog-heavy-boot");
      runsAt = Date.now() + bootMs;
      const run = await computers.heavyRunBox("dog-heavy-boot", { budgetMs: 290_000 });
      expect(run.box).toBeDefined();
      expect(fleet.get(computer.id)?.state).toBe("running");
      expect(wakes()).toBe(1);
      expect(creates()).toHaveLength(0);
    });

    it("says the computer is still starting when one call's window ends, without waking it again", async () => {
      sleeping("dog-heavy-window");
      runsAt = Date.now() + 280_000;
      await expect(computers.heavyRunBox("dog-heavy-window", { budgetMs: 120_000 })).rejects.toMatchObject({ code: "still_starting" });
      const run = await computers.heavyRunBox("dog-heavy-window", { budgetMs: 290_000 });
      expect(run.box).toBeDefined();
      expect(wakes()).toBe(1);
      expect(creates()).toHaveLength(0);
    });

    it("gives up at the service's boot budget when the computer never starts", async () => {
      sleeping("dog-heavy-stuck");
      const started = Date.now();
      await expect(computers.heavyRunBox("dog-heavy-stuck")).rejects.toMatchObject({ code: "did_not_start", message: expect.stringMatching(/^Your cloud computer did not start\. The computer could not start\. Nothing was run/) });
      expect(Date.now() - started).toBeGreaterThanOrEqual(330_000);
      expect(wakes()).toBe(1);
    });

    it("fails at once when the computer reports an error while starting, without waking it again", async () => {
      sleeping("dog-heavy-error");
      failsAt = Date.now() + 30_000;
      const started = Date.now();
      await expect(computers.heavyRunBox("dog-heavy-error", { budgetMs: 290_000 })).rejects.toThrow(/did not start/);
      expect(Date.now() - started).toBeLessThan(60_000);
      expect(wakes()).toBe(1);
      expect(creates()).toHaveLength(0);
    });

    it("stops waiting, and never wakes it again, once the caller no longer wants it", async () => {
      sleeping("dog-heavy-stop");
      let wanted = true;
      runsAt = Date.now() + 200_000;
      onStartingPoll = () => { wanted = false; };
      const run = computers.heavyRunBox("dog-heavy-stop", { budgetMs: 290_000, wanted: () => wanted });
      await expect(run).rejects.toThrow(/did not start/);
      expect(wakes()).toBe(1);
    });

    it("does not wake a computer again on the next call once it went from starting to error", async () => {
      const computer = sleeping("dog-heavy-later-error");
      runsAt = Date.now() + 400_000;
      const root = mkdtempSync(join(tmpdir(), "heavy-later-error-"));
      mkdirSync(join(root, "site"));
      const ran: string[] = [];
      const runs = { record: () => null, run: async () => { ran.push("run"); throw new Error("not reached"); }, finish: async () => { throw new Error("not reached"); } } as unknown as ComputerRuns;
      const call = () => handleComputerRun({ botId: "dog-heavy-later-error", body: { command: "pnpm test", folder: join(root, "site") }, workingFolder: null, allowedRoots: [root] }, { runs, computer: computers.heavyRunBox, repositoryOf: () => null });
      expect(await call()).toEqual({ status: 200, text: STILL_STARTING_TEXT });
      failsAt = Date.now();
      const started = Date.now();
      const second = await call();
      expect(second.status).toBe(502);
      expect(second.error).toMatch(/^Your cloud computer did not start\. It did not finish starting within 5 minutes\. Nothing was run.* reset it in Settings → Computer → Cloud computers\./);
      expect(Date.now() - started).toBeLessThan(60_000);
      expect(fleet.get(computer.id)?.state).toBe("error");
      expect(wakes()).toBe(1);
      expect(creates()).toHaveLength(0);
      expect(ran).toEqual([]);
    });

    it("fails without a wake when the computer's last start failed or its state is unknown before the call", async () => {
      add("dog-heavy-was-error", "error").lastStart = { generation: 3, outcome: "failed" };
      add("dog-heavy-odd", "migrating" as State);
      await expect(computers.heavyRunBox("dog-heavy-was-error")).rejects.toThrow(/^Your cloud computer did not start\. The computer could not start\. Nothing was run.* reset it in Settings → Computer → Cloud computers\./);
      await expect(computers.heavyRunBox("dog-heavy-odd")).rejects.toThrow(/does not know/);
      expect(wakes()).toBe(0);
      expect(creates()).toHaveLength(0);
    });

    it("waits on a start the start budget in all across calls, then says once that it did not start, and never waits again", async () => {
      const computer = sleeping("dog-heavy-across");
      runsAt = Date.now() + 3_600_000;
      const root = mkdtempSync(join(tmpdir(), "heavy-across-"));
      mkdirSync(join(root, "site"));
      const runs = { record: () => null, run: async () => { throw new Error("not reached"); }, finish: async () => { throw new Error("not reached"); } } as unknown as ComputerRuns;
      const call = () => handleComputerRun({ botId: "dog-heavy-across", body: { command: "pnpm test", folder: join(root, "site") }, workingFolder: null, allowedRoots: [root] }, { runs, computer: computers.heavyRunBox, repositoryOf: () => null });
      const started = Date.now();
      expect(await call()).toEqual({ status: 200, text: STILL_STARTING_TEXT });
      const second = await call();
      expect(second).toMatchObject({ status: 502, error: expect.stringMatching(/^Your cloud computer did not start\. The computer could not start\. Nothing was run, and waiting longer will not help\. Carry on without it: do light work in your folder here, and tell the person what you could not do\./) });
      expect(Date.now() - started).toBeGreaterThanOrEqual(330_000);
      expect(Date.now() - started).toBeLessThanOrEqual(350_000);
      const settled = Date.now();
      expect(await call()).toEqual(second);
      expect(Date.now() - settled).toBeLessThan(25_000);
      expect(fleet.get(computer.id)?.state).toBe("starting");
      expect(wakes()).toBe(1);
      expect(creates()).toHaveLength(0);
    });

    it("tries a wake the service could not start three times over about 30 seconds, then tells the dog in plain words and wakes it no more", async () => {
      const computer = add("dog-heavy-refused", "sleeping");
      pollStepMs = 10_000;
      failures.set(`POST /v1/computers/${computer.id}/wake`, { status: 502, error: { code: "start_failed", message: "The computer could not start: placement failed on host-7 in colo SJC" }, times: 10_000 });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const started = Date.now();
        const told = await computers.heavyRunBox("dog-heavy-refused", { budgetMs: 240_000 }).catch((error: Error & { code?: string }) => error);
        expect(told).toMatchObject({ code: "did_not_start", message: expect.stringMatching(/^Your cloud computer did not start\. The cloud could not start it\. Nothing was run.* reset it in Settings → Computer → Cloud computers\./) });
        expect((told as Error).message).not.toMatch(/placement|host-7|colo/);
        expect(wakes()).toBe(3);
        expect(Date.now() - started).toBeGreaterThanOrEqual(30_000);
        expect(Date.now() - started).toBeLessThan(90_000);
        expect(warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("placement failed on host-7"))).toHaveLength(3);
        await expect(computers.heavyRunBox("dog-heavy-refused")).rejects.toMatchObject({ code: "did_not_start" });
        expect(wakes()).toBe(3);
        expect(creates()).toHaveLength(0);
        expect(ours().filter((request) => request.method === "DELETE" || request.method === "PATCH")).toEqual([]);
      } finally { warn.mockRestore(); }
    });

    it("runs once a wake the service could not start succeeds on a later try", async () => {
      const computer = add("dog-heavy-refused-once", "sleeping");
      pollStepMs = 10_000;
      failures.set(`POST /v1/computers/${computer.id}/wake`, { status: 502, error: { code: "start_failed", message: "The computer could not start: busy" }, times: 2 });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        expect(await computers.heavyRunBox("dog-heavy-refused-once", { budgetMs: 240_000 })).toMatchObject({ box: expect.anything() });
        expect(wakes()).toBe(3);
      } finally { warn.mockRestore(); }
    });

    it.each([
      ["is read as running", async (id: string, computer: FakeComputer) => { computer.state = "running"; await computers.findBoat(noBoat, id); computer.state = "sleeping"; }],
      ["is woken from Settings", async (id: string) => { expect(await computers.readyBoat(noBoat, id, 30_000)).toMatchObject({ state: "running" }); fleet.forEach((computer) => { computer.state = "sleeping"; }); }],
      ["is reset by the person", async (id: string) => { await computers.resetBoat(noBoat, id); runsAt = Date.now() + 60_000; }],
    ] as const)("forgets a refused start once the computer %s, so the dog is never told a healthy computer did not start", async (_how, after) => {
      const id = `dog-heavy-forget-${Math.random().toString(36).slice(2, 8)}`;
      const computer = add(id, "sleeping");
      pollStepMs = 10_000;
      failures.set(`POST /v1/computers/${computer.id}/wake`, { status: 502, error: { code: "start_failed", message: "The computer could not start: busy" }, times: 3 });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await expect(computers.heavyRunBox(id, { budgetMs: 240_000 })).rejects.toMatchObject({ code: "did_not_start" });
        await after(id, computer);
        expect(await computers.heavyRunBox(id, { budgetMs: 240_000 })).toMatchObject({ box: expect.anything() });
      } finally { warn.mockRestore(); }
    });

    const refuseWakes = (computer: FakeComputer) => failures.set(`POST /v1/computers/${computer.id}/wake`, { status: 502, error: { code: "start_failed", message: "The computer could not start: busy" }, times: 3 });
    const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
    const runs = async (botId: string) => (await (await computers.heavyRunBox(botId, { budgetMs: 240_000 })).box.exec("echo ok", 10_000)).exitCode;
    const notStarted = async (botId: string) => expect(computers.heavyRunBox(botId, { budgetMs: 240_000 })).rejects.toMatchObject({ code: "did_not_start" });

    it("tries a computer the service refused again 10 minutes after the refusals, as a first call would, and never wakes it within them", async () => {
      const computer = add("dog-heavy-retry", "sleeping");
      pollStepMs = 10_000;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        refuseWakes(computer);
        await notStarted("dog-heavy-retry");
        expect(wakes()).toBe(3);
        later(RETRY_FAILED_START_AFTER_MS - 120_000);
        await notStarted("dog-heavy-retry");
        expect(wakes()).toBe(3);
        later(150_000);
        refuseWakes(computer);
        await notStarted("dog-heavy-retry");
        expect(wakes()).toBe(6);
        later(RETRY_FAILED_START_AFTER_MS - 120_000);
        await notStarted("dog-heavy-retry");
        expect(wakes()).toBe(6);
        later(150_000);
        expect(await runs("dog-heavy-retry")).toBe(0);
        expect(wakes()).toBe(7);
        computer.state = "sleeping";
        expect(await runs("dog-heavy-retry")).toBe(0);
        expect(wakes()).toBe(8);
      } finally { warn.mockRestore(); }
    });

    it.each([
      ["with the time the service gave", (computer: FakeComputer) => { computer.lastStart = { generation: 2, outcome: "failed", at: new Date(Date.now() - 60_000).toISOString(), ms: 30_000 }; }],
      ["with no time from an older service", (computer: FakeComputer) => { computer.lastStart = { generation: 2, outcome: "failed" }; }],
    ] as const)("wakes a computer whose boot failed, %s, once 10 minutes have passed since the failure, and never within them", async (_how, failedBoot) => {
      const id = `dog-heavy-boot-${_how.length}`;
      const computer = add(id, "error");
      computer.error = "The desktop did not become ready within 5 minutes.";
      failedBoot(computer);
      pollStepMs = 10_000;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await notStarted(id);
        later(RETRY_FAILED_START_AFTER_MS - 150_000);
        await notStarted(id);
        expect(wakes()).toBe(0);
        later(150_000);
        refuseWakes(computer);
        await notStarted(id);
        expect(wakes()).toBe(3);
        later(RETRY_FAILED_START_AFTER_MS - 120_000);
        await notStarted(id);
        expect(wakes()).toBe(3);
        later(150_000);
        expect(await runs(id)).toBe(0);
        expect(wakes()).toBe(4);
        computer.state = "sleeping";
        expect(await runs(id)).toBe(0);
        expect(wakes()).toBe(5);
      } finally { warn.mockRestore(); }
    });

    it("reads the computer again once its start clock is spent, so a start the service called failed gets the failed-start answer", async () => {
      sleeping("dog-heavy-unwatched");
      runsAt = Date.now() + 3_600_000;
      await expect(computers.heavyRunBox("dog-heavy-unwatched", { budgetMs: 240_000 })).rejects.toMatchObject({ code: "still_starting" });
      await expect(computers.heavyRunBox("dog-heavy-unwatched", { budgetMs: 240_000 })).rejects.toMatchObject({ code: "did_not_start" });
      failsAt = Date.now() + 15_000;
      const told = await computers.heavyRunBox("dog-heavy-unwatched", { budgetMs: 240_000 }).catch((error: Error) => error.message);
      expect(told).toMatch(/^Your cloud computer did not start\. It did not finish starting within 5 minutes\. Nothing was run.* reset it in Settings → Computer → Cloud computers\./);
      expect(wakes()).toBe(1);
    });

    it("tells the dog the reason the computer gave for not starting", async () => {
      const computer = add("dog-heavy-reason", "error");
      computer.error = "The computer stopped while restoring its snapshot.";
      await expect(computers.heavyRunBox("dog-heavy-reason")).rejects.toMatchObject({
        code: "did_not_start", message: expect.stringMatching(/^Your cloud computer did not start\. It stopped while bringing back its saved files\. Nothing was run/),
      });
      const raw = add("dog-heavy-raw-reason", "error");
      raw.error = "The computer could not start: Container placement failed in colo SJC (id 7f3a9c, DurableObject reset)";
      const told = await computers.heavyRunBox("dog-heavy-raw-reason").catch((error: Error) => error.message);
      expect(told).toMatch(/^Your cloud computer did not start\. The cloud could not start it\. Nothing was run/);
      expect(told).not.toMatch(/placement|colo|7f3a9c|DurableObject/);
      expect(wakes()).toBe(0);
    });

    it("wakes a computer that stopped while it was running, and never renames, replaces or deletes it", async () => {
      const stopped = add("dog-heavy-stopped", "error");
      stopped.error = "The computer stopped unexpectedly, so changes since it last went to sleep are gone.";
      stopped.lastStart = { generation: 4, outcome: "ready" };
      expect(await computers.heavyRunBox("dog-heavy-stopped")).toMatchObject({ box: expect.anything() });
      expect(ours().filter((request) => request.method === "DELETE" || request.method === "PATCH")).toEqual([]);
      expect(creates()).toHaveLength(0);
      expect(wakes()).toBe(1);
      expect(fleet.get(stopped.id)?.name).toBe(nameFor("dog-heavy-stopped"));
    });

    it("answers at once once the screen's start gave up on the same computer", async () => {
      sleeping("dog-heavy-screen-gave-up");
      runsAt = Date.now() + 3_600_000;
      await expect(computers.heavyRunBox("dog-heavy-screen-gave-up", { budgetMs: 60_000 })).rejects.toMatchObject({ code: "still_starting" });
      computers.startDidNotFinish("dog-heavy-screen-gave-up");
      const asked = Date.now();
      await expect(computers.heavyRunBox("dog-heavy-screen-gave-up", { budgetMs: 240_000 })).rejects.toMatchObject({ code: "did_not_start" });
      expect(Date.now() - asked).toBeLessThan(25_000);
    });

    it("counts a new start attempt afresh when the computer's start generation changes", async () => {
      const computer = add("dog-heavy-new-attempt", "starting");
      computer.lastStart = { generation: 1, outcome: "starting" };
      pollStepMs = 10_000;
      runsAt = Date.now() + 3_600_000;
      await expect(computers.heavyRunBox("dog-heavy-new-attempt", { budgetMs: 240_000 })).rejects.toMatchObject({ code: "still_starting" });
      computer.lastStart = { generation: 2, outcome: "starting" };
      await expect(computers.heavyRunBox("dog-heavy-new-attempt", { budgetMs: 240_000 })).rejects.toMatchObject({ code: "still_starting" });
      await expect(computers.heavyRunBox("dog-heavy-new-attempt", { budgetMs: 240_000 })).rejects.toMatchObject({ code: "did_not_start" });
    }, 60_000);

    it("counts a start afresh after a wake from any other path, such as Settings", async () => {
      const computer = sleeping("dog-heavy-woken-elsewhere");
      runsAt = Date.now() + 3_600_000;
      await expect(computers.heavyRunBox("dog-heavy-woken-elsewhere", { budgetMs: 240_000 })).rejects.toMatchObject({ code: "still_starting" });
      await expect(computers.heavyRunBox("dog-heavy-woken-elsewhere", { budgetMs: 240_000 })).rejects.toMatchObject({ code: "did_not_start" });
      computer.state = "sleeping";
      expect(await computers.readyBoat(noBoat, "dog-heavy-woken-elsewhere", 30_000)).toBeNull();
      expect(fleet.get(computer.id)?.state).toBe("starting");
      await expect(computers.heavyRunBox("dog-heavy-woken-elsewhere", { budgetMs: 60_000 })).rejects.toMatchObject({ code: "still_starting" });
    });

    it("keeps saying still starting through a longer second start, past the usual start budget, until it is up", async () => {
      const computer = add("dog-heavy-patient", "starting");
      computer.lastStart = { generation: 2, outcome: "starting", patient: true };
      pollStepMs = 10_000;
      runsAt = Date.now() + 900_000;
      for (let call = 0; call < 3; call += 1) {
        await expect(computers.heavyRunBox("dog-heavy-patient", { budgetMs: 240_000 })).rejects.toMatchObject({ code: "still_starting" });
      }
      expect(await computers.heavyRunBox("dog-heavy-patient", { budgetMs: 290_000 })).toMatchObject({ box: expect.anything() });
      expect(wakes()).toBe(0);
    });

    it("says still starting, not did not start, when its own wake turns out to be a longer second start", async () => {
      const computer = sleeping("dog-heavy-patient-wake");
      computer.lastStart = { generation: 3, outcome: "starting", patient: true };
      runsAt = Date.now() + 3_600_000;
      await expect(computers.heavyRunBox("dog-heavy-patient-wake", { budgetMs: 400_000 })).rejects.toMatchObject({ code: "still_starting" });
      expect(wakes()).toBe(1);
    });

    it("wakes once for adjacent calls and leaves the computer running for the service's idle policy, even when one call is abandoned", async () => {
      const computer = sleeping("dog-heavy-adjacent");
      runsAt = Date.now() + 95_000;
      const root = mkdtempSync(join(tmpdir(), "heavy-adjacent-"));
      mkdirSync(join(root, "site"));
      const finished = { id: "abcd1234", state: "finished" as const, exitCode: 0, output: "ok", broughtBack: [], skipped: [], sentFiles: 0, sentBytes: 0 };
      const ran: string[] = [];
      const runs = { record: () => null, run: async () => { ran.push("run"); return finished; }, finish: async () => finished, leftBehind: async () => [] } as unknown as ComputerRuns;
      const call = (active?: () => boolean) => handleComputerRun({ botId: "dog-heavy-adjacent", body: { command: "pnpm test", folder: join(root, "site") }, workingFolder: null, allowedRoots: [root], ...(active ? { active } : {}) }, { runs, computer: computers.heavyRunBox, repositoryOf: () => null });
      expect((await call()).status).toBe(200);
      expect((await call()).status).toBe(200);
      expect((await call(() => false)).status).toBe(409);
      expect(ran).toEqual(["run", "run"]);
      expect(wakes()).toBe(1);
      expect(creates()).toHaveLength(0);
      expect(ours().filter((request) => request.method === "POST" && request.path.endsWith("/sleep"))).toHaveLength(0);
      expect(fleet.get(computer.id)?.state).toBe("running");
    });
  });

});

describe("the size of the owner's dogs' cloud computers", () => {
  it("follows the home's chosen size, and changes a computer only when it differs", async () => {
    const { needsResize, wantedSize } = await import("./computers.ts");
    expect(wantedSize({ box: { size: "xlarge" } } as never)).toBe("xlarge");
    expect(wantedSize({} as never)).toBeUndefined();
    expect(needsResize({ size: "standard" }, "xlarge")).toBe(true);
    expect(needsResize({ size: "xlarge" }, "xlarge")).toBe(false);
    expect(needsResize({ size: "standard" }, undefined)).toBe(false);
    expect(needsResize({}, "xlarge")).toBe(false);
  });

  it("keeps the 400ms wake poll interval by default unless explicitly overridden for isolated tests", async () => {
    const { WAKE_POLL_MS, computerWakePollMs } = await import("./computers.ts");
    expect(computerWakePollMs({})).toBe(WAKE_POLL_MS);
    expect(computerWakePollMs({ LATERDOG_COMPUTER_WAKE_POLL_MS: "1" })).toBe(1);
    expect(computerWakePollMs({ LATERDOG_COMPUTER_WAKE_POLL_MS: "0" })).toBe(WAKE_POLL_MS);
    expect(computerWakePollMs({ LATERDOG_COMPUTER_WAKE_POLL_MS: "soon" })).toBe(WAKE_POLL_MS);
  });
});
