import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, type VerificationServer } from "../../scripts/control-laterdog.ts";
import { openSse } from "../testing/sse.ts";

let server: VerificationServer;

beforeAll(async () => {
  server = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
}, 90_000);

afterAll(async () => { await server?.close(); });

async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${server.info.url}${path}`, {
    method,
    headers: { origin: server.info.url, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}

async function until<T>(read: () => Promise<T>, accept: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 40_000;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const dog = async (id: string) => ((await api("GET", "/api/bots?messages=0")).body.bots as any[]).find((bot) => bot.id === id);
const chat = async (botId: string, threadId: string) => (await dog(botId)).tasks.find((task: any) => task.threadId === threadId);
const rows = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
const settled = (id: string) => until(() => dog(id), (bot) => !bot.busy, "the dog to finish");

async function newDog(name: string) {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
  expect(created.status, JSON.stringify(created.body)).toBeLessThan(400);
  return created.body.bot as { id: string; threadId: string };
}

const send = async (bot: { id: string }, threadId: string, text: string) => {
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId });
  expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
};

const script = (plan: Record<string, unknown>) => writeFileSync(join(server.info.dataDir, "room-plan.json"), JSON.stringify(plan));

it("turns unread on the dog's words, stays so through its own work, and is read by the person's send", async () => {
  const scout = await newDog("Scout");
  const readyFile = join(server.info.dataDir, "first-ready");
  const gateFile = join(server.info.dataDir, "first-gate");
  script({ [scout.id]: { turns: [{ progress: "I'll look.", reply: "Found it.", readyFile, gateFile }, { reply: "Looked again." }] } });
  expect((await dog(scout.id)).unread).toBeFalsy();
  await send(scout, scout.threadId, "Find the invite list");
  await until(async () => existsSync(readyFile), Boolean, "the dog to speak");
  const working = await until(() => dog(scout.id), (bot) => bot.unread, "the dot before the turn ends");
  expect(working.busy).toBe(true);
  writeFileSync(gateFile, "go");
  await settled(scout.id);
  expect((await dog(scout.id)).unread).toBe(true);
  expect((await chat(scout.id, scout.threadId)).said).toMatchObject({ role: "bot", text: "Found it." });
  await api("POST", `/api/bots/${scout.id}/read`, { threadId: scout.threadId });
  expect((await dog(scout.id)).unread).toBeFalsy();
  await send(scout, scout.threadId, "Look once more");
  await settled(scout.id);
  expect((await dog(scout.id)).unread).toBe(true);
}, 90_000);

it("is read by a send into an unread chat", async () => {
  const pip = await newDog("Pip");
  const gateFile = join(server.info.dataDir, "second-gate");
  const readyFile = join(server.info.dataDir, "second-ready");
  script({ [pip.id]: { turns: [{ reply: "First answer." }, { reply: "Second answer.", readyFile, gateFile }] } });
  await send(pip, pip.threadId, "Count the chairs");
  await settled(pip.id);
  expect((await dog(pip.id)).unread).toBe(true);
  await send(pip, pip.threadId, "And the tables");
  await until(async () => existsSync(readyFile), Boolean, "the second turn");
  expect((await dog(pip.id)).unread).toBeFalsy();
  writeFileSync(gateFile, "go");
  await settled(pip.id);
  expect((await dog(pip.id)).unread).toBe(true);
}, 90_000);

it("leaves no dot when a turn writes nothing", async () => {
  const mute = await newDog("Mute");
  script({ [mute.id]: { turns: [{ reply: "" }] } });
  await send(mute, mute.threadId, "Say nothing");
  await until(() => rows(mute.threadId), (all) => all.some((row) => row.turnTerminal === true || row.role === "user"), "the send");
  await settled(mute.id);
  expect((await dog(mute.id)).unread).toBeFalsy();
  expect((await chat(mute.id, mute.threadId)).said).toMatchObject({ role: "user", text: "Say nothing" });
}, 90_000);

it("moves a side chat's words and time when a reply lands there", async () => {
  const wren = await newDog("Wren");
  script({ [wren.id]: { turns: [{ reply: "The side answer." }] } });
  const side = (await api("POST", `/api/bots/${wren.id}/tasks`, { title: "Side chat" })).body.task as { threadId: string };
  expect(side?.threadId).toEqual(expect.any(String));
  const before = await chat(wren.id, side.threadId);
  const events = await openSse(`${server.info.url}/api/events`, { origin: server.info.url });
  await send(wren, side.threadId, "Ask on the side");
  await events.until((frame) => frame.kind === "bot" && frame.bot.id === wren.id && frame.bot.tasks.some((task: any) => task.said?.text === "The side answer."), 40_000);
  events.close();
  await settled(wren.id);
  const after = await chat(wren.id, side.threadId);
  expect(after.said).toMatchObject({ role: "bot", text: "The side answer." });
  expect(after.unread).toBe(true);
  expect(after.updatedAt).toBeGreaterThan(before.updatedAt);
}, 90_000);

it("lights the dog that asked once the answer lands, and nothing for the words between dogs", async () => {
  const lead = await newDog("Lead");
  const helper = await newDog("Helper");
  const readyFile = join(server.info.dataDir, "resume-ready");
  const gateFile = join(server.info.dataDir, "resume-gate");
  script({
    [lead.id]: { turns: [{ steps: [{ arguments: { bot_ids: [helper.id], message: "Please count the chairs" } }], reply: "Asked Helper." }, { reply: "There are nine chairs.", readyFile, gateFile }] },
    [helper.id]: { reply: "Nine chairs." },
  });
  await send(lead, lead.threadId, "How many chairs?");
  await until(async () => existsSync(readyFile), Boolean, "the turn that nobody sent");
  expect((await dog(lead.id)).unread).toBe(true);
  writeFileSync(gateFile, "go");
  await until(() => rows(lead.threadId), (all) => all.some((row) => row.text === "There are nine chairs."), "the answer after the teammate reports");
  await settled(lead.id);
  await settled(helper.id);
  expect((await dog(lead.id)).unread).toBe(true);
  expect((await dog(helper.id)).unread).toBeFalsy();
  const groups = ((await api("GET", "/api/bots?messages=0")).body.groups ?? []) as any[];
  expect(groups.filter((group) => group.unread)).toEqual([]);
}, 90_000);

it("lists the failure and turns unread when a turn cannot start", async () => {
  const moss = await newDog("Moss");
  const placed = await api("PATCH", `/api/bots/${moss.id}`, { computer: "cloud" });
  expect(placed.status, JSON.stringify(placed.body)).toBeLessThan(300);
  await send(moss, moss.threadId, "Deploy it");
  const failed = await until(() => rows(moss.threadId), (all) => all.some((row) => row.tool?.ok === false && row.tool.name.startsWith("error:")), "the failure row");
  await settled(moss.id);
  const words = failed.findLast((row) => row.tool?.ok === false).tool.name.slice("error:".length).trim();
  expect((await chat(moss.id, moss.threadId)).said).toMatchObject({ role: "bot", text: words.slice(0, 200).trimEnd() });
  expect((await dog(moss.id)).unread).toBe(true);
}, 90_000);
