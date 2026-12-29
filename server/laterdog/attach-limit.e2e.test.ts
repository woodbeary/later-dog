import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog } from "../../scripts/control-laterdog.ts";
import { request } from "../../scripts/mcp-server.ts";
import { postAndWait } from "../drivers/agents-client.ts";
import { agentsToken } from "../testing/comms-token.ts";

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const MINUTE = 60_000;

it("a long turn that used up its attachments can send again once the person writes", async () => {
  const root = mkdtempSync(join(tmpdir(), "attach-limit-"));
  const session = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_ROOM_MS: "600000" }, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlLaterDog(args, { env: { LATERDOG_URL: session.info.url } }) as Promise<any>;
  const api = (path: string) => request(path, {}, session.info.url) as Promise<any>;
  const gate = join(root, "release");
  try {
    const bot = (await cli("new-bot", "--name", "Cutter")).bot;
    writeFileSync(join(session.info.dataDir, "room-plan.json"), JSON.stringify({ [bot.id]: { steps: [], gateFile: gate, reply: "sent" } }));
    await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", "send me every cut");
    let harness: { url: string; token: string } | undefined;
    for (let i = 0; i < 300 && !harness; i += 1) {
      await sleep(200);
      try {
        const dump = JSON.parse(readFileSync(session.fixtureDumpPath, "utf8"));
        const server = Object.values(dump.mcpConfig?.mcpServers ?? {}).find((entry: any) => agentsToken(entry)) as any;
        if (server) harness = { url: server.env.LATERDOG_HARNESS_URL, token: agentsToken(server) };
      } catch {}
    }
    expect(harness).toBeTruthy();
    const workspace = join(session.info.dataDir, "workspaces", bot.id);
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "cut.mp4"), "fake-video");
    const attach = () => postAndWait(`${harness!.url}/api/internal/attach-file`, harness!.token, JSON.stringify({ path: join(workspace, "cut.mp4") }), MINUTE);

    for (let i = 0; i < 10; i += 1) expect((await attach()).status).toBe(200);
    const refused = await attach();
    expect(refused.status).toBe(429);
    expect(String(refused.body.error)).toContain("since the person last wrote");

    await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", "post the last one too");
    const written = async () => ((await api(`/api/threads/${bot.activeTaskId}/export?format=json`)).messages as Array<{ role: string; text?: string; steered?: boolean }>)
      .find((message) => message.role === "user" && message.text === "post the last one too");
    await expect.poll(written, { timeout: MINUTE }).toBeTruthy();
    expect((await written())?.steered, "the running turn took the message").toBe(true);

    const again = await attach();
    expect(again.status, JSON.stringify(again.body)).toBe(200);
  } finally {
    writeFileSync(gate, "go");
    await session.close();
  }
}, 240_000);
