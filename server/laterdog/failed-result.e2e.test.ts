import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog } from "../../scripts/control-laterdog.ts";
import { fixtureApi } from "../../scripts/testing/preview-fixture.ts";

it.each([
  { shape: "result text", result: "Fixture refused this request", line: "error: Fixture refused this request" },
  { shape: "no error text", result: undefined, line: "error: Quiet dog stopped before it finished." },
])("records a visible failure in the existing chat for an error result with $shape", async ({ result, line }) => {
  const fixture = await launchVerificationServer({
    FAKE_CLAUDE_MODE: "error-result",
    FAKE_CLAUDE_ERROR_FRAME: JSON.stringify({
      type: "result", subtype: "error_during_execution", is_error: true, stop_reason: null,
      ...(result === undefined ? {} : { result }),
    }),
  });
  try {
    const control = (...args: string[]) => runControlLaterDog([...args, "--url", fixture.info.url]) as Promise<any>;
    const api = fixtureApi(fixture.info.url, { headers: { origin: fixture.info.url } });
    const { bot } = await control("new-bot", "--name", "Quiet dog");
    const threadId = bot.activeTaskId as string;
    const rows = async (): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages;
    const send = (text: string) => control("send", "--bot", bot.id, "--task", threadId, "--text", text);
    const failed = (messages: any[]) => messages.filter((row) => row.tool?.ok === false && row.tool.name === line);
    const initialReplies = (await rows()).filter((row) => row.role === "bot" && row.kind === "text");
    await send("Keep this earlier question in the chat.");
    await expect.poll(async () => failed(await rows()).length, { timeout: 30_000 }).toBeGreaterThan(0);
    const before = await rows();
    const count = failed(before).length;
    await control("wait", "--bot", bot.id, "--task", threadId, "--timeout", "30");
    await send("Please answer in this same chat.");
    await expect.poll(async () => failed(await rows()).length, { timeout: 30_000 }).toBe(count + 1);
    const after = await rows();
    expect(before.every((row) => after.some((later) => later.id === row.id))).toBe(true);
    expect(after.filter((row) => row.role === "user").map((row) => row.text)).toEqual([
      "Keep this earlier question in the chat.", "Please answer in this same chat.",
    ]);
    expect(after.filter((row) => row.role === "bot" && row.kind === "text")).toEqual(initialReplies);
  } finally {
    await fixture.close();
  }
}, 90_000);
