import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog } from "../scripts/control-laterdog.ts";
import { request } from "../scripts/mcp-server.ts";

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
    const turns = readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const stopTurn = turns.find((turn: any) => turn.threadId === second && turn.evidence.some((entry: any) => entry.step?.tool === "stop_all"));
    const answer = stopTurn.evidence.find((entry: any) => entry.step?.tool === "stop_all").response.result.content[0].text;
    expect(answer).toBe("Stopped the swarm for “check pages” (0 of 5 parts done, 2 stopped while working, 3 never started); 1 task “Long draft”. Tell the person in a sentence what stopped and what did not.");
    expect((await api("/api/swarm")).swarms).toEqual([]);
    expect((await cli("wait", "--bot", olive.id, "--task", second, "--timeout", "5")).status).toBe("settled");
  } finally {
    await session.close();
  }
}, 300_000);
