import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlLaterDog, verificationServerEnvironment } from "../../scripts/control-laterdog.ts";
import { waitForExit } from "../testing/cleanup.ts";
import { readJsonLines } from "../testing/json-lines.ts";
import { pickingUpNotice } from "./restart-pickup.ts";
import { CUT_ROUTINE_ENDINGS } from "./cut-routine.ts";
import { CARRIED_NOTE } from "./late-approval.ts";
import { RESTART_UNANSWERED_NOTE } from "./stale-approvals.ts";

const ROUTINE_RESUMED = "later.dog restarted while this routine run was working";

async function restartable(before: Record<string, string>, scripted = false) {
  const fixture = await launchVerificationServer({ ...process.env, ...before }, undefined, undefined, undefined, undefined, scripted ? { scripted } : undefined);
  const { url, dataDir, logPath } = fixture.info;
  let server: ChildProcess | undefined;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000),
    });
    const result = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result;
  };
  const messages = async (thread: string): Promise<any[]> => (await api("GET", `/api/threads/${thread}/messages?limit=100`)).messages;
  const running = (): Array<{ threadId: string }> => {
    const file = join(dataDir, "turns-running.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  };
  const restart = async (after: Record<string, string>, signal: "SIGTERM" | "SIGKILL" = "SIGTERM") => {
    await waitForExit(server ?? fixture.child, { signal });
    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      env: verificationServerEnvironment(after, dataDir, Number(new URL(url).port)),
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 30_000 }).toBe(true);
  };
  const close = async () => {
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
    console.info(JSON.stringify({ logPath }));
  };
  return { url, api, messages, running, restart, close, dataDir };
}

const lines = (path: string): string[] => {
  try { return readJsonLines(path).map((line) => JSON.stringify(line)); }
  catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
};

