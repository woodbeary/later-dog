import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog } from "../../scripts/control-laterdog.ts";

it("delivers an FYI into the receiving dog's next turn without starting one, and nothing comes back to the sender", async () => {
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir } = fixture.info;
  const planPath = join(dataDir, "room-plan.json");
  const turns = (): any[] => existsSync(`${planPath}.evidence.jsonl`)
    ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${url}${path}`, { method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000) });
    const result = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(200);
    return result;
  };
  const cli = (...args: string[]) => runControlLaterDog([...args, "--url", url]) as Promise<any>;
  try {
    const pip = (await cli("new-bot", "--name", "Pip", "--section", "Operations")).bot;
    const quill = (await cli("new-bot", "--name", "Quill", "--section", "Operations")).bot;
    writeFileSync(planPath, JSON.stringify({
      [pip.id]: { reply: "Told Quill.", steps: [
        { tool: "coordinate_bots", arguments: { bot_ids: [quill.id], message: "FIELD_NAMES_FYI: the fields are limitsHit and restingUntil.", fyi: true } },
      ] },
      [quill.id]: { reply: "Quill answered the person." },
    }));
    const quillTurns = () => turns().filter((turn) => turn.botId === quill.id);
    const told = (turn: any) => JSON.stringify(turn.prompt);

    await cli("send", "--bot", pip.id, "--task", pip.activeTaskId, "--text", "Let Quill know the field names.");
    expect((await cli("wait", "--bot", pip.id, "--task", pip.activeTaskId, "--timeout", "60")).status).toBe("settled");
    const pipTurn = turns().find((turn) => turn.botId === pip.id)!;
    const result = pipTurn.evidence.find((entry: any) => entry.step).response.result;
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result)).toContain("Sent as an FYI");

    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(quillTurns()).toHaveLength(0);
    expect(turns().filter((turn) => turn.botId === pip.id)).toHaveLength(1);
    const quillRows = (await api("GET", `/api/threads/${quill.activeTaskId}/messages?limit=50`)).messages;
    expect(quillRows.filter((m: any) => m.fyi)).toEqual([expect.objectContaining({ role: "bot", kind: "activity",
      from: expect.objectContaining({ botId: pip.id, name: "Pip" }), fyi: { text: "FIELD_NAMES_FYI: the fields are limitsHit and restingUntil." } })]);
    const pipRows = (await api("GET", `/api/threads/${pip.activeTaskId}/messages?limit=50`)).messages;
    expect(pipRows.filter((m: any) => m.fyi).map((m: any) => m.tool.name)).toEqual(["FYI to Quill"]);

    await cli("send", "--bot", quill.id, "--task", quill.activeTaskId, "--text", "What's new?");
    expect((await cli("wait", "--bot", quill.id, "--task", quill.activeTaskId, "--timeout", "60")).status).toBe("settled");
    expect(quillTurns()).toHaveLength(1);
    expect(told(quillTurns()[0])).toContain("FIELD_NAMES_FYI: the fields are limitsHit and restingUntil.");
    expect(told(quillTurns()[0])).toContain("the teammate is not waiting for an answer");

    await cli("send", "--bot", quill.id, "--task", quill.activeTaskId, "--text", "And now?");
    expect((await cli("wait", "--bot", quill.id, "--task", quill.activeTaskId, "--timeout", "60")).status).toBe("settled");
    expect(told(quillTurns()[1])).not.toContain("FIELD_NAMES_FYI");
    expect(turns().filter((turn) => turn.botId === pip.id)).toHaveLength(1);
  } finally {
    await fixture.close();
  }
}, 150_000);
