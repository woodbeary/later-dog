import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog, verificationServerEnvironment } from "../../scripts/control-laterdog.ts";
import type { WireMessage } from "../../shared/wire.ts";
import { waitForExit } from "../testing/cleanup.ts";

const TYPED = ["plum velvet armchair", "leave it with the neighbour"];
const page = [
  "Page: Sign in (https://shop.example/account/login?next=%2Fcart)",
  'link "Help" [e1]',
  'button "Sign in" [e2]',
  'button "Add to cart" [e3]',
  `button "Search for ${TYPED[0]}" [e4]`,
].join("\n");
const said = (text: string) => [{ type: "text", text }];
const call = (name: string, input: Record<string, unknown>, output = "done", ok = true) => ({ name: `mcp__computer__${name}`, input, output: said(output), ok });
const calls = [
  call("open_url", { url: "https://www.docs.example/guides/private-path?token=query-value" }),
  call("page_open", { url: "https://shop.example/account/login?next=%2Fcart" }, page),
  call("page_click", { ref: "e2" }, "Clicked e2."),
  call("page_click", { ref: "e3" }, "Clicked e3."),
  call("page_click", { ref: "e4" }, "Clicked e4."),
  call("page_click", { ref: "e1" }, "e1 is covered at that point. Nothing was pressed.", false),
  call("type_text", { text: TYPED[0] }),
  call("page_fill", { ref: "e5", text: TYPED[1] }, "Filled e5."),
  call("key_press", { key: "Return" }),
  call("fill_secure_field", { form_id: "form-1", field_id: "password", x: 10, y: 20 }),
];
const expected = { sites: ["docs.example", "shop.example"], controls: ["Sign in", "Add to cart"], clicks: 3, keys: 1, typing: 2, secureFills: 1 };

it("records what a turn did on screen only with the switch on, and keeps it across a restart", async () => {
  const environment = { ...process.env, FAKE_CLAUDE_TOOL_CALLS: JSON.stringify(calls) };
  const fixture = await launchVerificationServer(environment);
  const { url, dataDir, logPath } = fixture.info;
  let restarted: ChildProcess | undefined;
  const control = async (...args: string[]) => await runControlLaterDog([...args, "--url", url]) as any;
  const messages = async (threadId: string) => {
    const response = await fetch(`${url}/api/threads/${threadId}/messages?limit=200`);
    expect(response.ok).toBe(true);
    return (await response.json() as { messages: WireMessage[] }).messages;
  };
  const turn = async (botId: string, threadId: string, text: string) => {
    await control("send", "--bot", botId, "--text", text);
    expect((await control("wait", "--bot", botId, "--timeout", "30")).status).toBe("settled");
    return (await messages(threadId)).findLast((message) => message.role === "bot" && message.kind === "text" && message.turnTerminal)!;
  };
  try {
    const bot = (await control("new-bot", "--name", "Screen keeper")).bot;
    const off = await turn(bot.id, bot.activeTaskId, "Look around the shop");
    expect(off.turnSucceeded).toBe(true);
    expect(off).not.toHaveProperty("results");
    expect((await messages(bot.activeTaskId)).filter((message) => message.tool?.itemId)).toHaveLength(calls.length);

    const saved = await fetch(`${url}/api/config`, {
      method: "PATCH", headers: { "content-type": "application/json", origin: url },
      body: JSON.stringify({ features: { screenRecord: true } }),
    });
    expect(saved.status).toBe(200);
    const on = await turn(bot.id, bot.activeTaskId, "Look around the shop again");
    expect(on.results).toEqual({ screen: expected });
    const kept = JSON.stringify(on.results);
    for (const secret of [...TYPED, "private-path", "query-value", "account/login", "next="]) expect(kept).not.toContain(secret);

    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const log = openSync(logPath, "a", 0o600);
    restarted = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      env: verificationServerEnvironment(environment, dataDir, Number(new URL(url).port)),
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => (await fetch(`${url}/api/health`).catch(() => null))?.ok ?? false, { timeout: 30_000 }).toBe(true);
    const after = await messages(bot.activeTaskId);
    expect(after.find((message) => message.id === on.id)?.results).toEqual({ screen: expected });
    expect(after.find((message) => message.id === off.id)).not.toHaveProperty("results");
  } finally {
    await waitForExit(restarted, { signal: "SIGTERM" });
    await fixture.close();
  }
}, 120_000);
