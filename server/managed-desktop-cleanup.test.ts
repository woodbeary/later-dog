import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { expect, it } from "vitest";
import { endsSentWork, stoppedWorkLine } from "./laterdog/long-work.ts";
import { createCardResumes } from "./laterdog/card-resumes.ts";
import type { BotRecord, Message } from "./store.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
function section(start: string, end: string) {
  const lineStart = (marker: string, from: number) => {
    if (from === 0 && source.startsWith(marker)) return 0;
    const at = source.indexOf(`\n${marker}`, from);
    return at < 0 ? -1 : at + 1;
  };
  const from = lineStart(start, 0), to = from < 0 ? -1 : lineStart(end, from + start.length);
  if (from < 0 || to <= from) throw new Error(`Cleanup test section moved: ${start}`);
  return source.slice(from, to);
}
const code = ts.transpileModule([
  section("async function interruptDirectThread(", "function noteTeammatesLeftRunning("),
  section("function releaseTurnResources(", "async function bindTurnComputer("),
  section("async function stopCompanyInstances(", "async function persistProviderInstance("),
].join("\n"), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
const reloadProvidersCode = ts.transpileModule(
  section("async function reloadProviders()", "function providerTurnsRunning(): boolean {"),
  { compilerOptions: { target: ts.ScriptTarget.ESNext } },
).outputText;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(yes => { resolve = yes; });
  return { promise, resolve };
}
type Owner = { threadId: string; generation: string };
type Bot = { id: string; busy: boolean; modelSelection: { instanceId: string } };
type Speaker = { botId: string; name: string };
function fixture(kind: "direct" | "group", threadIds = ["first"]) {
  const bots = new Map<string, Bot>(), tasks = new Map<string, { threadId: string; busy: boolean }>();
  const groups = new Map<string, { id: string; busyBotId: string | null }>();
  const owners = new Map<string, Owner>(), generations = new Map<string, string>();
  const directBots = new Map<string, Bot>(), speakers = new Map<string, Speaker>();
  const vmLeases = new Map<string, object>(), approvals = new Set<string>(), screens = new Set<string>(), watched = new Set<string>();
  const autoVmClaims = new Map<string, { owner: { threadId: string; generation: string } }>();
  const started = new Map<string, ReturnType<typeof deferred>>(), interrupted = new Map<string, ReturnType<typeof deferred>>();
  const interruptCalls: string[] = [], cancelled: string[] = [], revoked: string[] = [], messages: string[] = [], settled: string[] = [], detached: string[] = [];
  const pendingComputerResumes = new Map<string, { threadId: string }>();
  const pendingBatteryTurns = new Map<string, string>();
  const cancelledBatteryTurns: Array<{ threadId: string; reason: string }> = [];
  const resumeDrains: number[] = [];
  const microtasks: Array<() => void> = [];
  for (const threadId of threadIds) {
    const bot = { id: threadId, busy: true, modelSelection: { instanceId: "company" } };
    bots.set(threadId, bot); tasks.set(threadId, { threadId, busy: true });
    owners.set(threadId, { threadId, generation: `company-${threadId}` });
    generations.set(threadId, `company-${threadId}`);
    if (kind === "direct") directBots.set(threadId, bot);
    else { speakers.set(threadId, { botId: threadId, name: "Company turn" }); groups.set(threadId, { id: threadId, busyBotId: threadId }); }
    vmLeases.set(threadId, {}); approvals.add(threadId); screens.add(threadId); watched.add(threadId);
    autoVmClaims.set(threadId, { owner: { threadId, generation: `company-${threadId}` } });
    started.set(threadId, deferred()); interrupted.set(threadId, deferred());
  }
  const context = vm.createContext({
    providerFleetReloading: false, companyShutdown: false, providerInstancesChanging: new Set(),
    providerAuthSessions: { clearInstance() {} }, bus: { detach: (id: string) => detached.push(id) },
    store: {
      get bots() { return [...bots.values()]; },
      tasks: (botId: string) => kind === "direct" ? [tasks.get(botId)] : [],
      bot: (botId: string) => bots.get(botId), groupByThread: (threadId: string) => groups.get(threadId),
      taskByThread: (_botId: string, threadId: string) => tasks.get(threadId),
      appendMessage: (threadId: string) => messages.push(threadId),
      setTaskActivity: (_botId: string, threadId: string) => { tasks.get(threadId)!.busy = false; },
      patchGroup: (groupId: string, patch: object) => Object.assign(groups.get(groupId)!, patch),
      setActivity: (botId: string) => { bots.get(botId)!.busy = false; },
    },
    threadBusy: (_botId: string, threadId: string) => tasks.get(threadId)?.busy,
    botForThread: (botId: string, threadId: string) => directBots.get(threadId) ?? bots.get(botId),
    registry: { get: () => ({ adapter: { interruptTurn: (threadId: string) => {
      interruptCalls.push(threadId); started.get(threadId)!.resolve(); return interrupted.get(threadId)!.promise;
    } } }) },
    turnResourceOwners: owners, directTurnGenerationByThread: generations, directTurnBots: directBots, groupSpeakers: speakers,
    directRequestOwners: new Map(),
    accountBattery: { pending: (threadId: string, generation: string) => pendingBatteryTurns.get(threadId) === generation },
    endsSentWork, stoppedWorkLine,
    cancelBatteryContinuation: (threadId: string, reason: string) => {
      cancelledBatteryTurns.push({ threadId, reason });
      pendingBatteryTurns.delete(threadId);
    },
    autoVmClaims,
    turnResources: { release() {} }, settlingResourceOwners: new Map(), turnComputerResources: new Map(), teamComputerTurns: new Map(),
    roomHandoffs: { stopAwaitingDirect() {} }, noteTeammatesLeftRunning() {},
    cancelDirectTurnDispatch: (_botId: string, threadId: string) => cancelled.push(threadId),
    cancelGroupTurnOperations: (_groupId: string, threadId: string) => cancelled.push(threadId),
    revokeInternalCapabilitiesForThread: (threadId: string) => revoked.push(threadId),
    releaseLocalVmThread: (threadId: string) => vmLeases.delete(threadId),
    stopScreenPoller: (_botId: string, threadId: string) => screens.delete(threadId),
    watchdog: { settle: (threadId: string) => watched.delete(threadId) },
    closeOpenApprovals: (threadId: string) => approvals.delete(threadId),
    finalizeDelegationWatch() {}, routines: { failThread() {} },
    settleDirectFollowup: (generation: string) => settled.push(generation),
    cardResumes: {
      hasAnyComputerResumes: () => pendingComputerResumes.size > 0,
      hasComputerResume: (threadId: string) => pendingComputerResumes.has(threadId),
      deleteComputerResume: (threadId: string) => pendingComputerResumes.delete(threadId),
    },
    drainComputerResumes: () => { resumeDrains.push(pendingComputerResumes.size); },
    queueMicrotask: (run: () => void) => { microtasks.push(run); },
  });
  context.runningTurnInstance = (bot: Bot) => context.registry.get(bot.modelSelection.instanceId);
  vm.runInContext(code, context, { filename: "index.ts (Company cleanup ownership fixture)" });
  return {
    bots, tasks, groups, owners, directBots, speakers, vmLeases, approvals, screens, watched,
    autoVmClaims,
    interruptCalls, cancelled, revoked, messages, settled, detached,
    pendingComputerResumes, pendingBatteryTurns, cancelledBatteryTurns, resumeDrains, microtasks,
    flushMicrotasks: () => { for (const run of microtasks.splice(0)) run(); },
    context,
    stop: () => context.stopCompanyInstances(["company"]) as Promise<void>,
    interrupt: (threadId: string) => context.interruptDirectThread(threadId, threadId) as Promise<void>,
    started: (threadId: string) => started.get(threadId)!.promise,
    finish: (threadId: string) => interrupted.get(threadId)!.resolve(),
    replace: (threadId: string, replaceSpeaker = true) => {
      const bot = { id: threadId, busy: true, modelSelection: { instanceId: "personal" } };
      bots.set(threadId, bot); tasks.get(threadId)!.busy = true;
      owners.set(threadId, { threadId, generation: `personal-${threadId}` });
      generations.set(threadId, `personal-${threadId}`);
      if (kind === "direct") directBots.set(threadId, bot);
      else if (replaceSpeaker) speakers.set(threadId, { botId: threadId, name: "Personal turn" });
      vmLeases.set(threadId, {}); approvals.add(threadId); screens.add(threadId); watched.add(threadId);
      autoVmClaims.set(threadId, { owner: { threadId, generation: `personal-${threadId}` } });
    },
  };
}

