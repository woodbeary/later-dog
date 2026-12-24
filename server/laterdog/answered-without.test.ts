import { describe, expect, it } from "vitest";

import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import type { WireMessage } from "../../shared/wire.ts";
import { COMPUTER_NOT_READY, createAnsweredWithout, missingServer } from "./answered-without.ts";
import { ClaudeNativeActivity } from "./claude-native-activity.ts";

const base = { eventId: "e1", threadId: "t1", turnId: "turn-1", provider: "claude", createdAt: "2026-01-01T00:00:00.000Z" };
const notice = (message: string): RuntimeEvent => ({ ...base, type: "runtime.notice", message }) as RuntimeEvent;
const completed = (ok = true, turnId = "turn-1"): RuntimeEvent => ({ ...base, turnId, type: "turn.completed", ok }) as RuntimeEvent;

function claudeEvents(init: Record<string, unknown>): RuntimeEvent[] {
  const events: RuntimeEvent[] = [];
  const activity = new ClaudeNativeActivity((observation) => events.push({ ...base, type: "native.observed", observation } as RuntimeEvent));
  activity.beginTurn();
  activity.receive({ type: "system", subtype: "init", uuid: "init-1", session_id: "s1", ...init });
  return events;
}

function harness(enabled = true) {
  const path: WireMessage[] = [{ id: "m1", role: "bot", kind: "text", text: "Here it is.", turnId: "turn-1", at: 1 }];
  const posted: string[] = [];
  const collector = createAnsweredWithout({
    enabled: () => enabled,
    path: () => path,
    post: (_threadId, line) => {
      posted.push(line);
      path.push({ id: `p${posted.length}`, role: "bot", kind: "activity", tool: { name: line, ok: true }, at: 2 });
    },
  });
  return { collector, posted, path };
}

describe("the parts a reply was made without", () => {
  it("reads the lines Claude's activity writes for tool servers that failed or need a sign-in", () => {
    const events = claudeEvents({
      mcp_servers: [
        { name: "notes", status: "failed" },
        { name: "mail", status: "needs-auth" },
        { name: "agents", status: "connected" },
        { name: "slow", status: "pending" },
      ],
      mcp_server_errors: [{ name: "computer", error: "spawn failed" }],
    });
    expect(events.map(missingServer).filter(Boolean)).toEqual([
      "computer tools (did not load)",
      "notes (did not load)",
      "mail (sign-in needed)",
    ]);
  });

  it("goes by the shape of the line, whichever engine wrote it", () => {
    expect(missingServer(notice("MCP server github: failed"))).toBe("github (did not load)");
    expect(missingServer(notice("MCP server github: connected"))).toBeNull();
    expect(missingServer(notice("The MCP server github: failed yesterday"))).toBeNull();
    expect(missingServer(notice("Runtime notice"))).toBeNull();
  });

  it("posts one line after the reply and never says the same cause twice in a chat", () => {
    const { collector, posted, path } = harness();
    collector.dispatching("t1", true);
    collector.observe(notice("MCP server notes: failed"));
    collector.observe(notice("MCP server notes: failed"));
    collector.observe(completed());
    expect(posted).toEqual([`notice: Answered without ${COMPUTER_NOT_READY}, notes (did not load).`]);

    path.push({ id: "m2", role: "bot", kind: "text", text: "Again.", turnId: "turn-2", at: 3 });
    collector.dispatching("t1", true);
    collector.observe(notice("MCP server notes: failed"));
    collector.observe(completed(true, "turn-2"));
    expect(posted).toHaveLength(1);

    collector.observe(notice("MCP server notes: needs-auth"));
    collector.observe(completed(true, "turn-2"));
    expect(posted[1]).toBe("notice: Answered without notes (sign-in needed).");
  });

  it("says nothing when switched off, when the turn failed or when there was no reply", () => {
    const off = harness(false);
    off.collector.observe(notice("MCP server notes: failed"));
    off.collector.observe(completed());
    const failed = harness();
    failed.collector.observe(notice("MCP server notes: failed"));
    failed.collector.observe(completed(false));
    const silent = harness();
    silent.collector.observe(notice("MCP server notes: failed"));
    silent.collector.observe(completed(true, "turn-9"));
    expect([...off.posted, ...failed.posted, ...silent.posted]).toEqual([]);
  });

  it("forgets what an earlier turn missed when the next one starts", () => {
    const { collector, posted } = harness();
    collector.observe(notice("MCP server notes: failed"));
    collector.dispatching("t1", false);
    collector.observe(completed());
    expect(posted).toEqual([]);
  });
});
