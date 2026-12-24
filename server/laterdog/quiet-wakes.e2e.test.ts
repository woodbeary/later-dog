import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { launchVerificationServer, runControlLaterDog } from "../../scripts/control-laterdog.ts";
import { readJsonLines } from "../testing/json-lines.ts";
import { readTapLabels } from "./tap-labels.ts";
import { readWakeRows } from "./wake-journal.ts";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function scripted(env: NodeJS.ProcessEnv = process.env) {
  const fixture = await launchVerificationServer(env, undefined, undefined, undefined, undefined, { scripted: true });
  const planPath = join(fixture.info.dataDir, "room-plan.json");
  const api = async (method: string, path: string, body?: unknown, status = 200): Promise<any> => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = await response.json();
    expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBe(status);
    return value;
  };
  const cli = (...args: string[]) => runControlLaterDog([...args, "--url", fixture.info.url]) as Promise<any>;
  const turns = (botId: string) => existsSync(`${planPath}.evidence.jsonl`)
    ? (readJsonLines(`${planPath}.evidence.jsonl`) as Array<{ botId: string }>).filter((turn) => turn.botId === botId).length : 0;
  const messages = async (threadId: string): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages;
  const dog = async (name: string) => {
    const { bot } = await cli("new-bot", "--name", name, "--section", "Operations");
    return { id: bot.id as string, thread: bot.activeTaskId as string };
  };
  const plan = (value: Record<string, unknown>) => writeFileSync(planPath, JSON.stringify(value));
  const runs = async (routineId: string): Promise<any[]> => (await api("GET", "/api/routines")).runs.filter((run: any) => run.routineId === routineId);
  const finished = async (routineId: string, count: number) => {
    await expect.poll(async () => (await runs(routineId)).filter((run) => run.finishedAt !== undefined).length, { timeout: 40_000, interval: 250 }).toBe(count);
    return (await runs(routineId)).sort((a, b) => b.createdAt - a.createdAt)[0];
  };
  const soon = () => ({ type: "once", at: Date.now() + 1_000 });
  return { fixture, api, cli, turns, messages, dog, plan, runs, finished, soon };
}

