import { writeFileSync } from "node:fs";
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