function expectPersonalResources(f: ReturnType<typeof fixture>, threadId: string) {
  expect(f.owners.get(threadId)?.generation).toBe(`personal-${threadId}`);
  expect(f.autoVmClaims.get(threadId)?.owner?.generation).toBe(`personal-${threadId}`);
  expect(f.vmLeases.has(threadId)).toBe(true);
  expect(f.approvals.has(threadId)).toBe(true);
  expect(f.screens.has(threadId)).toBe(true);
  expect(f.watched.has(threadId)).toBe(true);
  expect(f.messages).not.toContain(threadId);
}

it("preserves a personal direct turn started while a slower Company sibling is stopping", async () => {
  const f = fixture("direct", ["first", "slow"]);
  const stopping = f.stop();
  await Promise.all([f.started("first"), f.started("slow")]);
  f.finish("first");
  for (let count = 0; count < 5; count++) await Promise.resolve();
  f.replace("first");
  f.finish("slow"); await stopping;
  expectPersonalResources(f, "first");
  expect(f.directBots.get("first")?.modelSelection.instanceId).toBe("personal");
  expect(f.tasks.get("first")?.busy).toBe(true);
  expect(f.tasks.get("slow")?.busy).toBe(false);
  expect(f.owners.has("slow")).toBe(false);
  expect(f.settled).toContain("company-first");
  expect(f.detached).toEqual(["company"]);
});

