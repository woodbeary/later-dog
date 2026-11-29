import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harnessMcpSession } from "./harness-mcp-session.ts";

describe("harness tool session", () => {
  it("reads the turn's token from its file on every call, so a warm engine uses each turn's own token", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "tool-token-")), "computer.tool-token");
    const tokens: string[] = [];
    const session = harnessMcpSession({ LATERDOG_HARNESS_URL: "http://127.0.0.1:9", LATERDOG_MCP_TOKEN_FILE: file }, "computer", () => {},
      async (_frame, connection) => { tokens.push(connection.token); return undefined; });
    const call = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    writeFileSync(file, "turn-one");
    session.line(call);
    writeFileSync(file, "turn-two\n");
    session.line(call);
    await new Promise((resolve) => setImmediate(resolve));
    expect(tokens).toEqual(["turn-one", "turn-two"]);
  });
});
