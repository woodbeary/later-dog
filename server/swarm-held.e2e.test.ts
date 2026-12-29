import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog } from "../scripts/control-laterdog.ts";
import { request } from "../scripts/mcp-server.ts";
import { SPLIT_TO_SWARM } from "./laterdog/dog-guidance.ts";
import { swarmHeldText } from "./laterdog/swarm-hold.ts";
import { readJsonLines } from "./testing/json-lines.ts";

const parts = (marker: string) => [1, 2].map((index) => ({ title: `${marker} ${index}`, instruction: `${marker}-PART Check page ${index}.` }));
const swarmStep = (marker: string, expectError = false) => ({ tool: "start_swarm", arguments: { goal: `check ${marker} pages`, parts: parts(marker), gather: "Say what you found." }, expectError });
const told = (turn: any): string => {
  const content = turn.prompt?.message?.content;
  return typeof content === "string" ? content : JSON.stringify(content ?? "");
};

async function fixture(test: (f: any) => Promise<void>) {
  const session = await launchVerificationServer({ ...process.env }, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlLaterDog(args, { env: { LATERDOG_URL: session.info.url } }) as Promise<any>;
  const api = (path: string, body?: unknown, method = "POST") => request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url) as Promise<any>;
  try {
    const planPath = join(session.info.dataDir, "room-plan.json");
    const save = (plan: unknown) => writeFileSync(planPath, JSON.stringify(plan));
    const evidence = () => existsSync(`${planPath}.evidence.jsonl`) ? readJsonLines(`${planPath}.evidence.jsonl`) : [];
    const steps = (turn: any) => turn.evidence.filter((entry: any) => entry.step?.tool === "start_swarm").map((entry: any) => entry.response.result.content[0].text as string);
    const swarms = async () => { const state = await api("/api/swarm"); return [...state.swarms, ...state.recent]; };
    const messages = async (threadId: string) => (await api(`/api/threads/${threadId}/messages`)).messages;
    const send = async (dog: any, text: string) => {
      await cli("send", "--bot", dog.id, "--task", dog.activeTaskId, "--text", text);
      expect((await cli("wait", "--bot", dog.id, "--task", dog.activeTaskId, "--timeout", "30")).status).toBe("settled");
    };
    expect((await api("/api/swarm", { enabled: true, parallel: 4, perSwarm: 2 }, "PUT")).enabled).toBe(true);
    await test({ cli, api, save, evidence, steps, swarms, messages, send });
  } finally { await session.close(); }
}

it("does not let a dog answering a teammate start a swarm whose results the teammate would never get", () => fixture(async (f) => {
  const asker = (await f.cli("new-bot", "--name", "Olive")).bot;
  const asked = (await f.cli("new-bot", "--name", "Basil")).bot;
  f.save({
    [asker.id]: { steps: [{ arguments: { bot_ids: [asked.id], message: "Check the three pages." } }], reply: "Asked Basil.", resumeReply: "Basil checked them." },
    [asked.id]: { steps: [swarmStep("TEAM", true)], reply: "I checked the pages myself." },
  });
  await f.send(asker, "Have Basil check the pages.");
  await expect.poll(async () => (await f.messages(asker.activeTaskId)).find((message: any) => message.tool?.name === "Basil replied")?.tool.output, { timeout: 30_000, interval: 250 })
    .toContain("I checked the pages myself.");
  const turn = f.evidence().find((entry: any) => entry.botId === asked.id);
  expect(f.steps(turn)).toEqual([swarmHeldText("teammate")]);
  expect(told(turn)).toContain(swarmHeldText("teammate"));
  expect(turn.system).toContain(SPLIT_TO_SWARM);
  expect(await f.swarms()).toEqual([]);
}), 90_000);

it("does not let a routine run start a swarm, so its report is the work and not a note that work began", () => fixture(async (f) => {
  const dog = (await f.cli("new-bot", "--name", "Olive")).bot;
  f.save({ [dog.id]: { steps: [swarmStep("NIGHT", true)], reply: "Both pages are unchanged." } });
  const { routine } = await f.api("/api/routines", { name: "Page check", prompt: "Check both pages and report changes.", botId: dog.id,
    enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } });
  await f.api(`/api/routines/${routine.id}/run`, {});
  const run = async () => (await f.api("/api/routines", undefined, "GET")).runs.find((entry: any) => entry.routineId === routine.id);
  await expect.poll(async () => (await run())?.status, { timeout: 30_000, interval: 250 }).toBe("completed");
  expect((await run()).output).toBe("Both pages are unchanged.");
  const turn = f.evidence().find((entry: any) => entry.botId === dog.id);
  expect(f.steps(turn)).toEqual([swarmHeldText("unasked")]);
  expect(told(turn)).toContain(swarmHeldText("unasked"));
  expect(await f.swarms()).toEqual([]);
}), 90_000);

it("does not let the turn that gets swarm results start another, until the person writes again", () => fixture(async (f) => {
  const dog = (await f.cli("new-bot", "--name", "Olive")).bot;
  f.save({ [dog.id]: {
    steps: [swarmStep("PAGE")],
    reply: "Started on both pages.",
    when: [
      { includes: "Your swarm for", steps: [swarmStep("AGAIN", true)], reply: "Both pages are fine." },
      { includes: "PAGE-PART", reply: "page fine" },
    ],
  } });
  const answers = async () => (await f.messages(dog.activeTaskId)).filter((message: any) => message.role === "bot" && message.text === "Both pages are fine.").length;
  const report = () => f.evidence().filter((entry: any) => entry.threadId === dog.activeTaskId && told(entry).includes("Your swarm for"));
  await f.send(dog, "Check both pages.");
  await expect.poll(answers, { timeout: 40_000, interval: 250 }).toBe(1);
  await expect.poll(() => report().length, { timeout: 10_000, interval: 250 }).toBe(1);
  expect(f.steps(report()[0])).toEqual([swarmHeldText("results")]);
  expect(told(report()[0])).toContain(swarmHeldText("results"));
  expect(await f.swarms()).toHaveLength(1);

  await f.send(dog, "Check them once more.");
  await expect.poll(async () => (await f.swarms()).length, { timeout: 30_000, interval: 250 }).toBe(2);
  const again = f.evidence().filter((entry: any) => entry.threadId === dog.activeTaskId && !told(entry).includes("Your swarm for")).at(-1);
  expect(f.steps(again)[0]).toContain("Started a swarm of 2 parts");
  expect(told(again)).not.toContain(swarmHeldText("results"));
  await expect.poll(answers, { timeout: 40_000, interval: 250 }).toBe(2);
}), 120_000);
