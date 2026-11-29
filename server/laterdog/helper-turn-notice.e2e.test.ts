import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog } from "../../scripts/control-laterdog.ts";
import { request } from "../../scripts/mcp-server.ts";

const STEPS = 95;

async function fixture(test: (f: any) => Promise<void>) {
  const out = mkdtempSync(join(tmpdir(), "helper-notice-"));
  const hookOutput = join(out, "hook-output.ndjson");
  const session = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_HOOKS: "1", FAKE_CLAUDE_HOOK_OUTPUT: hookOutput, FAKE_CLAUDE_ROOM_MS: "120000" }, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlLaterDog(args, { env: { LATERDOG_URL: session.info.url } }) as Promise<any>;
  const api = (path: string, body?: unknown, method = "POST") => request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url) as Promise<any>;
  try {
    const chief = (await cli("new-bot", "--name", "Clive", "--section", "Leadership")).bot;
    const lead = (await cli("new-bot", "--name", "Engineering lead", "--section", "Engineering")).bot;
    await api(`/api/bots/${chief.id}`, { chiefOfStaff: true, managedSections: ["Engineering"], acknowledgePeerScope: true }, "PATCH");
    const planPath = join(session.info.dataDir, "room-plan.json");
    const toolCalls = Array.from({ length: STEPS }, (_, i) => ({ tool: "list_bots", arguments: {}, toolUseId: `tu-${i + 1}` }));
    const steps: Record<string, any> = {
      [chief.id]: { steps: [{ arguments: { bot_ids: [lead.id], message: "Work through the whole list" } }], reply: "Assigned", resumeReply: "All done" },
      [lead.id]: { steps: toolCalls, reply: "Finished the list" },
    };
    writeFileSync(planPath, JSON.stringify(steps));
    const hooks = (): string[] => (existsSync(hookOutput) ? readFileSync(hookOutput, "utf8").trim().split("\n").filter(Boolean) : []).map((line) => JSON.parse(line).hook as string);
    const notices = (): string[] => hooks().filter((text) => /partly done/.test(text));
    await test({ cli, api, chief, lead, notices, hooks });
  } finally { await session.close(); }
}

it("a helper asked by a teammate works through all 95 calls and is never told to stop or report partly done", () => fixture(async (f) => {
  await f.cli("send", "--bot", f.chief.id, "--task", f.chief.activeTaskId, "--text", "Please have Engineering work through the whole list.");
  expect((await f.cli("wait", "--bot", f.chief.id, "--task", f.chief.activeTaskId, "--timeout", "90")).status).toBe("settled");
  expect(f.hooks()).toHaveLength(STEPS);
  expect(f.notices()).toEqual([]);
}), 150_000);