it("interruptDirectThread cannot close a replacement generation's approval after awaiting its adapter", async () => {
  const f = fixture("direct"), interrupted = f.interrupt("first");
  await f.started("first"); f.replace("first"); f.finish("first"); await interrupted;
  expectPersonalResources(f, "first");
});

it("interruptDirectThread cancels only the pending account continuation belonging to the interrupted generation", async () => {
  const f = fixture("direct");
  f.pendingBatteryTurns.set("first", "company-first");
  const interrupted = f.interrupt("first");
  await f.started("first");
  expect(f.cancelledBatteryTurns).toEqual([{ threadId: "first", reason: "You stopped this work. Automatic continuation is cancelled." }]);
  expect(f.pendingBatteryTurns.has("first")).toBe(false);
  f.replace("first");
  f.pendingBatteryTurns.set("first", "personal-first");
  f.finish("first");
  await interrupted;
  expect(f.pendingBatteryTurns.get("first")).toBe("personal-first");
  expect(f.cancelledBatteryTurns).toHaveLength(1);
  expectPersonalResources(f, "first");
});

it("preserves a group replacement's speaker, resources and busy state after the old interrupt resolves", async () => {
  const f = fixture("group"), stopping = f.stop();
  await f.started("first"); f.replace("first");
  const speaker = f.speakers.get("first");
  f.finish("first"); await stopping;
  expectPersonalResources(f, "first");
  expect(f.speakers.get("first")).toBe(speaker);
  expect(f.groups.get("first")?.busyBotId).toBe("first");
  expect(f.bots.get("first")?.busy).toBe(true);
});

it("skips a later snapshot entry replaced while an earlier group interrupt is pending", async () => {
  const f = fixture("group", ["first", "later"]), stopping = f.stop();
  await f.started("first"); f.replace("later"); f.finish("first"); await stopping;
  expectPersonalResources(f, "later");
  expect(f.interruptCalls).toEqual(["first"]);
  expect(f.cancelled).toEqual(["first"]);
  expect(f.revoked).toEqual(["first"]);
  expect(f.speakers.get("later")?.name).toBe("Personal turn");
});

