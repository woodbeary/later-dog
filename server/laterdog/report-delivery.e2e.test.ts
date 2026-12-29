import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog } from "../../scripts/control-laterdog.ts";
import { request } from "../../scripts/mcp-server.ts";
import { readJsonLines } from "../testing/json-lines.ts";

it("sends a task's result again when the turn that should pass it on fails", async () => {
  const session = await launchVerificationServer({ ...process.env }, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlLaterDog(args, { env: { LATERDOG_URL: session.info.url } }) as Promise<any>;
  const api = (path: string) => request(path, {}, session.info.url) as Promise<any>;
  try {
    const olive = (await cli("new-bot", "--name", "Olive")).bot;
    const planPath = join(session.info.dataDir, "room-plan.json");
    const reportTurn = (outcome: object) => writeFileSync(planPath, JSON.stringify({
      [olive.id]: {
        steps: [{ tool: "start_tasks", arguments: { tasks: [{ title: "Flights", instruction: "TASK-FLIGHTS Find flights to Tokyo." }] } }],
        reply: "I started a task for the flights.",
        when: [
          { includes: "TASK-FLIGHTS", reply: "Three flights found." },
          { includes: "Pass the result on to the person", ...outcome },
        ],
      },
    }));
    reportTurn({ fail: true });
    await cli("send", "--bot", olive.id, "--task", olive.activeTaskId, "--text", "Find me flights to Tokyo.");

    const reports = () => readJsonLines(`${planPath}.evidence.jsonl`)
      .filter((turn: any) => turn.threadId === olive.activeTaskId && JSON.stringify(turn.prompt).includes("Three flights found."));
    await expect.poll(() => reports().length, { timeout: 45_000 }).toBe(1);
    reportTurn({ reply: "PASSED-ON Three flights." });

    const main = async () => (await api(`/api/threads/${olive.activeTaskId}/messages`)).messages;
    await expect.poll(async () => (await main()).findLast((message: any) => message.role === "bot" && message.kind === "text")?.text, { timeout: 100_000, interval: 1_000 })
      .toBe("PASSED-ON Three flights.");
    expect(reports()).toHaveLength(2);
    expect((await main()).filter((message: any) => message.kind === "activity" && /came back, passing/.test(message.tool?.name ?? ""))).toHaveLength(1);
  } finally {
    await session.close();
  }
}, 180_000);
