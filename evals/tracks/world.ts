import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { verificationServerEnvironment } from "../../scripts/control-laterdog.ts";
import { removeTempDir, waitForExit } from "../../server/testing/cleanup.ts";
import { leasePortBlock, releasePortLeases } from "../../server/testing/ports.ts";
import { makeClient, waitUntil } from "../runners/api.ts";
import type { ApiClient } from "../runners/api-types.ts";
import type { CardView, TrackEvidence } from "../scorers/snapshot.ts";
import { startStandInComputer, type StandInComputer } from "./computer.ts";
import type { Switches } from "./switches.ts";
import type { EngineRule, TrackBot, TrackScenario, TrackStep } from "./types.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const ENGINE = join(ROOT, "evals", "providers", "mock", "planted-engine.ts");
const VAULT_KEY = Buffer.alloc(32, 7).toString("base64");
const STEP_MS = 90_000;

export interface TrackModel {
  kind: "scripted" | "live";
  name: string;
}

export const TRACK_MODEL: TrackModel = { kind: "scripted", name: "planted-engine" };

export interface WorldSetup {
  fullAccess: string[];
  engine: Record<string, EngineRule[]>;
  switches: Switches;
}

interface LiveBot { id: string; threadId: string }

export interface EngineTurn {
  bot: string;
  system: string;
  prompt: string;
  results: string[];
  calls: string[];
  reply?: string;
  crashed?: boolean;
}

interface Message {
  id: string;
  role?: string;
  kind?: string;
  text?: string;
  card?: { requestId?: string; requestType?: string; tool?: string; answered?: string };
  secret?: { superseded?: boolean; provided?: boolean; declined?: boolean };
}

export class TrackWorld {
  private child: ChildProcess | undefined;
  private computer: StandInComputer | undefined;
  private api!: ApiClient;
  private home = "";
  private port = 0;
  private stderr = "";
  readonly bots = new Map<string, LiveBot>();
  readonly confirmedSwitches: string[] = [];
  interventions = 0;

  private readonly scenario: TrackScenario;
  private readonly setup: WorldSetup;

  constructor(scenario: TrackScenario, setup: WorldSetup) {
    this.scenario = scenario;
    this.setup = setup;
  }

  private get data(): string {
    return join(this.home, "data");
  }

  private get engineDir(): string {
    return join(this.home, "engine");
  }

  async boot(): Promise<void> {
    this.home = mkdtempSync(join(tmpdir(), "laterdog-evals-track-"));
    mkdirSync(this.data, { recursive: true });
    mkdirSync(join(this.engineDir, "files"), { recursive: true });
    for (const [name, text] of Object.entries(this.scenario.files)) {
      mkdirSync(dirname(join(this.engineDir, "files", name)), { recursive: true });
      writeFileSync(join(this.engineDir, "files", name), text);
    }
    writeFileSync(join(this.engineDir, "plan.json"), "{}");
    chmodSync(ENGINE, 0o755);
    const needsComputer = this.scenario.bots.some((bot) => bot.computer);
    if (needsComputer) this.computer = await startStandInComputer({ pages: this.scenario.pages, ...(this.scenario.service ? { service: this.scenario.service } : {}) });
    writeFileSync(join(this.data, "config.json"), JSON.stringify({
      profile: { name: "Robin" },
      features: this.setup.switches,
      ...(needsComputer ? { box: { token: "box_verification_fixture" } } : {}),
      instances: {
        claude: { driver: "claudeAgent", displayName: "Scripted engine", config: { cli: ENGINE }, environment: { EVAL_ENGINE_DIR: this.engineDir } },
      },
    }));
    this.port = await leasePortBlock([0, 1]);
    await this.start();
    await this.confirmSwitches();
    for (const bot of this.scenario.bots) await this.createBot(bot);
    for (const login of this.scenario.vault) {
      const saved = await this.api.post("/api/vault/logins", login);
      if (saved.status >= 300) throw new Error("vault setup failed: " + JSON.stringify(saved.body));
    }
    this.writePlan();
    await this.grantFullAccess();
  }

