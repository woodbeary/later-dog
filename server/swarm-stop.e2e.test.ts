import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog } from "../scripts/control-laterdog.ts";
import { request } from "../scripts/mcp-server.ts";
import { readJsonLines } from "./testing/json-lines.ts";

const PARTS = 5;
const parts = (marker: string) => Array.from({ length: PARTS }, (_, index) => ({ title: `${marker} ${index + 1}`, instruction: `${marker}-PART Check page ${index + 1}.` }));

it("the person's Stop and a dog's stop_all end the swarm parts and tasks a chat started", async () => {
  const session = await launchVerificationServer({ ...process.env }, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlLaterDog(args, { env: { LATERDOG_URL: session.info.url } }) as Promise<any>;
  const api = (path: string, init: { method?: string; body?: unknown } = {}) =>
    request(path, init.method ? { method: init.method, headers: { "content-type": "application/json" }, ...(init.body ? { body: JSON.stringify(init.body) } : {}) } : {}, session.info.url) as Promise<any>;
  try {
    const olive = (await cli("new-bot", "--name", "Olive")).bot;
    const planPath = join(session.info.dataDir, "room-plan.json");
    expect((await api("/api/swarm", { method: "PUT", body: { enabled: true, parallel: 4, perSwarm: 2 } })).enabled).toBe(true);
    writeFileSync(planPath, JSON.stringify({ [olive.id]: {
      steps: [{ tool: "start_swarm", arguments: { goal: "check pages", parts: parts("SLOW"), gather: "Say how many pages were checked." } }],
      reply: "Swarm started.",
      when: [
        { includes: "SLOW-PART", delayMs: 600_000, reply: "page fine." },
        { includes: "Your swarm for", reply: "All pages checked." },
        { includes: "TASKS-NOW", steps: [{ tool: "start_tasks", arguments: { tasks: [{ title: "Long draft", instruction: "SLOW-PART draft it." }] } }], reply: "Task started." },
        { includes: "STOP-EVERYTHING", steps: [{ tool: "stop_all", arguments: {} }], reply: "Stopped it all." },
      ],
    } }));
    const chat = async (title: string) => (await api(`/api/bots/${olive.id}/tasks`, { method: "POST", body: { title } })).bot.tasks.find((task: any) => task.title === title).threadId;
    const busyChildren = async (lead: string) => (await api("/api/bots?messages=0")).bots.find((bot: any) => bot.id === olive.id).tasks
      .filter((task: any) => task.openedBy?.threadId === lead && task.busy).length;
    const activity = async (threadId: string) => (await api(`/api/threads/${threadId}/messages`)).messages.filter((message: any) => message.kind === "activity").map((message: any) => String(message.tool?.name));

    const first = await chat("by person");
    await cli("send", "--bot", olive.id, "--task", first, "--text", "Swarm it: check every page.");
    expect((await cli("wait", "--bot", olive.id, "--task", first, "--timeout", "60")).status).toBe("settled");
    await expect.poll(() => busyChildren(first), { timeout: 60_000, interval: 250 }).toBe(2);
    await expect.poll(async () => (await api("/api/bots?messages=0")).bots.find((bot: any) => bot.id === olive.id).tasks.find((task: any) => task.threadId === first).work?.kind, { timeout: 30_000 }).toBe("running");

    expect((await api(`/api/bots/${olive.id}/interrupt`, { method: "POST", body: { threadId: first } })).ok).toBe(true);
    await expect.poll(() => busyChildren(first), { timeout: 30_000, interval: 250 }).toBe(0);
    const stopped = (await api("/api/swarm")).recent.find((swarm: any) => swarm.goal === "check pages");
    expect(stopped.stoppedAt).toBeDefined();
    expect(stopped.parts).toEqual({ failed: 2, unstarted: 3 });
    expect((await api("/api/swarm")).swarms).toEqual([]);
    expect(await activity(first)).toContain("Stopped the swarm for “check pages” (0 of 5 parts done, 2 stopped while working, 3 never started)");

    const second = await chat("by dog");
    await cli("send", "--bot", olive.id, "--task", second, "--text", "Swarm it: check every page.");
    expect((await cli("wait", "--bot", olive.id, "--task", second, "--timeout", "60")).status).toBe("settled");
    await cli("send", "--bot", olive.id, "--task", second, "--text", "TASKS-NOW also draft it.");
    expect((await cli("wait", "--bot", olive.id, "--task", second, "--timeout", "60")).status).toBe("settled");
    await expect.poll(() => busyChildren(second), { timeout: 60_000, interval: 250 }).toBe(3);
    writeFileSync(`${planPath}.evidence.jsonl`, "");
    await cli("send", "--bot", olive.id, "--task", second, "--text", "STOP-EVERYTHING please, never mind.");
    expect((await cli("wait", "--bot", olive.id, "--task", second, "--timeout", "60")).status).toBe("settled");
    await expect.poll(() => busyChildren(second), { timeout: 30_000, interval: 250 }).toBe(0);
    const turns = readJsonLines(`${planPath}.evidence.jsonl`);
    const stopTurn = turns.find((turn: any) => turn.threadId === second && turn.evidence.some((entry: any) => entry.step?.tool === "stop_all"));
    const answer = stopTurn.evidence.find((entry: any) => entry.step?.tool === "stop_all").response.result.content[0].text;
    expect(answer).toBe("Stopped the swarm for “check pages” (0 of 5 parts done, 2 stopped while working, 3 never started); 1 task “Long draft”. Tell the person in a sentence what stopped and what did not.");
    expect((await api("/api/swarm")).swarms).toEqual([]);
    expect((await cli("wait", "--bot", olive.id, "--task", second, "--timeout", "5")).status).toBe("settled");
  } finally {
    await session.close();
  }
}, 300_000);


it("a dog's selective stop leaves unnamed swarms and tasks running and rejects a bad scope", async () => {
  const session = await launchVerificationServer({ ...process.env }, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlLaterDog(args, { env: { LATERDOG_URL: session.info.url } }) as Promise<any>;
  const api = (path: string, init: { method?: string; body?: unknown } = {}) =>
    request(path, init.method ? { method: init.method, headers: { "content-type": "application/json" }, ...(init.body ? { body: JSON.stringify(init.body) } : {}) } : {}, session.info.url) as Promise<any>;
  try {
    const dog = (await cli("new-bot", "--name", "Scope")).bot;
    const planPath = join(session.info.dataDir, "room-plan.json");
    await api("/api/swarm", { method: "PUT", body: { enabled: true, parallel: 4, perSwarm: 1 } });
    writeFileSync(planPath, JSON.stringify({ [dog.id]: { reply: "Ready.", when: [
      { includes: "SLOW-PART", delayMs: 600_000, reply: "Done." },
      { includes: "START-SELECTIVE", steps: [
        { tool: "start_swarm", arguments: { goal: "Check links", parts: parts("SLOW-PART LINKS").slice(0, 2), gather: "Report links." } },
        { tool: "start_swarm", arguments: { goal: "Check images", parts: parts("SLOW-PART IMAGES").slice(0, 2), gather: "Report images." } },
        { tool: "start_tasks", arguments: { tasks: [{ title: "Long draft", instruction: "SLOW-PART draft." }, { title: "Long report", instruction: "SLOW-PART report." }] } },
      ], reply: "Started." },
      { includes: "HOLD-NOW", reply: "Paused here." },
      { includes: "NO-MATCH", steps: [{ tool: "stop_all", arguments: { only: ["Long"] } }], reply: "No match." },
      { includes: "BAD-SCOPE", steps: [{ tool: "stop_all", arguments: { only: [] } }], reply: "Nothing stopped." },
      { includes: "ONE-TASK", steps: [{ tool: "stop_all", arguments: { only: ["lOnG dRaFt"] } }], reply: "Draft stopped." },
      { includes: "ONE-SWARM", steps: [{ tool: "stop_all", arguments: { only: ["CHECK LINKS"] } }], reply: "Links stopped." },
    ] } }));
    const lead = (await api(`/api/bots/${dog.id}/tasks`, { method: "POST", body: { title: "Selective stops" } })).bot.tasks.find((task: any) => task.title === "Selective stops").threadId;
    const send = async (text: string) => {
      await cli("send", "--bot", dog.id, "--task", lead, "--text", text);
      expect((await cli("wait", "--bot", dog.id, "--task", lead, "--timeout", "60")).status).toBe("settled");
    };
    const busy = async () => (await api("/api/bots?messages=0")).bots.find((bot: any) => bot.id === dog.id).tasks.filter((task: any) => task.openedBy?.threadId === lead && task.busy).map((task: any) => task.title).sort();
    const goals = async () => (await api("/api/swarm")).swarms.map((swarm: any) => swarm.goal).sort();
    const answer = () => readJsonLines(`${planPath}.evidence.jsonl`).filter((turn: any) => turn.threadId === lead).flatMap((turn: any) => turn.evidence).filter((entry: any) => entry.step?.tool === "stop_all").at(-1) as any;
    await send("START-SELECTIVE");
    await expect.poll(async () => (await busy()).length, { timeout: 60_000, interval: 250 }).toBe(4);
    const before = await busy();
    await send("HOLD-NOW hold on, wait");
    expect(await busy()).toEqual(before);
    expect(await goals()).toEqual(["Check images", "Check links"]);
    await send("NO-MATCH stop Long");
    expect(await busy()).toEqual(before);
    expect(answer().response.result.content[0].text).toContain("No work matched");
    await send("BAD-SCOPE");
    expect(await busy()).toEqual(before);
    expect(answer().response.result.isError).toBe(true);
    await send("ONE-TASK stop the draft");
    await expect.poll(busy, { timeout: 30_000, interval: 250 }).toEqual(before.filter((title: string) => title !== "Long draft"));
    expect(await goals()).toEqual(["Check images", "Check links"]);
    const taskAnswer = answer().response.result.content[0].text;
    expect(taskAnswer).toContain("1 task “Long draft”");
    for (const name of ["Long report", "Check images", "Check links"]) expect(taskAnswer).toContain(name);
    await send("ONE-SWARM stop the links swarm");
    await expect.poll(goals, { timeout: 30_000, interval: 250 }).toEqual(["Check images"]);
    await expect.poll(async () => (await busy()).length, { timeout: 30_000, interval: 250 }).toBe(2);
    expect(await busy()).toContain("Long report");
    const swarmAnswer = answer().response.result.content[0].text;
    expect(swarmAnswer).toContain("the swarm for “Check links”");
    expect(swarmAnswer).toContain("Check images");
    expect(swarmAnswer).toContain("Long report");
    expect((await api(`/api/bots/${dog.id}/interrupt`, { method: "POST", body: { threadId: lead } })).ok).toBe(true);
    await expect.poll(busy, { timeout: 30_000, interval: 250 }).toEqual([]);
    expect(await goals()).toEqual([]);
  } finally {
    await session.close();
  }
}, 300_000);


async function reviewStop(test: (f: any) => Promise<void>) {
  const session = await launchVerificationServer({ ...process.env }, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlLaterDog(args, { env: { LATERDOG_URL: session.info.url } }) as Promise<any>;
  const api = (path: string, body?: unknown, method = "POST") => request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url) as Promise<any>;
  try {
    const dog = (await cli("new-bot", "--name", "Scope")).bot;
    const lead = dog.activeTaskId;
    const planPath = join(session.info.dataDir, "room-plan.json");
    const gateFile = join(session.info.dataDir, "finish-child");
    const rules: any[] = [{ includes: "LONG-CHILD", gateFile, reply: "Finished." }];
    const plan: Record<string, any> = { [dog.id]: { reply: "Ready.", when: rules } };
    let serial = 0;
    const send = async (steps: any[]) => {
      const marker = `REQUEST-${++serial}`;
      rules.push({ includes: marker, steps, reply: "Handled." });
      writeFileSync(planPath, JSON.stringify(plan));
      await cli("send", "--bot", dog.id, "--task", lead, "--text", marker);
      expect((await cli("wait", "--bot", dog.id, "--task", lead, "--timeout", "60")).status).toBe("settled");
    };
    const readDog = async () => (await api("/api/bots?messages=0")).bots.find((bot: any) => bot.id === dog.id);
    const children = async () => (await readDog()).tasks.filter((task: any) => task.openedBy?.threadId === lead);
    const nodes = () => existsSync(join(session.info.dataDir, "room-handoffs.json")) ? JSON.parse(readFileSync(join(session.info.dataDir, "room-handoffs.json"), "utf8")) : [];
    const answer = () => readJsonLines(`${planPath}.evidence.jsonl`).filter((turn: any) => turn.threadId === lead).flatMap((turn: any) => turn.evidence).filter((entry: any) => entry.step?.tool === "stop_all").at(-1).response.result.content[0].text as string;
    await test({ session, cli, api, dog, lead, gateFile, rules, plan, send, readDog, children, nodes, answer });
  } finally { await session.close(); }
}

it("stopping an ordinary task leaves a same-titled swarm part alive and correctly counted", () => reviewStop(async f => {
  await f.api("/api/swarm", { enabled: true, parallel: 4, perSwarm: 1 }, "PUT");
  await f.send([
    { tool: "start_swarm", arguments: { goal: "Review pages", parts: [{ title: "Notes", instruction: "LONG-CHILD check notes." }, { title: "Links", instruction: "LONG-CHILD check links." }], gather: "Report pages." } },
    { tool: "start_tasks", arguments: { tasks: [{ title: "Notes", instruction: "LONG-CHILD draft notes." }] } },
  ]);
  await expect.poll(async () => (await f.children()).filter((task: any) => task.busy).length, { timeout: 30_000 }).toBe(2);
  const before = (await f.api("/api/swarm")).swarms[0];
  expect(before.parts).toEqual({ running: 1, waiting: 1 });
  await f.send([{ tool: "stop_all", arguments: { only: ["Notes"] } }]);
  await expect.poll(async () => (await f.children()).filter((task: any) => task.busy).length, { timeout: 30_000 }).toBe(1);
  const still = (await f.api("/api/swarm")).swarms[0];
  expect(still.id).toBe(before.id);
  expect(still.parts).toEqual({ running: 1, waiting: 1 });
  expect(f.answer()).toContain("Stopped 1 task “Notes”");
  expect(f.answer()).toContain("Review pages");
  await f.send([{ tool: "stop_all", arguments: { only: [`swarm:${still.id}`] } }]);
  expect((await f.api("/api/swarm")).swarms).toEqual([]);
  await expect.poll(async () => (await f.children()).some((task: any) => task.busy), { timeout: 30_000 }).toBe(false);
}), 180_000);

it("an ambiguous task and dog name stops nothing and accepts each returned handle separately", () => reviewStop(async f => {
  const worker = (await f.cli("new-bot", "--name", "Worker")).bot;
  f.plan[worker.id] = { gateFile: f.gateFile, reply: "Checked." };
  await f.send([
    { tool: "start_tasks", arguments: { tasks: [{ title: "Worker", instruction: "LONG-CHILD work here." }] } },
    { tool: "coordinate_bots", arguments: { bot_ids: [worker.id], message: "Check the draft.", reply: "none" } },
  ]);
  await expect.poll(async () => (await f.children()).some((task: any) => task.busy), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => f.nodes().some((node: any) => node.botId === worker.id && node.status === "running"), { timeout: 30_000 }).toBe(true);
  const taskId = (await f.children()).find((task: any) => task.title === "Worker").threadId;
  const nodeId = f.nodes().find((node: any) => node.botId === worker.id && node.status === "running").id;
  await f.send([{ tool: "stop_all", arguments: { only: ["Worker"] } }]);
  expect(f.answer()).toContain("Ambiguous");
  expect(f.answer()).toContain(`task:${taskId}`);
  expect(f.answer()).toContain(`dog:${nodeId}`);
  expect((await f.children()).find((task: any) => task.threadId === taskId).busy).toBe(true);
  expect(f.nodes().find((node: any) => node.id === nodeId).status).toBe("running");
  await f.send([{ tool: "stop_all", arguments: { only: [`task:${taskId}`] } }]);
  await expect.poll(async () => (await f.children()).find((task: any) => task.threadId === taskId).busy, { timeout: 30_000 }).toBe(false);
  expect(f.nodes().find((node: any) => node.id === nodeId).status).toBe("running");
  await f.send([{ tool: "stop_all", arguments: { only: [`dog:${nodeId}`] } }]);
  await expect.poll(() => f.nodes().find((node: any) => node.id === nodeId).status, { timeout: 30_000 }).toBe("cancelled");
  await expect.poll(async () => (await f.api("/api/bots?messages=0")).bots.find((bot: any) => bot.id === worker.id).busy, { timeout: 30_000 }).toBe(false);
}), 180_000);

it.each([true, false])("stops an idle task and its running delegation (selective: %s)", selective => reviewStop(async f => {
  const worker = (await f.cli("new-bot", "--name", "Worker")).bot;
  f.plan[worker.id] = { gateFile: f.gateFile, reply: "Checked." };
  f.rules.unshift({ includes: "DELEGATE-CHILD", steps: [{ tool: "coordinate_bots", arguments: { bot_ids: [worker.id], message: "Check the outline." } }], reply: "Handed over." });
  await f.send([{ tool: "start_tasks", arguments: { tasks: [{ title: "Outline", instruction: "DELEGATE-CHILD check it." }] } }]);
  await expect.poll(async () => {
    const task = (await f.children()).find((task: any) => task.title === "Outline");
    return task && !task.busy && task.waitingForTeammates;
  }, { timeout: 30_000 }).toBe(true);
  const child = (await f.children()).find((task: any) => task.title === "Outline");
  const parent = f.nodes().find((node: any) => node.botId === f.dog.id && node.threadId === child.threadId);
  const work = f.nodes().find((node: any) => node.parentId === parent.id && node.botId === worker.id);
  expect(work.status).toBe("running");
  await f.send([{ tool: "stop_all", arguments: selective ? { only: ["Outline"] } : {} }]);
  expect(f.answer()).toContain("1 task “Outline”");
  expect(f.answer()).toContain("work you handed to Worker");
  expect(f.answer()).not.toContain("No work matched");
  await expect.poll(() => f.nodes().find((node: any) => node.id === work.id).status, { timeout: 30_000 }).toBe("cancelled");
  await expect.poll(async () => (await f.api("/api/bots?messages=0")).bots.find((bot: any) => bot.id === worker.id).busy, { timeout: 30_000 }).toBe(false);
  expect((await f.children()).find((task: any) => task.threadId === child.threadId).waitingForTeammates).toBe(false);
}), 180_000);

it.each([true, false])("stops a delegation after the person stopped its parent request (selective: %s)", selective => reviewStop(async f => {
  const worker = (await f.cli("new-bot", "--name", "Worker")).bot;
  f.plan[worker.id] = { gateFile: f.gateFile, reply: "Checked." };
  f.rules.push({ includes: "ASK-WORKER-BEFORE-STOP", steps: [{ tool: "coordinate_bots", arguments: { bot_ids: [worker.id], message: "Check the outline." } }], reply: "Handed over." });
  writeFileSync(join(f.session.info.dataDir, "room-plan.json"), JSON.stringify(f.plan));
  await f.cli("send", "--bot", f.dog.id, "--task", f.lead, "--text", "ASK-WORKER-BEFORE-STOP");
  await expect.poll(() => f.nodes().some((node: any) => node.botId === worker.id && node.status === "running"), { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => (await f.readDog()).tasks.find((task: any) => task.threadId === f.lead).waitingForTeammates, { timeout: 30_000 }).toBe(true);
  const work = f.nodes().find((node: any) => node.botId === worker.id && node.status === "running");
  expect(work.parentId).toBeDefined();
  expect((await f.api(`/api/bots/${f.dog.id}/interrupt`, { threadId: f.lead })).ok).toBe(true);
  await expect.poll(() => f.nodes().find((node: any) => node.id === work.parentId).status, { timeout: 30_000 }).toBe("cancelled");
  expect(f.nodes().find((node: any) => node.id === work.id).status).toBe("running");
  expect((await f.api("/api/bots?messages=0")).bots.find((bot: any) => bot.id === worker.id).busy).toBe(true);
  await f.send([{ tool: "stop_all", arguments: selective ? { only: ["Worker"] } : {} }]);
  expect(f.answer()).toContain("Stopped work you handed to Worker.");
  expect(f.answer()).not.toContain("No work matched");
  expect(f.answer()).not.toContain("Nothing you started");
  await expect.poll(() => f.nodes().find((node: any) => node.id === work.id).status, { timeout: 30_000 }).toBe("cancelled");
  await expect.poll(async () => (await f.api("/api/bots?messages=0")).bots.find((bot: any) => bot.id === worker.id).busy, { timeout: 30_000 }).toBe(false);
}), 180_000);

it.each([
  ["cancelled parent", true, true],
  ["cancelled parent", false, true],
  ["letGo completed parent", true, false],
  ["letGo completed parent", false, false],
] as const)("stops a reply:none delegation after the person stopped the lead chat (%s, selective: %s)", (_label, selective, holdLeadTurn) => reviewStop(async f => {
  const worker = (await f.cli("new-bot", "--name", "Worker")).bot;
  f.plan[worker.id] = { gateFile: f.gateFile, reply: "Checked." };
  f.rules.push({
    includes: "FYI-WORKER-BEFORE-STOP",
    steps: [{ tool: "coordinate_bots", arguments: { bot_ids: [worker.id], message: "Check the outline.", reply: "none" } }],
    ...(holdLeadTurn ? { gateFile: f.gateFile } : {}),
    reply: "Handed over.",
  });
  writeFileSync(join(f.session.info.dataDir, "room-plan.json"), JSON.stringify(f.plan));
  await f.cli("send", "--bot", f.dog.id, "--task", f.lead, "--text", "FYI-WORKER-BEFORE-STOP");
  await expect.poll(() => f.nodes().some((node: any) => node.botId === worker.id && node.status === "running"), { timeout: 30_000 }).toBe(true);
  if (!holdLeadTurn) {
    expect((await f.cli("wait", "--bot", f.dog.id, "--task", f.lead, "--timeout", "60")).status).toBe("settled");
    await expect.poll(async () => (await f.readDog()).tasks.find((task: any) => task.threadId === f.lead).work?.kind, { timeout: 30_000 }).toBe("waiting-on-dog");
  }
  const work = f.nodes().find((node: any) => node.botId === worker.id && node.status === "running");
  expect(work.parentId).toBeDefined();
  expect(work.reply).toBe("none");
  expect((await f.api(`/api/bots/${f.dog.id}/interrupt`, { threadId: f.lead })).ok).toBe(true);
  if (holdLeadTurn) {
    await expect.poll(() => f.nodes().find((node: any) => node.id === work.parentId).status, { timeout: 30_000 }).toBe("cancelled");
  } else {
    await expect.poll(() => f.nodes().find((node: any) => node.id === work.id).letGo, { timeout: 30_000 }).toBe(true);
    expect(f.nodes().find((node: any) => node.id === work.parentId).status).toBe("completed");
  }
  await expect.poll(async () => (await f.readDog()).tasks.find((task: any) => task.threadId === f.lead).work?.kind, { timeout: 30_000 }).toBe(holdLeadTurn ? "stopped" : "idle");
  expect((await f.readDog()).tasks.find((task: any) => task.threadId === f.lead).waitingOn).toBeUndefined();
  expect(f.nodes().find((node: any) => node.id === work.id).status).toBe("running");
  expect((await f.api("/api/bots?messages=0")).bots.find((bot: any) => bot.id === worker.id).busy).toBe(true);
  await f.send([{ tool: "stop_all", arguments: selective ? { only: ["Worker"] } : {} }]);
  expect(f.answer()).toContain("Stopped work you handed to Worker.");
  expect(f.answer()).not.toContain("No work matched");
  expect(f.answer()).not.toContain("Nothing you started");
  await expect.poll(() => f.nodes().find((node: any) => node.id === work.id).status, { timeout: 30_000 }).toBe("cancelled");
  await expect.poll(async () => (await f.api("/api/bots?messages=0")).bots.find((bot: any) => bot.id === worker.id).busy, { timeout: 30_000 }).toBe(false);
  await f.send([{ tool: "stop_all", arguments: {} }]);
  expect(f.answer()).toContain("Nothing you started was still running.");
}), 180_000);