async function decisionService(chance: number) {
  const asked: any[] = [];
  const answer = { chance, after: Promise.resolve() };
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", async () => {
      asked.push(JSON.parse(body));
      await answer.after;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ answers: { answer: { type: "noul", noul: answer.chance } } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const hold = () => {
    let release = () => {};
    answer.after = new Promise<void>((resolve) => { release = resolve; });
    return (next: number) => { answer.chance = next; release(); };
  };
  return { asked, hold, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

describe("quiet wakes", () => {
  it("wakes as before with the switch off, and with it on runs no turn for a run with nothing new", async () => {
    const service = await decisionService(0.02);
    const { fixture, api, cli, turns, messages, dog, plan, finished, soon } = await scripted();
    try {
      await api("PUT", "/api/config", { decider: { baseUrl: service.url } });
      await api("PUT", "/api/config", { decider: { key: "fixture-key" } });
      const gated = () => service.asked.filter((body) => body.state?.job_name !== undefined);
      const bot = await dog("Digest");
      plan({ [bot.id]: { reply: "Here is the digest." } });
      const { routine } = await api("POST", "/api/routines", { name: "Chat digest", prompt: "Summarize new messages in this chat.", botId: bot.id, schedule: soon() }, 201);
      const again = async (count: number) => {
        await api("PATCH", `/api/routines/${routine.id}`, { schedule: soon(), enabled: true });
        return finished(routine.id, count);
      };
      await finished(routine.id, 1);
      expect(turns(bot.id)).toBe(1);

      expect((await again(2)).status).toBe("completed");
      expect(turns(bot.id)).toBe(2);
      expect(gated()).toHaveLength(0);

      await api("PUT", "/api/config", { features: { wakeGate: true } });
      const skipped = await again(3);
      expect(skipped.status).toBe("completed");
      expect(skipped.output).toBeUndefined();
      expect(turns(bot.id)).toBe(2);
      expect(gated()).toHaveLength(1);
      expect(gated()[0].state).toEqual({ job_name: "Chat digest", instructions: "Summarize new messages in this chat." });
      const card = (await messages(bot.thread)).find((message) => message.routineRun?.runId === skipped.id);
      expect(card.routineRun.summary).toBe("Nothing new since the last run, so the dog was not woken.");

      await cli("send", "--bot", bot.id, "--task", bot.thread, "--text", "Here is something new.");
      await cli("wait", "--bot", bot.id, "--task", bot.thread, "--timeout", "20");
      await again(4);
      expect(turns(bot.id)).toBe(4);
      await api("POST", `/api/routines/${routine.id}/run`, undefined, 201);
      await finished(routine.id, 5);
      expect(turns(bot.id)).toBe(5);
      expect(gated()).toHaveLength(1);

      await expect.poll(() => readWakeRows(fixture.info.dataDir).length, { timeout: 10_000 }).toBe(5);
      expect(readWakeRows(fixture.info.dataDir).map((row) => [row.source, row.verdict, row.rule, row.result])).toEqual([
        ["routine", "woke", "first-run", "something"],
        ["routine", "would-ask", "nothing-new-here", "something"],
        ["routine", "skipped", "nothing-to-check", undefined],
        ["routine", "woke", "something-new", "something"],
        ["routine", "woke", "person-asked", "something"],
      ]);
    } finally {
      await fixture.close();
      await service.close();
    }
  }, 150_000);

  it("starts nothing for a run cancelled while the decision is out, and keeps a message sent then from failing the run", async () => {
    const service = await decisionService(0.02);
    const { fixture, api, turns, dog, plan, runs, finished, soon } = await scripted();
    try {
      await api("PUT", "/api/config", { decider: { baseUrl: service.url } });
      await api("PUT", "/api/config", { decider: { key: "fixture-key" }, features: { wakeGate: true } });
      const gated = () => service.asked.filter((body) => body.state?.job_name !== undefined).length;
      const bot = await dog("Digest");
      plan({ [bot.id]: { reply: "Done." } });
      const { routine } = await api("POST", "/api/routines", { name: "Chat digest", prompt: "Summarize new messages in this chat.", botId: bot.id, schedule: soon() }, 201);
      await finished(routine.id, 1);
      const heldRun = async (count: number) => {
        const release = service.hold();
        await api("PATCH", `/api/routines/${routine.id}`, { schedule: soon(), enabled: true });
        await expect.poll(gated, { timeout: 20_000, interval: 25 }).toBe(count);
        return release;
      };

      let release = await heldRun(1);
      const running = (await runs(routine.id)).find((run) => run.status === "running");
      await api("POST", `/api/routine-runs/${running.id}/cancel`);
      release(0.9);
      await pause(2_000);
      expect(turns(bot.id)).toBe(1);

      await api("PATCH", `/api/routines/${routine.id}`, { schedule: soon(), enabled: true });
      await finished(routine.id, 3);
      expect(turns(bot.id)).toBe(2);

      release = await heldRun(2);
      await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.thread, text: "One more thing." }, 202);
      release(0.9);
      expect((await finished(routine.id, 4)).status).toBe("completed");
      await expect.poll(() => turns(bot.id), { timeout: 20_000 }).toBe(4);
    } finally {
      await fixture.close();
      await service.close();
    }
  }, 150_000);

  it("does not wake a teammate for a bare thank-you once the switch is on", async () => {
    const { fixture, api, turns, dog, plan, finished, soon } = await scripted();
    try {
      const lead = await dog("Lead");
      const helper = await dog("Helper");
      const thank = { steps: [{ arguments: { bot_ids: [helper.id], message: "Thanks!", reply: "none" } }], reply: "Sent." };
      plan({ [lead.id]: { turns: [thank, thank] }, [helper.id]: { turns: [{ reply: "Any time." }] } });
      const { routine } = await api("POST", "/api/routines", { name: "Thank", prompt: "Thank Helper.", botId: lead.id, schedule: soon() }, 201);
      await finished(routine.id, 1);
      await expect.poll(() => turns(helper.id), { timeout: 20_000 }).toBe(1);
      await expect.poll(() => readWakeRows(fixture.info.dataDir).filter((row) => row.source === "letter").map((row) => row.verdict), { timeout: 10_000 }).toEqual(["would-skip"]);

      await api("PUT", "/api/config", { features: { wakeGate: true } });
      await api("PATCH", `/api/routines/${routine.id}`, { schedule: soon(), enabled: true });
      await finished(routine.id, 2);
      await expect.poll(() => readWakeRows(fixture.info.dataDir).filter((row) => row.source === "letter").map((row) => row.verdict), { timeout: 20_000 }).toEqual(["would-skip", "skipped"]);
      await pause(1_500);
      expect(turns(helper.id)).toBe(1);
    } finally {
      await fixture.close();
    }
  }, 120_000);

  it("posts one morning note for a failed routine, keeps it open under a reply and takes Not now without a turn", async () => {
    const offset = 12 - new Date().getUTCHours();
    const zone = offset === 0 ? "UTC" : `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`;
    const { fixture, api, turns, messages, dog, plan, finished } = await scripted({ ...process.env, TZ: zone, LATERDOG_MORNING_CHECK_MS: "300" });
    try {
      const bot = await dog("Ops");
      plan({ [bot.id]: { turns: [{ fail: true }] } });
      const { routine } = await api("POST", "/api/routines", { name: "Nightly digest", prompt: "Digest.", botId: bot.id, enabled: true,
        schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } }, 201);
      await api("POST", `/api/routines/${routine.id}/run`, undefined, 201);
      expect((await finished(routine.id, 1)).status).toBe("failed");
      const hidden = await dog("Payroll");
      await api("PATCH", `/api/bots/${hidden.id}`, { visibility: { people: ["boss@example.test"] } });
      plan({ [hidden.id]: { turns: [{ fail: true }] } });
      const { routine: restricted } = await api("POST", "/api/routines", { name: "Salary run", prompt: "Pay.", botId: hidden.id, enabled: true,
        schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } }, 201);
      await api("POST", `/api/routines/${restricted.id}/run`, undefined, 201);
      expect((await finished(restricted.id, 1)).status).toBe("failed");
      const thread = (await api("GET", "/api/bots")).bots.flatMap((candidate: any) => candidate.tasks).map((task: any) => task.threadId as string);
      const notes = async () => (await Promise.all(thread.map(async (id: string) => (await messages(id)).filter((message) => message.card?.title === "Morning check").map((message) => ({ ...message, threadId: id }))))).flat();
      await pause(1_000);
      expect(await notes()).toEqual([]);

      await api("PUT", "/api/config", { features: { morningCheck: true } });
      await expect.poll(async () => (await notes()).length, { timeout: 10_000 }).toBe(1);
      await pause(1_000);
      const [note] = await notes();
      expect(await notes()).toHaveLength(1);
      expect(note.card.subtitle).toContain("The routine “Nightly digest” failed last time.");
      const owner = (await api("GET", "/api/bots")).bots.find((candidate: any) => candidate.tasks.some((task: any) => task.threadId === note.threadId));
      expect(note.card.subtitle).not.toContain("Salary run");
      await api("PATCH", `/api/bots/${owner.id}/cards/${note.id}`, { threadId: note.threadId, dismissed: true });
      expect(readTapLabels(fixture.info.dataDir)).toEqual([]);
      await api("PATCH", `/api/bots/${owner.id}/cards/${note.id}`, { threadId: note.threadId, dismissed: false });

      const before = turns(owner.id);
      await api("POST", `/api/bots/${owner.id}/messages`, { threadId: note.threadId, text: "why did it fail?" }, 202);
      await expect.poll(() => turns(owner.id), { timeout: 20_000 }).toBe(before + 1);
      await pause(1_500);
      expect((await messages(note.threadId)).find((message) => message.id === note.id).card.dismissed).toBe(false);
      const replied = turns(bot.id) + turns(owner.id);
      await api("PATCH", `/api/bots/${owner.id}/cards/${note.id}`, { threadId: note.threadId, answered: "Not now", dismissed: true });
      await pause(1_500);
      expect(turns(bot.id) + turns(owner.id)).toBe(replied);
      const after = await messages(note.threadId);
      expect(after.filter((message) => message.role === "user").map((message) => message.text)).toEqual(["why did it fail?"]);
      expect(after.find((message) => message.id === note.id).card).toMatchObject({ answered: "Not now", dismissed: true });
      expect(readTapLabels(fixture.info.dataDir)).toMatchObject([{ answer: "not-now", kind: "morning-check", threadId: note.threadId }]);
    } finally {
      await fixture.close();
    }
  }, 120_000);
});
