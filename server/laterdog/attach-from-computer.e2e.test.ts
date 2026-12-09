import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog } from "../../scripts/control-laterdog.ts";
import { request } from "../../scripts/mcp-server.ts";
import { postAndWait } from "../drivers/agents-client.ts";
import { startFakeComputers } from "../testing/fake-computers.ts";
import { agentsToken } from "../testing/comms-token.ts";

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const MINUTE = 60_000;

it("a dog attaches a file it made on its cloud computer by that computer's own path", async () => {
  const root = mkdtempSync(join(tmpdir(), "attach-computer-"));
  const fake = await startFakeComputers(root);
  const session = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_ROOM_MS: "600000" }, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlLaterDog(args, { env: { LATERDOG_URL: session.info.url } }) as Promise<any>;
  const api = (path: string) => request(path, {}, session.info.url) as Promise<any>;
  const gate = join(root, "release");
  try {
    const keyFile = join(root, "key");
    writeFileSync(keyFile, "ldc_attachtestkey12345\n");
    writeFileSync(join(session.info.dataDir, "computers.json"), JSON.stringify({ api: fake.url, keyFile }));
    const bot = (await cli("new-bot", "--name", "Voicer")).bot;
    writeFileSync(join(session.info.dataDir, "room-plan.json"), JSON.stringify({ [bot.id]: { steps: [], gateFile: gate, reply: "sent" } }));
    await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", "make the voicemail and send it");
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
    const post = (path: string, body: Record<string, unknown>) => postAndWait(`${harness!.url}${path}`, harness!.token, JSON.stringify(body), 2 * MINUTE);

    const started = await post("/api/internal/computer-run", { command: "true" });
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    mkdirSync(join(fake.remote, "tmp/vd/out"), { recursive: true });
    writeFileSync(join(fake.remote, "tmp/vd/out/A xAI HELOC Maria.mp3"), "ID3-maria-voicemail");

    const attached = await post("/api/internal/attach-file", { path: "/tmp/vd/out/A xAI HELOC Maria.mp3" });
    expect(attached.status, JSON.stringify(attached.body)).toBe(200);
    expect(attached.body).toMatchObject({ ok: true, name: "A xAI HELOC Maria.mp3", bytes: "ID3-maria-voicemail".length });

    const dump = await api(`/api/threads/${bot.activeTaskId}/export?format=json`);
    const files = (dump.messages as Array<{ attachments?: Array<{ kind: string; name?: string; mime: string }> }>).flatMap((message) => message.attachments ?? []);
    expect(files).toEqual([expect.objectContaining({ kind: "file", name: "A xAI HELOC Maria.mp3", mime: "audio/mpeg" })]);
    const posted = (dump.messages as Array<{ turnId?: string; attachments?: unknown[] }>).find((message) => message.attachments?.length);
    expect(posted?.turnId, "a file the turn posted belongs to that turn, so its finished ping can name it").toEqual(expect.any(String));

    const missing = await post("/api/internal/attach-file", { path: "/tmp/vd/out/none.mp3" });
    expect(missing.status).toBe(404);
    expect(String(missing.body.error)).toContain("in your folders or on your cloud computer");
    expect(String(missing.body.error)).not.toContain("/home/cua");
  } finally {
    writeFileSync(gate, "go");
    await session.close();
    await fake.close();
  }
}, 240_000);
