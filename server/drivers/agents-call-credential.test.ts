import { describe, expect, it } from "vitest";
import { callTool, type ToolCallContext } from "./agents-call.ts";

function context(reply: Record<string, unknown>): ToolCallContext {
  return {
    botId: "dog-b",
    threadId: "chat-b",
    sharedComputers: false,
    client: {
      api: async () => reply,
      apiResponse: async () => ({ ok: true, status: 200, body: reply }),
    } as unknown as ToolCallContext["client"],
  };
}

describe("request_credential when another dog already asked", () => {
  it("says the person was not asked again instead of telling the dog a card is waiting", async () => {
    const result = await callTool("request_credential", { credential_id: "xaiApiKey" }, context({ sharedWith: "Painter", label: "xAI API key" }));
    expect(result.isError).toBeUndefined();
    expect(result.text).toBe("xAI API key is already asked for on a card in Painter's chat, so the person was not asked again. Carry on with work that does not need it, or end this turn; later.dog wakes you here when it is saved or declined. Never ask for it in chat.");
  });

  it("still describes the new card when it is the first ask", async () => {
    const result = await callTool("request_credential", { credential_id: "xaiApiKey" }, context({ messageId: "card-a", label: "xAI API key" }));
    expect(result.text).toMatch(/^A secure xAI API key request is ready\./);
  });
});
