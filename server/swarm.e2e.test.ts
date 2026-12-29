import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog } from "../scripts/control-laterdog.ts";
import { request } from "../scripts/mcp-server.ts";
import { SPLIT_TO_SWARM } from "./laterdog/dog-guidance.ts";
import { readJsonLines } from "./testing/json-lines.ts";

const PARTS = 24;
const parts = (marker: string) => Array.from({ length: PARTS }, (_, index) => ({ title: `${marker} ${index + 1}`, instruction: `${marker}-PART Check page ${index + 1}.` }));

it("runs two dogs' swarms of 24 parts each a bounded number at a time and gathers each into one answer", async () => {
  const session = await launchVerificationServer({ ...process.env }, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlLaterDog(args, { env: { LATERDOG_URL: session.info.url } }) as Promise<any>;
  const api = (path: string, init: { method?: string; body?: unknown } = {}) =>
    request(path, init.method ? { method: init.method, headers: { "content-type": "application/json" }, ...(init.body ? { body: JSON.stringify(init.body) } : {}) } : {}, session.info.url) as Promise<any>;
  try {
    const olive = (await cli("new-bot", "--name", "Olive")).bot;
    const basil = (await cli("new-bot", "--name", "Basil")).bot;
    const planPath = join(session.info.dataDir, "room-plan.json");
    const plan = (marker: string) => ({
      steps: [{ tool: "start_swarm", arguments: { goal: `check ${marker} pages`, parts: parts(marker), gather: "Say how many pages were checked." } }],
      reply: `Swarm for ${marker} started.`,
      when: [
        { includes: "Your swarm for", reply: `All ${marker} pages checked.` },
        { includes: `${marker}-PART`, delayMs: 400, reply: `${marker} page fine.` },
      ],
    });
    writeFileSync(planPath, JSON.stringify({ [olive.id]: { reply: "Swarm mode is off here." } }));

    await cli("send", "--bot", olive.id, "--task", olive.activeTaskId, "--text", "Swarm it: check every page.");
    expect((await cli("wait", "--bot", olive.id, "--task", olive.activeTaskId, "--timeout", "30")).status).toBe("settled");
    const evidence = () => readJsonLines(`${planPath}.evidence.jsonl`);
    const offTurn = evidence().find((turn: any) => turn.threadId === olive.activeTaskId);
    expect(offTurn.evidence[0].result.tools.map((tool: { name: string }) => tool.name)).not.toContain("start_swarm");
    expect(offTurn.system).not.toContain(SPLIT_TO_SWARM);

    expect((await api("/api/swarm", { method: "PUT", body: { enabled: true, parallel: 6, perSwarm: 4 } })).enabled).toBe(true);
    const room = (await api("/api/groups", { method: "POST", body: { name: "Pages", memberIds: [olive.id], setup: { defaultResponder: { kind: "member", botId: olive.id } } } })).group;
    writeFileSync(planPath, JSON.stringify({ [olive.id]: { reply: "Hello room." } }));
    expect(await api(`/api/groups/${room.id}/messages`, { method: "POST", body: { text: "Check every page.", threadId: room.threadId } })).toBeTruthy();
    await expect.poll(() => evidence().find((turn: any) => turn.threadId === room.threadId), { timeout: 30_000, interval: 250 }).toBeTruthy();
    const roomTurn = evidence().find((turn: any) => turn.threadId === room.threadId);
    expect(roomTurn.evidence[0].result.tools.map((tool: { name: string }) => tool.name)).not.toContain("start_swarm");
    expect(roomTurn.system).not.toContain(SPLIT_TO_SWARM);
    await expect.poll(async () => (await api("/api/bots?messages=0")).bots.find((bot: any) => bot.id === olive.id).busy, { timeout: 30_000, interval: 250 }).toBeFalsy();
    writeFileSync(planPath, JSON.stringify({ [olive.id]: plan("OLIVE"), [basil.id]: plan("BASIL") }));
    writeFileSync(`${planPath}.evidence.jsonl`, "");
    const oliveChat = (await api(`/api/bots/${olive.id}/tasks`, { method: "POST", body: { title: "swarm" } })).bot.tasks.find((task: any) => task.title === "swarm").threadId;
    const basilChat = (await api(`/api/bots/${basil.id}/tasks`, { method: "POST", body: { title: "swarm" } })).bot.tasks.find((task: any) => task.title === "swarm").threadId;
    await cli("send", "--bot", olive.id, "--task", oliveChat, "--text", "Swarm it: check every page.");
    await cli("send", "--bot", basil.id, "--task", basilChat, "--text", "Swarm it: check every page.");

    let peak = 0;
    let perSwarmPeak = 0;
    const lastText = async (threadId: string) => (await api(`/api/threads/${threadId}/messages`)).messages.findLast((message: any) => message.role === "bot" && message.kind === "text")?.text;
    const failures = async () => JSON.stringify((await api("/api/swarm")).recent.map((swarm: any) => swarm.failed));
    await expect.poll(async () => {
      const state = await api("/api/swarm");
      const running = state.swarms.map((swarm: any) => swarm.parts.running ?? 0);
      peak = Math.max(peak, running.reduce((sum: number, count: number) => sum + count, 0));
      perSwarmPeak = Math.max(perSwarmPeak, ...running, 0);
      return [await lastText(oliveChat), await lastText(basilChat)];
    }, { timeout: 150_000, interval: 250 }).toEqual(["All OLIVE pages checked.", "All BASIL pages checked."]);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(6);
    expect(perSwarmPeak).toBeLessThanOrEqual(4);

    const turns = evidence();
    for (const [dog, marker, chat] of [[olive, "OLIVE", oliveChat], [basil, "BASIL", basilChat]] as const) {
      const start = turns.find((turn: any) => turn.threadId === chat && turn.evidence.some((entry: any) => entry.step?.tool === "start_swarm"));
      expect(start.evidence[0].result.tools.map((tool: { name: string }) => tool.name)).toContain("start_swarm");
      expect(start.system).toContain(SPLIT_TO_SWARM);
      expect(start.evidence.find((entry: any) => entry.step?.tool === "start_swarm").response.result.content[0].text).toContain(`Started a swarm of ${PARTS} parts`);
      const tasks = (await api("/api/bots?messages=0")).bots.find((bot: any) => bot.id === dog.id).tasks.filter((task: any) => task.openedBy?.threadId === chat);
      expect(tasks).toHaveLength(PARTS);
      const partTurn = turns.find((turn: any) => turn.threadId === tasks[0].threadId);
      expect(partTurn.evidence[0].result.tools.map((tool: { name: string }) => tool.name)).not.toContain("start_swarm");
      expect(partTurn.system).not.toContain(SPLIT_TO_SWARM);
      const messages = (await api(`/api/threads/${chat}/messages`)).messages;
      expect(messages.filter((message: any) => message.kind === "activity" && String(message.tool?.name).startsWith("Swarm results in:")).map((message: any) => message.tool.name), await failures())
        .toEqual([`Swarm results in: ${PARTS} of ${PARTS} parts done, writing the answer`]);
      const gather = turns.filter((turn: any) => turn.threadId === chat).at(-1);
      expect(JSON.stringify(gather)).toContain(`${marker} page fine.`);
    }
  } finally {
    await session.close();
  }
}, 240_000);