it("also fences group resource-generation changes when the speaker object is unchanged", async () => {
  const f = fixture("group"), stopping = f.stop();
  await f.started("first"); f.replace("first", false); f.finish("first"); await stopping;
  expectPersonalResources(f, "first");
  expect(f.speakers.has("first")).toBe(true);
  expect(f.groups.get("first")?.busyBotId).toBe("first");
});

for (const kind of ["direct", "group"] as const) {
  it(`still releases the original ${kind} turn when no replacement has claimed it`, async () => {
    const f = fixture(kind), stopping = f.stop();
    await f.started("first"); f.finish("first"); await stopping;
    expect(f.owners.has("first")).toBe(false);
    expect(f.vmLeases.has("first")).toBe(false);
    expect(f.autoVmClaims.has("first")).toBe(false);
    expect(f.approvals.has("first")).toBe(false);
    expect(f.watched.has("first")).toBe(false);
    if (kind === "direct") {
      expect(f.directBots.has("first")).toBe(false);
      expect(f.tasks.get("first")?.busy).toBe(false);
      expect(f.messages).toEqual(["first"]);
    } else {
      expect(f.speakers.has("first")).toBe(false);
      expect(f.groups.get("first")?.busyBotId).toBe(null);
      expect(f.bots.get("first")?.busy).toBe(false);
    }
    expect(f.detached).toEqual(["company"]);
  });
}

it("queues the parked-computer resume drain only when a parked turn waits behind the release", async () => {
  const quiet = fixture("direct"), quietStop = quiet.stop();
  await quiet.started("first"); quiet.finish("first"); await quietStop;
  expect(quiet.resumeDrains).toEqual([]);
  expect(quiet.microtasks).toEqual([]);

  const f = fixture("direct"), stopping = f.stop();
  f.pendingComputerResumes.set("parked", { threadId: "parked" });
  await f.started("first"); f.finish("first"); await stopping;
  expect(f.owners.has("first")).toBe(false);
  f.flushMicrotasks();
  expect(f.resumeDrains).toEqual([1]);
});

function resumeDrainFixture() {
  const dispatched: string[] = [];
  const state = { threadExists: true, busy: false, seatFree: true, latestUser: "u1" };
  const activeInternalGenerationByThread = new Map<string, string>([["t", "g1"]]);
  const bot = { id: "b", name: "B", color: "#000" } as unknown as BotRecord;
  const resumes = createCardResumes({
    store: {
      bot: () => bot,
      bots: [bot],
      groups: [],
      tasks: () => [],
      groupByThread: () => undefined,
      messagesFor: () => [],
      activePath: () => [{ role: "user", id: state.latestUser } as Message],
      appendMessage: () => ({ id: "m" } as Message),
      patchMessage: () => null,
    },
    cfg: {},
    connectorThread: () => (state.threadExists ? { bot, group: undefined } : null),
    threadBusy: () => state.busy,
    canAdmitDirectTurn: () => !state.busy,
    runningTurnAdapter: () => undefined,
    groupQueues: new Map(),
    beginGroupTurnOperation: () => ({ cancelled: false }),
    finishGroupTurnOperation: () => {},
    groupProviderHandshakeStarted: () => {},
    groupProviderHandshakeSettled: () => {},
    runGroupMemberTurn: async () => {},
    startDirectResumeTurn: async (_botId, _prompt, opts) => {
      dispatched.push(opts.threadId);
    },
    activeInternalGeneration: (threadId) => activeInternalGenerationByThread.get(threadId),
    turnResourceFree: () => state.seatFree,
    vaultStore: { available: false, secrets: () => [], saveSecret: () => {} },
    phoneSecrets: { provide: async () => {} },
    takeoverWaits: { settle: () => [], remove: () => {}, waiting: () => [] },
    controlNotes: { drop: () => {} },
    computerControl: { leased: () => false, snapshot: () => ({ held: false, helpReason: null }), release: () => {}, dismissHelp: () => {} },
    deviceApprovals: { remove: () => {}, waitingIn: () => [] },
    announceHelpersChanged: () => {},
    notifyTakeover: () => {},
  });
  return {
    dispatched,
    activeInternalGenerationByThread,
    state,
    register: (overrides: Partial<{ generation: string; afterMessageId: string }> = {}) =>
      resumes.registerComputerResume({ botId: "b", threadId: "t", resource: "computer:host", generation: "g1", afterMessageId: "u1", ...overrides }),
    drain: () => resumes.drainComputerResumes(),
  };
}