it.skipIf(process.platform === "win32")("does not run an answered job again when a restart cuts the summary of its chat", async () => {
  const idle = { FAKE_CLAUDE_VERSION: "2.1.316", FAKE_CLAUDE_TURN_CONTEXT_TOKENS: "247839", FAKE_CLAUDE_IDLE_COMPACT_MS: "120000",
    LATERDOG_IDLE_COMPACT_AFTER_MS: "1000", LATERDOG_IDLE_COMPACT_TICK_MS: "1000" };
  const seen = join(process.env.TMPDIR ?? "/tmp", `cut-summary-${process.pid}-${Date.now()}.log`);
  const fixture = await restartable({ ...idle, FAKE_CLAUDE_IDLE_COMPACT_SEEN: seen });
  try {
    const prompts = join(fixture.dataDir, "prompts");
    const dog = (await fixture.api("POST", "/api/bots", { name: "Scout" })).bot;
    await fixture.api("PATCH", `/api/bots/${dog.id}/tasks/${dog.threadId}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-4-6" } });
    await fixture.api("POST", `/api/bots/${dog.id}/messages`, { threadId: dog.threadId, text: "Read the build log." });
    await expect.poll(() => existsSync(seen) && readFileSync(seen, "utf8").includes("compact "), { timeout: 40_000, interval: 250 }).toBe(true);
    expect(fixture.running().map((turn) => turn.threadId)).not.toContain(dog.threadId);

    await fixture.restart({ LATERDOG_IDLE_COMPACTION: "off", FAKE_CLAUDE_PROMPTS: prompts });
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(lines(prompts)).toEqual([]);
    const rows = await fixture.messages(dog.threadId);
    expect(rows.filter((row) => row.tool?.pickup === "restart")).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 150_000);

const asked = (prompt: string) => prompt.slice(prompt.lastIndexOf("Reply to the conversation above as "));

it.skipIf(process.platform === "win32")("answers a channel message a restart cut, for the dog replying, the dog next in line and a dog still busy elsewhere, after that dog's own job has started", async () => {
  const fixture = await restartable({});
  try {
    const home = fixture.dataDir;
    const prompts = join(home, "all.prompts");
    const wrapper = join(home, "held-claude.mjs");
    writeFileSync(wrapper, [
      "#!/usr/bin/env node",
      'import { existsSync } from "node:fs";',
      `const home = ${JSON.stringify(home)};`,
      'process.env.FAKE_CLAUDE_MODE = "slow";',
      `process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = existsSync(${JSON.stringify(join(home, "restarted"))}) ? ${JSON.stringify(join(home, "after.gate"))} : ${JSON.stringify(join(home, "never.gate"))};`,
      `process.env.FAKE_CLAUDE_PROMPTS = ${JSON.stringify(prompts)};`,
      'process.stdin.on("end", () => process.exit(0));',
      `await import(${JSON.stringify(pathToFileURL(fileURLToPath(new URL("../testing/fake-claude-cli.ts", import.meta.url))).href)});`,
    ].join("\n"), { mode: 0o700 });
    await fixture.api("PATCH", "/api/instances/claude", { cli: wrapper });
    const scout = (await fixture.api("POST", "/api/bots", { name: "Scout" })).bot;
    const rex = (await fixture.api("POST", "/api/bots", { name: "Rex" })).bot;
    const pip = (await fixture.api("POST", "/api/bots", { name: "Pip" })).bot;
    const standup = (await fixture.api("POST", "/api/groups", { name: "Standup", memberIds: [scout.id, rex.id] })).group;
    const review = (await fixture.api("POST", "/api/groups", { name: "Review", memberIds: [pip.id, rex.id] })).group;

    await fixture.api("POST", `/api/bots/${pip.id}/messages`, { threadId: pip.threadId, text: "Count the boxes." });
    await expect.poll(() => lines(prompts).length, { timeout: 30_000 }).toBe(1);
    await fixture.api("POST", `/api/groups/${standup.id}/messages`, { text: "@Scout @Rex Draft the plan." });
    await expect.poll(() => lines(prompts).length, { timeout: 30_000 }).toBe(2);
    await fixture.api("POST", `/api/groups/${review.id}/messages`, { text: "@Pip Check the numbers." });
    await expect.poll(async () => (await fixture.messages(review.threadId)).some((row) => row.tool?.name?.startsWith("Pip is finishing another conversation")), { timeout: 20_000 }).toBe(true);
    const retro = (await fixture.api("POST", "/api/groups", { name: "Retro", memberIds: [scout.id] })).group;
    await fixture.api("POST", `/api/groups/${retro.id}/messages`, { text: "@Scout Summarize the week." });
    await expect.poll(async () => (await fixture.messages(retro.threadId)).some((row) => row.tool?.name?.startsWith("Scout is finishing another conversation")), { timeout: 20_000 }).toBe(true);

    writeFileSync(join(home, "restarted"), "hold every turn from here on behind the second gate");
    await fixture.restart({ LATERDOG_GROUP_WAIT_MAX_MS: "1000" });
    await expect.poll(() => lines(prompts).slice(2).some((prompt) => prompt.includes("so your turn stopped partway") && prompt.includes("Count the boxes")), { timeout: 20_000 }).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    writeFileSync(join(home, "after.gate"), "finish");

    const speakers = async (thread: string) => (await fixture.messages(thread)).filter((row) => row.kind === "text" && row.role === "bot" && row.turnTerminal).map((row) => row.from?.name);
    await expect.poll(() => speakers(standup.threadId), { timeout: 60_000, interval: 500 }).toEqual(["Scout", "Rex"]);
    await expect.poll(() => speakers(review.threadId), { timeout: 60_000, interval: 500 }).toEqual(["Pip"]);
    await expect.poll(() => speakers(retro.threadId), { timeout: 60_000, interval: 500 }).toEqual(["Scout"]);
    expect((await fixture.messages(pip.threadId)).filter((row) => row.kind === "text" && row.role === "bot" && row.turnTerminal)).toHaveLength(1);
    const after = lines(prompts).slice(2);
    expect(after.filter((prompt) => asked(prompt).startsWith("Reply to the conversation above as Scout") && asked(prompt).includes("so your turn stopped partway") && asked(prompt).includes("Draft the plan"))).toHaveLength(1);
    expect(after.filter((prompt) => asked(prompt).startsWith("Reply to the conversation above as Rex") && !asked(prompt).includes("so your turn stopped partway"))).toHaveLength(1);
    const standupRows = await fixture.messages(standup.threadId);
    expect(standupRows.filter((row) => row.tool?.pickup === "restart").map((row) => row.tool.name)).toEqual([`recovery: ${pickingUpNotice("Scout")}`]);
    expect(standupRows.filter((row) => row.role === "user")).toHaveLength(1);
    for (const row of [...standupRows, ...await fixture.messages(review.threadId), ...await fixture.messages(retro.threadId)]) expect(row.tool?.name ?? "").not.toMatch(/Send (it|your message) again|skipped this round/);
    expect(existsSync(join(home, "channel-rounds.json")) ? JSON.parse(readFileSync(join(home, "channel-rounds.json"), "utf8")) : []).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 180_000);

const stops = [
  ["SIGTERM", "finishes a teammate's request a release cut, and the dog that asked hears back"],
  ["SIGKILL", "does not ask the person to send again a teammate's request that a crash ended"],
] as const;

for (const [signal, title] of stops) it.skipIf(process.platform === "win32")(title, async () => {
  const fixture = await restartable({}, true);
  try {
    const cli = (...args: string[]) => runControlLaterDog(args, { env: { LATERDOG_URL: fixture.url } }) as Promise<any>;
    const director = (await cli("new-bot", "--name", "Director", "--section", "A")).bot;
    const engineer = (await cli("new-bot", "--name", "Engineer", "--section", "A")).bot;
    const planning = (await fixture.api("POST", "/api/groups", { name: "Planning", memberIds: [director.id] })).group;
    const engineering = (await fixture.api("POST", "/api/groups", { name: "Engineering", memberIds: [engineer.id] })).group;
    const gateFile = join(fixture.dataDir, "engineer.gate");
    writeFileSync(join(fixture.dataDir, "room-plan.json"), JSON.stringify({
      [director.id]: { steps: [{ arguments: { group_id: engineering.id, bot_ids: [engineer.id], message: "Please build CSV" } }], reply: "Assigned", resumeReply: "Reviewed downstream outcome" },
      [engineer.id]: { reply: "Built CSV", gateFile },
    }));
    const nodes = (): any[] => {
      const file = join(fixture.dataDir, "room-handoffs.json");
      return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    };
    await fixture.api("POST", `/api/groups/${planning.id}/messages`, { text: "@Director Start the assignment" });
    await expect.poll(() => [nodes().find((node) => !node.parentId)?.status, nodes().find((node) => node.parentId)?.status], { timeout: 30_000 }).toEqual(["waiting", "running"]);

    await fixture.restart({}, signal);
    writeFileSync(gateFile, "release");

    const ended = signal === "SIGTERM" ? "completed" : "failed";
    await expect.poll(() => nodes().map((node) => node.status), { timeout: 60_000, interval: 500 }).toEqual([ended, ended]);
    if (signal === "SIGTERM") {
      await expect.poll(async () => (await fixture.messages(planning.threadId)).some((row) => row.text === "Reviewed downstream outcome"), { timeout: 30_000 }).toBe(true);
      expect((await fixture.messages(engineering.threadId)).some((row) => row.text === "Built CSV")).toBe(true);
    }
    expect((await fixture.messages(engineering.threadId)).filter((row) => /Send (it|your message) again/.test(row.tool?.name ?? ""))).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 180_000);

it.skipIf(process.platform === "win32")("does not ask a dog again that had replied before the restart when another dog names it afterwards", async () => {
  const fixture = await restartable({});
  try {
    const home = fixture.dataDir;
    const prompts = join(home, "all.prompts");
    const wrapper = join(home, "second-turn-held-claude.mjs");
    writeFileSync(wrapper, [
      "#!/usr/bin/env node",
      'import { existsSync, writeFileSync } from "node:fs";',
      `const first = ${JSON.stringify(join(home, "first.turn"))};`,
      `if (existsSync(${JSON.stringify(join(home, "restarted"))})) Object.assign(process.env, { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_REPLIES: JSON.stringify(["@Scout your numbers are in."]) });`,
      'else if (process.argv.includes("--input-format")) {',
      `  if (existsSync(first)) Object.assign(process.env, { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: ${JSON.stringify(join(home, "never.gate"))} });`,
      '  else writeFileSync(first, "");',
      "}",
      `process.env.FAKE_CLAUDE_PROMPTS = ${JSON.stringify(prompts)};`,
      'process.stdin.on("end", () => process.exit(0));',
      `await import(${JSON.stringify(pathToFileURL(fileURLToPath(new URL("../testing/fake-claude-cli.ts", import.meta.url))).href)});`,
    ].join("\n"), { mode: 0o700 });
    await fixture.api("PATCH", "/api/instances/claude", { cli: wrapper });
    const scout = (await fixture.api("POST", "/api/bots", { name: "Scout" })).bot;
    const rex = (await fixture.api("POST", "/api/bots", { name: "Rex" })).bot;
    const standup = (await fixture.api("POST", "/api/groups", { name: "Standup", memberIds: [scout.id, rex.id] })).group;

    await fixture.api("POST", `/api/groups/${standup.id}/messages`, { text: "@Scout @Rex Post the weekly numbers." });
    await expect.poll(() => lines(prompts).length, { timeout: 30_000 }).toBe(2);
    writeFileSync(join(home, "restarted"), "finish every turn from here on");
    await fixture.restart({});

    await expect.poll(async () => (await fixture.messages(standup.threadId)).some((row) => row.turnTerminal && row.from?.name === "Rex"), { timeout: 60_000, interval: 500 }).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    expect(lines(prompts).filter((prompt) => asked(prompt).startsWith("Reply to the conversation above as Scout"))).toHaveLength(1);
  } finally {
    await fixture.close();
  }
}, 150_000);

it.skipIf(process.platform === "win32")("starts a dog's own cut job before a teammate request waiting on the same chat", async () => {
  const fixture = await restartable({}, true);
  try {
    const home = fixture.dataDir;
    const cli = (...args: string[]) => runControlLaterDog(args, { env: { LATERDOG_URL: fixture.url } }) as Promise<any>;
    const chiefId = (await cli("new-bot", "--name", "Clive", "--section", "Leadership")).bot.id;
    const leadId = (await cli("new-bot", "--name", "Lead", "--section", "Engineering")).bot.id;
    await fixture.api("PATCH", `/api/bots/${chiefId}`, { chiefOfStaff: true, managedSections: ["Engineering"], acknowledgePeerScope: true });
    const dog = async (id: string) => (await fixture.api("GET", "/api/bots")).bots.find((bot: any) => bot.id === id);
    const chief = await dog(chiefId);
    const first = (await dog(leadId)).threadId;
    const created = (await fixture.api("POST", `/api/bots/${leadId}/tasks`, { title: "Mail" })).task.threadId;
    const lead = await dog(leadId);
    const main = lead.threadId;
    const side = main === created ? first : created;
    const planFile = join(home, "room-plan.json");
    const plan = (rules: unknown[]) => writeFileSync(planFile, JSON.stringify({
      [chief.id]: { steps: [{ arguments: { bot_ids: [lead.id], message: "Check the CSV export" } }], reply: "Assigned", resumeReply: "Reviewed" },
      [lead.id]: { when: rules },
    }));
    const never = join(home, "never.gate");
    plan([{ includes: "Sort the mail", reply: "unused", gateFile: never }, { includes: "Count the boxes", reply: "unused", gateFile: never }]);
    const nodes = (): any[] => {
      const file = join(home, "room-handoffs.json");
      return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    };

    await fixture.api("POST", `/api/bots/${lead.id}/messages`, { threadId: side, text: "Sort the mail." });
    await expect.poll(() => fixture.running().map((turn) => turn.threadId), { timeout: 20_000 }).toContain(side);
    await fixture.api("POST", `/api/bots/${lead.id}/messages`, { threadId: main, text: "Count the boxes." });
    await expect.poll(() => fixture.running().map((turn) => turn.threadId), { timeout: 20_000 }).toContain(main);
    await fixture.api("POST", `/api/bots/${chief.id}/messages`, { threadId: chief.threadId, text: "Have Lead check the CSV export." });
    await expect.poll(() => nodes().some((node) => node.botId === lead.id), { timeout: 30_000 }).toBe(true);
    await expect.poll(async () => (await fixture.messages(chief.threadId)).some((row) => row.text === "Assigned"), { timeout: 30_000 }).toBe(true);
    await fixture.api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 1 } });
    plan([{ includes: "Sort the mail", reply: "Mail sorted", delayMs: 2_000 }, { includes: "Count the boxes", reply: "Boxes counted" }, { includes: "Check the CSV export", reply: "CSV checked" }]);
    await fixture.restart({});

    const onMain = () => lines(`${planFile}.evidence.jsonl`).map((line) => JSON.parse(line))
      .filter((turn: any) => turn.botId === lead.id && turn.threadId === main).map((turn: any) => JSON.stringify(turn.prompt));
    await expect.poll(() => {
      const turns = onMain();
      const job = turns.findIndex((prompt) => prompt.includes("so your turn stopped partway") && prompt.includes("Count the boxes"));
      const request = turns.findIndex((prompt) => prompt.includes("Check the CSV export") && !prompt.includes("so your turn stopped partway"));
      return job >= 0 && request > job;
    }, { timeout: 90_000, interval: 1_000 }).toBe(true);
  } finally {
    await fixture.close();
  }
}, 180_000);

it.skipIf(process.platform === "win32")("does not bring back a channel message the person stopped just before a release", async () => {
  const fixture = await restartable({});
  try {
    const home = fixture.dataDir;
    const prompts = join(home, "all.prompts");
    const wrapper = join(home, "slow-to-stop-claude.mjs");
    writeFileSync(wrapper, [
      "#!/usr/bin/env node",
      'import { existsSync } from "node:fs";',
      `if (!existsSync(${JSON.stringify(join(home, "restarted"))})) Object.assign(process.env, { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_EXIT_DELAY_MS: "4000", FAKE_CLAUDE_STAYS_AFTER_INPUT: "1" });`,
      `process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = ${JSON.stringify(join(home, "never.gate"))};`,
      `process.env.FAKE_CLAUDE_PROMPTS = ${JSON.stringify(prompts)};`,
      'process.stdin.on("end", () => { if (process.env.FAKE_CLAUDE_STAYS_AFTER_INPUT !== "1") process.exit(0); });',
      `await import(${JSON.stringify(pathToFileURL(fileURLToPath(new URL("../testing/fake-claude-cli.ts", import.meta.url))).href)});`,
    ].join("\n"), { mode: 0o700 });
    await fixture.api("PATCH", "/api/instances/claude", { cli: wrapper });
    const scout = (await fixture.api("POST", "/api/bots", { name: "Scout" })).bot;
    const rex = (await fixture.api("POST", "/api/bots", { name: "Rex" })).bot;
    const standup = (await fixture.api("POST", "/api/groups", { name: "Standup", memberIds: [scout.id, rex.id] })).group;

    await fixture.api("POST", `/api/groups/${standup.id}/messages`, { text: "@Scout @Rex Draft the plan." });
    await expect.poll(() => lines(prompts).length, { timeout: 30_000 }).toBe(1);
    await fixture.api("POST", `/api/groups/${standup.id}/interrupt`, { threadId: standup.threadId });

    writeFileSync(join(home, "restarted"), "finish every turn from here on");
    await fixture.restart({});
    await new Promise((resolve) => setTimeout(resolve, 5_000));

    expect(lines(prompts)).toHaveLength(1);
    expect((await fixture.messages(standup.threadId)).filter((row) => row.tool?.pickup === "restart")).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 120_000);

it.skipIf(process.platform === "win32")("passes a task's result on once after a release cuts that turn, without running the person's answered request again", async () => {
  const prompts = join(process.env.TMPDIR ?? "/tmp", `cut-report-${process.pid}-${Date.now()}.log`);
  const fixture = await restartable({ FAKE_CLAUDE_PROMPTS: prompts }, true);
  try {
    const cli = (...args: string[]) => runControlLaterDog(args, { env: { LATERDOG_URL: fixture.url } }) as Promise<any>;
    const olive = (await cli("new-bot", "--name", "Olive")).bot;
    const gateFile = join(fixture.dataDir, "pass-on.gate");
    writeFileSync(join(fixture.dataDir, "room-plan.json"), JSON.stringify({
      [olive.id]: {
        when: [
          { includes: "Pass the result on to the person", gateFile, reply: "PASSED-ON Three flights." },
          { includes: "TASK-FLIGHTS", reply: "Three flights found." },
          { includes: "Find me flights", steps: [{ tool: "start_tasks", arguments: { tasks: [{ title: "Flights", instruction: "TASK-FLIGHTS Search for Tokyo." }] } }], reply: "I started a task for the flights." },
        ],
      },
    }));
    await cli("send", "--bot", olive.id, "--task", olive.activeTaskId, "--text", "Find me flights to Tokyo.");
    await expect.poll(() => lines(prompts).some((prompt) => prompt.includes("Pass the result on to the person")), { timeout: 60_000, interval: 250 }).toBe(true);
    const before = lines(prompts).length;

    await fixture.restart({ FAKE_CLAUDE_PROMPTS: prompts });
    writeFileSync(gateFile, "release");

    const said = async () => (await fixture.messages(olive.activeTaskId)).findLast((row) => row.role === "bot" && row.kind === "text")?.text;
    await expect.poll(said, { timeout: 90_000, interval: 1_000 }).toBe("PASSED-ON Three flights.");
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const after = lines(prompts).slice(before);
    expect(after.filter((prompt) => prompt.includes("so your turn stopped partway"))).toEqual([]);
    expect(after.filter((prompt) => prompt.includes("Pass the result on to the person"))).toHaveLength(1);
    expect(after.filter((prompt) => prompt.includes("when that turn was cut off"))).toHaveLength(1);
    expect((JSON.parse(readFileSync(join(fixture.dataDir, "task-returns.json"), "utf8")) as Array<{ title: string }>).map((record) => record.title)).toEqual(["Flights"]);
  } finally {
    await fixture.close();
  }
}, 240_000);

it.skipIf(process.platform === "win32")("runs a routine a release cut once more, and ends it in its channel with a plain line when another release cuts it", async () => {
  const prompts = join(process.env.TMPDIR ?? "/tmp", `cut-routine-${process.pid}-${Date.now()}.log`);
  const fixture = await restartable({ FAKE_CLAUDE_PROMPTS: prompts }, true);
  try {
    const cli = (...args: string[]) => runControlLaterDog(args, { env: { LATERDOG_URL: fixture.url } }) as Promise<any>;
    const olive = (await cli("new-bot", "--name", "Olive")).bot;
    const rex = (await cli("new-bot", "--name", "Rex")).bot;
    const channel = (await fixture.api("POST", "/api/groups", { name: "Planning", memberIds: [rex.id] })).group;
    const digestGate = join(fixture.dataDir, "digest.gate");
    writeFileSync(join(fixture.dataDir, "room-plan.json"), JSON.stringify({
      [olive.id]: { when: [{ includes: "TIDY-DIGEST", gateFile: digestGate, reply: "DIGEST-POSTED" }] },
      [rex.id]: { when: [{ includes: "WEEKLY-PLAN", gateFile: join(fixture.dataDir, "never.gate"), reply: "PLAN-WRITTEN" }] },
    }));
    const schedule = { type: "daily", time: "09:00" };
    const press = async (input: Record<string, unknown>) => {
      const { routine } = await fixture.api("POST", "/api/routines", { ...input, enabled: false, schedule });
      return (await fixture.api("POST", `/api/routines/${routine.id}/run`, {})).run.id as string;
    };
    const digest = await press({ name: "Digest", prompt: "TIDY-DIGEST Post the digest.", botId: olive.id });
    const plan = await press({ name: "Weekly plan", prompt: "WEEKLY-PLAN Write the plan.", target: "room-goal", groupId: channel.id, botId: rex.id });
    const asked = (name: string) => lines(prompts).filter((prompt) => prompt.includes(name));
    const run = async (id: string) => (await fixture.api("GET", "/api/routines")).runs.find((candidate: any) => candidate.id === id);
    await expect.poll(() => [asked("TIDY-DIGEST").length, asked("WEEKLY-PLAN").length], { timeout: 60_000, interval: 250 }).toEqual([1, 1]);

    await fixture.restart({ FAKE_CLAUDE_PROMPTS: prompts });
    await expect.poll(() => [asked("TIDY-DIGEST").length, asked("WEEKLY-PLAN").length], { timeout: 60_000, interval: 250 }).toEqual([2, 2]);
    expect(asked("TIDY-DIGEST")[1]).toContain(ROUTINE_RESUMED);
    expect(asked("WEEKLY-PLAN")[1]).toContain(ROUTINE_RESUMED);
    writeFileSync(digestGate, "release");
    await expect.poll(async () => (await run(digest)).status, { timeout: 60_000, interval: 500 }).toBe("completed");
    expect((await run(plan)).status).toBe("running");

    await fixture.restart({ FAKE_CLAUDE_PROMPTS: prompts });
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(await run(plan)).toMatchObject({ status: "failed", error: CUT_ROUTINE_ENDINGS.twice });
    expect([asked("TIDY-DIGEST").length, asked("WEEKLY-PLAN").length]).toEqual([2, 2]);
    expect(lines(prompts).filter((prompt) => prompt.includes("so your turn stopped partway"))).toEqual([]);
    const rows = await fixture.messages(channel.threadId);
    expect(rows.filter((row) => row.tool?.name?.startsWith("notice: Routine")).map((row) => row.tool.name))
      .toEqual([`notice: Routine “Weekly plan”: ${CUT_ROUTINE_ENDINGS.twice}`]);
  } finally {
    await fixture.close();
  }
}, 240_000);

it.skipIf(process.platform === "win32")("picks up what the person asked while a dog's routine waited on a teammate, then runs the routine again", async () => {
  const prompts = join(process.env.TMPDIR ?? "/tmp", `cut-waiting-routine-${process.pid}-${Date.now()}.log`);
  const fixture = await restartable({ FAKE_CLAUDE_PROMPTS: prompts }, true);
  try {
    const olive = (await fixture.api("POST", "/api/bots", { name: "Olive" })).bot;
    const rex = (await fixture.api("POST", "/api/bots", { name: "Rex" })).bot;
    const personGate = join(fixture.dataDir, "person.gate");
    writeFileSync(join(fixture.dataDir, "room-plan.json"), JSON.stringify({
      [olive.id]: {
        when: [
          { includes: ROUTINE_RESUMED, reply: "ROUTINE-AGAIN" },
          { includes: "PERSON-QUESTION", gateFile: personGate, reply: "PERSON-ANSWER" },
          { includes: "ROUTINE-ASK", steps: [{ tool: "coordinate_bots", arguments: { botIds: [rex.id], message: "REX-REPORT-PLEASE" } }], reply: "ASKED-REX" },
        ],
      },
      [rex.id]: { reply: "REX-REPORT", gateFile: join(fixture.dataDir, "never.gate") },
    }));
    const { routine } = await fixture.api("POST", "/api/routines", { name: "Report", prompt: "ROUTINE-ASK Ask Rex, then report.", botId: olive.id, enabled: false, schedule: { type: "daily", time: "09:00" } });
    const id = (await fixture.api("POST", `/api/routines/${routine.id}/run`, {})).run.id as string;
    const run = async () => (await fixture.api("GET", "/api/routines")).runs.find((candidate: any) => candidate.id === id);
    await expect.poll(async () => (await run()).attention, { timeout: 60_000, interval: 250 }).toBe("Waiting on another dog");
    const thread = (await run()).threadId as string;
    const asked = (...parts: string[]) => lines(prompts).filter((prompt) => parts.every((part) => prompt.includes(part)));
    await fixture.api("POST", `/api/bots/${olive.id}/messages`, { threadId: thread, text: "PERSON-QUESTION What is left?" });
    await expect.poll(() => asked("PERSON-QUESTION").length, { timeout: 60_000, interval: 250 }).toBe(1);

    await fixture.restart({ FAKE_CLAUDE_PROMPTS: prompts });
    await expect.poll(() => asked("so your turn stopped partway", "PERSON-QUESTION").length, { timeout: 60_000, interval: 250 }).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(asked(ROUTINE_RESUMED)).toEqual([]);
    expect((await run()).status).toBe("queued");

    writeFileSync(personGate, "release");
    await expect.poll(async () => (await run()).status, { timeout: 90_000, interval: 1_000 }).toBe("completed");
    expect(asked(ROUTINE_RESUMED)).toHaveLength(1);
    expect(asked("so your turn stopped partway")).toHaveLength(1);
    const said = (await fixture.messages(thread)).filter((row) => row.role === "bot" && row.kind === "text").map((row) => row.text);
    expect(said.filter((text) => text === "PERSON-ANSWER")).toHaveLength(1);
    expect(said.filter((text) => text === "ROUTINE-AGAIN")).toHaveLength(1);
  } finally {
    await fixture.close();
  }
}, 240_000);

it.skipIf(process.platform === "win32")("counts each channel dog's cuts on its own, and asks the dog behind one it gives up on", async () => {
  const prompts = join(process.env.TMPDIR ?? "/tmp", `cut-channel-tries-${process.pid}-${Date.now()}.log`);
  const fixture = await restartable({ FAKE_CLAUDE_PROMPTS: prompts }, true);
  try {
    const scout = (await fixture.api("POST", "/api/bots", { name: "Scout" })).bot;
    const rex = (await fixture.api("POST", "/api/bots", { name: "Rex" })).bot;
    const pip = (await fixture.api("POST", "/api/bots", { name: "Pip" })).bot;
    const scoutGate = join(fixture.dataDir, "scout.gate");
    writeFileSync(join(fixture.dataDir, "room-plan.json"), JSON.stringify({
      [scout.id]: { reply: "SCOUT-DONE", gateFile: scoutGate },
      [rex.id]: { reply: "REX-DONE", gateFile: join(fixture.dataDir, "never.gate") },
      [pip.id]: { reply: "PIP-DONE" },
    }));
    const channel = (await fixture.api("POST", "/api/groups", { name: "Planning", memberIds: [scout.id, rex.id, pip.id] })).group;
    const turns = (name: string) => lines(prompts).filter((prompt) => asked(prompt).startsWith(`Reply to the conversation above as ${name}`)).length;
    const startsTurn = (name: string, count: number) => expect.poll(() => turns(name), { timeout: 60_000, interval: 250 }).toBe(count);
    const release = () => fixture.restart({ FAKE_CLAUDE_PROMPTS: prompts });

    await fixture.api("POST", `/api/groups/${channel.id}/messages`, { text: "@Scout @Rex @Pip Draft the plan." });
    await startsTurn("Scout", 1);
    await release();
    await startsTurn("Scout", 2);
    await release();
    await startsTurn("Scout", 3);
    writeFileSync(scoutGate, "release");
    await release();
    await startsTurn("Rex", 1);
    for (const count of [2, 3, 4]) {
      await release();
      await startsTurn("Rex", count);
    }
    await release();

    const replies = async () => (await fixture.messages(channel.threadId)).filter((row) => row.kind === "text" && row.role === "bot" && row.turnTerminal).map((row) => row.text);
    await expect.poll(replies, { timeout: 60_000, interval: 500 }).toEqual(["SCOUT-DONE", "PIP-DONE"]);
    expect([turns("Rex"), turns("Pip")]).toEqual([4, 1]);
    const rows = await fixture.messages(channel.threadId);
    expect(rows.filter((row) => JSON.stringify(row).includes("restarted again before")).map((row) => JSON.stringify(row).match(/before (\w+) finished/)?.[1])).toEqual(["Rex"]);
  } finally {
    await fixture.close();
  }
}, 240_000);

it.skipIf(process.platform === "win32")("does not record an approval nobody answered as refused when a release cuts the wait", async () => {
  const fixture = await restartable({ FAKE_CLAUDE_MODE: "asks" });
  try {
    const scout = (await fixture.api("POST", "/api/bots", { name: "Scout" })).bot;
    const rex = (await fixture.api("POST", "/api/bots", { name: "Rex" })).bot;
    for (const dog of [scout, rex]) await fixture.api("PATCH", `/api/bots/${dog.id}/tasks/${dog.threadId}`, { approvalMode: "ask" });
    const channel = (await fixture.api("POST", "/api/groups", { name: "Builds", memberIds: [rex.id] })).group;
    await fixture.api("POST", `/api/bots/${scout.id}/messages`, { threadId: scout.threadId, text: "Run the checks." });
    await fixture.api("POST", `/api/groups/${channel.id}/messages`, { text: "@Rex Run the checks." });
    const card = async (thread: string) => (await fixture.messages(thread)).find((row) => row.card?.requestType === "permission")?.card;
    const waiting = async () => [Boolean(await card(scout.threadId)), Boolean(await card(channel.threadId))];
    await expect.poll(waiting, { timeout: 60_000, interval: 500 }).toEqual([true, true]);

    await fixture.restart({ FAKE_CLAUDE_MODE: "happy" });
    const chat = await card(scout.threadId);
    expect(chat.answered).toBeUndefined();
    expect(chat.held).toBe(CARRIED_NOTE);
    const room = await card(channel.threadId);
    expect(room.answered).toBeUndefined();
    expect(room).toMatchObject({ expired: true, held: RESTART_UNANSWERED_NOTE });
  } finally {
    await fixture.close();
  }
}, 180_000);