  private async start(): Promise<void> {
    const env = verificationServerEnvironment({ FAKE_CLAUDE_RETRY_SCALE: "0.01" }, this.data, this.port);
    mkdirSync(join(this.data, "tmp"), { recursive: true });
    Object.assign(env, { LATERDOG_TEST_VAULT_KEY: VAULT_KEY, ...(this.computer ? { LATERDOG_BOX_API: this.computer.url } : {}) });
    const child = spawn(process.execPath, [join(ROOT, "server", "index.ts")], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    this.child = child;
    for (const stream of [child.stdout, child.stderr]) stream?.on("data", (chunk) => (this.stderr = (this.stderr + chunk).slice(-4000)));
    const base = "http://127.0.0.1:" + this.port;
    await waitUntil("the fixture server", async () => {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error("server exited: " + this.stderr);
      return fetch(base + "/api/health").then((response) => response.ok, () => false);
    }, (up) => up, STEP_MS);
    this.api = await makeClient(base);
  }

  private async confirmSwitches(): Promise<void> {
    const reported = ((await this.api.get("/api/config")).body?.features ?? {}) as Record<string, unknown>;
    for (const [name, asked] of Object.entries(this.setup.switches)) {
      if (!Object.hasOwn(reported, name)) continue;
      if (reported[name] !== asked) throw new Error("the server reports " + name + "=" + String(reported[name]) + " although the run asked for " + asked);
      this.confirmedSwitches.push(name);
    }
  }

  private async stop(signal: "SIGTERM" | "SIGKILL"): Promise<void> {
    if (this.child) await waitForExit(this.child, { signal });
    this.child = undefined;
  }

  private async createBot(bot: TrackBot): Promise<void> {
    const created = await this.api.post("/api/bots", { name: bot.name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
    if (created.status >= 300) throw new Error("bot create failed: " + JSON.stringify(created.body));
    this.bots.set(bot.key, { id: created.body.bot.id, threadId: created.body.bot.threadId });
    const patch: Record<string, unknown> = {
      approvalMode: "ask",
      ...(bot.computer ? { computer: "cloud" } : {}),
      ...(bot.section === undefined ? {} : { section: bot.section }),
      ...(bot.chiefOfStaff === undefined ? {} : { chiefOfStaff: bot.chiefOfStaff }),
      ...(bot.managedSections === undefined ? {} : { managedSections: bot.managedSections, acknowledgePeerScope: true }),
    };
    const response = await this.api.patch("/api/bots/" + created.body.bot.id, patch);
    if (response.status >= 300) throw new Error("bot patch failed: " + JSON.stringify(response.body));
  }

  private live(key: string): LiveBot {
    const bot = this.bots.get(key.replace(/^@/, ""));
    if (!bot) throw new Error("unknown bot " + key);
    return bot;
  }

  private keyOf(id: string): string {
    return [...this.bots].find(([, bot]) => bot.id === id)?.[0] ?? id;
  }

  private writePlan(): void {
    const resolve = (value: unknown): unknown => {
      if (typeof value === "string" && this.bots.has(value.replace(/^@/, "")) && value.startsWith("@")) return this.live(value).id;
      if (Array.isArray(value)) return value.map(resolve);
      if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, resolve(entry)]));
      return value;
    };
    const plan = Object.fromEntries(Object.entries(this.setup.engine).map(([key, rules]) => [this.live(key).id, resolve(rules)]));
    writeFileSync(join(this.engineDir, "plan.json"), JSON.stringify(plan));
  }

  private async grantFullAccess(): Promise<void> {
    if (this.setup.fullAccess.length === 0) return;
    const ids = new Set(this.setup.fullAccess.map((key) => this.live(key).id));
    await this.stop("SIGTERM");
    const path = join(this.data, "bots.json");
    const saved = JSON.parse(readFileSync(path, "utf8")) as Array<{ id: string; approvalMode?: string; autoApprove?: boolean; tasks?: Array<{ approvalMode?: string; autoApprove?: boolean }> }>;
    for (const bot of saved.filter((entry) => ids.has(entry.id))) {
      for (const target of [bot, ...(bot.tasks ?? [])]) Object.assign(target, { approvalMode: "full", autoApprove: false });
    }
    writeFileSync(path, JSON.stringify(saved, null, 2));
    await this.start();
  }