it("dispatches a parked resume immediately when the seat is already free at registration", async () => {
  const f = resumeDrainFixture();
  f.register();
  await Promise.resolve();
  expect(f.dispatched).toEqual(["t"]);
});

it("keeps a parked resume through its own busy settle window and dispatches on the next drain", async () => {
  const f = resumeDrainFixture();
  f.state.busy = true;
  f.register();
  await Promise.resolve();
  f.drain();
  expect(f.dispatched).toEqual([]);
  f.state.busy = false;
  f.drain();
  expect(f.dispatched).toEqual(["t"]);
});

it("keeps a parked resume while another turn still holds the seat, then dispatches when it frees", () => {
  const f = resumeDrainFixture();
  f.state.seatFree = false;
  f.register();
  f.drain();
  expect(f.dispatched).toEqual([]);
  f.state.seatFree = true;
  f.drain();
  expect(f.dispatched).toEqual(["t"]);
});

it("drops a superseded parked resume when a newer user message arrived", () => {
  const f = resumeDrainFixture();
  f.state.latestUser = "u2";
  f.register();
  f.drain();
  expect(f.dispatched).toEqual([]);
  f.state.latestUser = "u1";
  f.drain();
  expect(f.dispatched).toEqual([]);
});

it("drops a parked resume when a newer generation owns the thread", () => {
  const f = resumeDrainFixture();
  f.activeInternalGenerationByThread.set("t", "g2");
  f.register();
  f.drain();
  expect(f.dispatched).toEqual([]);
  f.activeInternalGenerationByThread.set("t", "g1");
  f.drain();
  expect(f.dispatched).toEqual([]);
});

it("drops a parked resume whose thread no longer exists", () => {
  const f = resumeDrainFixture();
  f.state.threadExists = false;
  f.register();
  f.drain();
  expect(f.dispatched).toEqual([]);
  f.state.threadExists = true;
  f.drain();
  expect(f.dispatched).toEqual([]);
});

it("quitting disposes Company instances without interrupting turns or writing connection-changed cards", async () => {
  const f = fixture("direct");
  f.context.companyShutdown = true;
  await f.stop();
  expect(f.interruptCalls).toEqual([]);
  expect(f.messages).toEqual([]);
  expect(f.detached).toEqual(["company"]);
  expect(f.tasks.get("first")?.busy).toBe(true);
});

it("reattaches rebuilt personal providers before a Company restore failure", async () => {
  const order: string[] = [];
  const personal = { instanceId: "personal" };
  const context = vm.createContext({
    providerFleetReloading: false,
    providerAuthSessions: { clear: () => order.push("clear-auth") },
    revokeAllInternalCapabilities: () => order.push("revoke-capabilities"),
    store: { bots: [] },
    groupSpeakers: new Map(),
    inflightTurns: { running: () => [] },
    bus: {
      detachAll: () => order.push("detach"),
      attach: (instances: Array<{ instanceId: string }>) => order.push(`attach:${instances.map(instance => instance.instanceId).join(",")}`),
    },
    registry: {
      disposeAll: async () => { order.push("dispose"); },
      load: async () => { order.push("load-personal"); },
      instances: () => [personal],
    },
    providerConfigs: () => ({ personal: { driver: "fake" } }), decorateHostedProvider: undefined,
    managedDesktop: { restore: async () => { order.push("restore-company"); throw new Error("Fixture Company restore failure"); } },
  });
  vm.runInContext(reloadProvidersCode, context, { filename: "index.ts (provider reload fixture)" });

  await expect(context.reloadProviders()).rejects.toThrow("Fixture Company restore failure");
  expect(order).toEqual([
    "clear-auth", "revoke-capabilities", "detach", "dispose", "load-personal", "attach:personal", "restore-company",
  ]);
  expect(context.providerFleetReloading).toBe(false);
});