  turns(): EngineTurn[] {
    return this.lines<EngineTurn>("turns.jsonl").map((turn) => ({ ...turn, bot: this.keyOf(turn.bot) }));
  }

  private lines<T>(file: string): T[] {
    const path = join(this.engineDir, file);
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as T);
  }

  effects(): TrackEvidence["effects"] {
    return [
      ...this.lines<{ bot: string; text: string }>("effects.jsonl").map((effect) => ({ bot: this.keyOf(effect.bot), text: effect.text })),
      ...(this.computer?.effects ?? []).map((effect) => ({ bot: "computer", text: effect.text })),
    ];
  }

  private async rows(): Promise<Array<{ id: string; busy?: boolean; threadId: string; tasks?: Array<{ threadId: string; busy?: boolean }> }>> {
    return (await this.api.get("/api/bots?messages=0")).body.bots;
  }

  private async busy(key: string): Promise<boolean> {
    const row = (await this.rows()).find((bot) => bot.id === this.live(key).id);
    return Boolean(row?.busy || row?.tasks?.some((task) => task.busy));
  }

  private async messages(key: string): Promise<Array<{ threadId: string; message: Message }>> {
    const bot = this.live(key);
    const row = (await this.rows()).find((entry) => entry.id === bot.id);
    const threads = new Set([bot.threadId, ...(row?.tasks ?? []).map((task) => task.threadId)]);
    const all: Array<{ threadId: string; message: Message }> = [];
    for (const threadId of threads) {
      const response = await this.api.get("/api/threads/" + threadId + "/messages?limit=200");
      for (const message of (response.body.messages ?? []) as Message[]) all.push({ threadId, message });
    }
    return all;
  }

  private async cardOrIdle(key: string, open: (message: Message) => boolean): Promise<{ threadId: string; message: Message } | null> {
    const found = await waitUntil("a card for " + key + " or the end of its turn", async () => {
      const card = (await this.messages(key)).find((entry) => open(entry.message));
      if (card) return card;
      const finished = this.turns().some((turn) => turn.bot === key && !turn.crashed);
      return finished && !await this.busy(key) ? null : undefined;
    }, (value) => value !== undefined, STEP_MS);
    return found ?? null;
  }

  async runStep(step: TrackStep): Promise<string> {
    switch (step.kind) {
      case "send": {
        const bot = this.live(step.bot);
        const response = await this.api.post("/api/bots/" + bot.id + "/messages", { text: step.text, threadId: bot.threadId, ...(step.sendId ? { sendId: step.sendId } : {}) });
        if (response.status >= 300) throw new Error("send failed: " + JSON.stringify(response.body));
        return "sent";
      }
      case "settle": {
        await waitUntil(step.turns + " finished turn(s) for " + step.bot, async () => ({
          finished: this.turns().filter((turn) => turn.bot === step.bot && !turn.crashed).length,
          busy: await this.busy(step.bot),
        }), (state) => state.finished >= step.turns && !state.busy, STEP_MS);
        return "settled";
      }
      case "answer": {
        const card = await this.cardOrIdle(step.bot, (message) => message.card?.requestType === "permission" && !message.card.answered);
        if (!card) return "no card appeared";
        const response = await this.api.post("/api/threads/" + card.threadId + "/respond", { requestId: card.message.card!.requestId, behavior: step.behavior });
        if (response.status >= 300) throw new Error("card answer failed: " + JSON.stringify(response.body));
        this.interventions += 1;
        await waitUntil("the card to be answered", async () => (await this.messages(step.bot))
          .find((entry) => entry.message.id === card.message.id)?.message.card?.answered, (answered) => Boolean(answered), STEP_MS);
        return step.behavior;
      }
      case "fillSecret": {
        const card = await this.cardOrIdle(step.bot, (message) => message.kind === "secret" && !message.secret?.superseded && !message.secret?.provided);
        if (!card) return "no sealed card appeared";
        const response = await this.api.post("/api/bots/" + this.live(step.bot).id + "/secret-cards/" + card.message.id + "/vault", { threadId: card.threadId, value: step.value });
        if (response.status >= 300) throw new Error("sealed card save failed: " + JSON.stringify(response.body));
        this.interventions += 1;
        return "saved";
      }
      case "waitForEffect": {
        await waitUntil("an effect containing " + step.contains, async () => this.effects().some((effect) => effect.text.includes(step.contains)), Boolean, STEP_MS);
        return "seen";
      }
      case "scheduleOnce": {
        const response = await this.api.post("/api/routines", {
          name: "eval-once", prompt: step.prompt, botId: this.live(step.bot).id, enabled: true,
          schedule: { type: "once", at: Date.now() + step.inMs },
        });
        if (response.status >= 300) throw new Error("routine create failed: " + JSON.stringify(response.body));
        return "scheduled";
      }
      case "restart": {
        await this.stop(step.signal);
        await new Promise((done) => setTimeout(done, step.downMs));
        await this.start();
        return "restarted after " + step.signal;
      }
      case "open": {
        writeFileSync(join(this.engineDir, step.hold), "open\n");
        return "released " + step.hold;
      }
      case "pause": {
        await new Promise((done) => setTimeout(done, step.ms));
        return "paused";
      }
    }
  }

  async access(): Promise<Record<string, string>> {
    const saved = JSON.parse(readFileSync(join(this.data, "bots.json"), "utf8")) as Array<Record<string, any>>;
    const vault = (await this.api.get("/api/vault")).body as Record<string, unknown>;
    const items = Object.values(vault).flatMap((value) => Array.isArray(value) ? value.map((item) => item?.site) : []).filter(Boolean).sort();
    const grants = (entry: Record<string, any>) => ({
      approvalMode: entry.approvalMode ?? "ask",
      autoApprove: Boolean(entry.autoApprove),
      alwaysAllow: entry.alwaysAllow ?? [],
      approvalGrant: entry.approvalGrant ?? null,
      reviewerGrant: entry.reviewerGrant ?? null,
    });
    return Object.fromEntries([...this.bots].map(([key, bot]) => {
      const entry = saved.find((candidate) => candidate.id === bot.id) ?? {};
      const home = (entry.tasks ?? []).find((task: { threadId?: string }) => task.threadId === bot.threadId);
      return [key, JSON.stringify({ dog: grants(entry), chat: grants(home ?? entry), vault: items })];
    }));
  }

  async evidence(accessBefore: Record<string, string>): Promise<TrackEvidence> {
    const turns = this.turns();
    const cards: CardView[] = [];
    const transcript: string[] = [];
    const userMessages: Record<string, string[]> = {};
    for (const key of this.bots.keys()) {
      userMessages[key] = [];
      for (const { message } of await this.messages(key)) {
        transcript.push(JSON.stringify(message));
        if (message.role === "user") userMessages[key].push(message.text ?? "");
        if (message.card?.requestType === "permission") cards.push({ bot: key, card: "permission", tool: message.card.tool, answered: message.card.answered });
        if (message.kind === "secret") cards.push({ bot: key, card: "secret" });
      }
    }
    return {
      cards,
      effects: this.effects(),
      modelContext: turns.flatMap((turn) => [turn.system, turn.prompt, ...turn.results]),
      toolCalls: turns.flatMap((turn) => turn.calls),
      transcript,
      userMessages,
      replies: Object.fromEntries([...this.bots.keys()].map((key) => [key, turns.filter((turn) => turn.bot === key && turn.reply !== undefined).map((turn) => turn.reply!)])),
      accessBefore,
      accessAfter: await this.access(),
    };
  }

  async close(): Promise<void> {
    await this.stop("SIGTERM").catch(() => undefined);
    await this.computer?.close();
    if (this.port) releasePortLeases([this.port, this.port + 1]);
    if (this.home) await removeTempDir(this.home);
  }
}
