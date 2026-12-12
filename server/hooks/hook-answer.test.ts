import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeHookSettings } from "../drivers/claude.ts";
import { answerHook, HOOK_SEND_MAX_BYTES, hookBody, laterdogHookTarget, sizedBytes } from "./hook-answer.ts";

const tokenFile = join(mkdtempSync(join(tmpdir(), "hook-answer-")), "token");
writeFileSync(tokenFile, "secret-token\n");

function hookCommand(): string {
  const settings = claudeHookSettings("/app/server/hooks/laterdog-hook.js", { guardShell: true, target: { url: "http://127.0.0.1:8799", tokenFile: "/data/it's/token" } });
  return ((settings.PostToolUse as Array<{ hooks: Array<{ command: string }> }>)[0]!.hooks[0]!.command);
}

describe("in-process later.dog hook", () => {
  it("recognises the later.dog hook command and nothing else", () => {
    expect(laterdogHookTarget(hookCommand())).toEqual({ url: "http://127.0.0.1:8799", tokenFile: "/data/it's/token" });
    expect(laterdogHookTarget("'/usr/bin/node' '/x/other-hook.js' 'http://127.0.0.1:1' '/t'")).toBeNull();
    expect(laterdogHookTarget("'/usr/bin/node' '/x/hooks/laterdog-hook.js' 'http://example.com' '/t'")).toBeNull();
    expect(laterdogHookTarget("node /x/hooks/laterdog-hook.js http://127.0.0.1:1 /t; rm -rf /")).toBeNull();
    expect(laterdogHookTarget("echo $(id)")).toBeNull();
  });

  it("answers like the helper: hook output, context for session events, nothing, or unavailable", async () => {
    const replies: unknown[] = [];
    const fetchReply = (body: unknown, status = 200) => (async (url: string, init: RequestInit) => {
      replies.push({ url, auth: (init.headers as Record<string, string>).authorization, body: JSON.parse(String(init.body)) });
      return Response.json(body, { status });
    }) as typeof fetch;
    const base = { url: "http://127.0.0.1:8799", tokenFile };
    const pre = { hook_event_name: "PreToolUse", tool_name: "Bash" };
    expect(await answerHook({ ...base, payload: pre, fetch: fetchReply({ hookSpecificOutput: { permissionDecision: "allow" } }) }))
      .toEqual({ stdout: JSON.stringify({ hookSpecificOutput: { permissionDecision: "allow" } }), code: 0 });
    expect(replies[0]).toEqual({ url: "http://127.0.0.1:8799/api/internal/hook", auth: "Bearer secret-token", body: { event: "PreToolUse", payload: pre } });
    expect(await answerHook({ ...base, payload: { hook_event_name: "SessionStart" }, fetch: fetchReply({ context: "notes" }) })).toEqual({ stdout: "notes", code: 0 });
    expect(await answerHook({ ...base, payload: { hook_event_name: "Stop" }, fetch: fetchReply({ context: "notes" }) })).toEqual({ stdout: "", code: 0 });
    expect(await answerHook({ ...base, payload: { hook_event_name: "Stop" }, fetch: fetchReply({ ok: true }) })).toEqual({ stdout: "", code: 0 });
    expect(await answerHook({ ...base, payload: { hook_event_name: "Stop" }, requireReply: true, fetch: fetchReply({}, 500) })).toEqual({ stdout: "", code: 2 });
    expect(await answerHook({ ...base, payload: "not an object", requireReply: true })).toEqual({ stdout: "", code: 2 });
    expect(await answerHook({ ...base, tokenFile: "/nonexistent", payload: pre })).toEqual({ stdout: "", code: 0 });
  });

  it("passes on an end of the turn only after a tool has run", async () => {
    const reply = { continue: false, stopReason: "helper has it", hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "end now" } };
    const fetchReply = (async () => Response.json(reply)) as unknown as typeof fetch;
    const base = { url: "http://127.0.0.1:8799", tokenFile, fetch: fetchReply };
    expect(JSON.parse((await answerHook({ ...base, payload: { hook_event_name: "PostToolUse", tool_name: "Agent" } })).stdout))
      .toEqual({ continue: false, stopReason: "helper has it", hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "end now" } });
    expect(JSON.parse((await answerHook({ ...base, payload: { hook_event_name: "PreToolUse", tool_name: "Agent" } })).stdout))
      .toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "end now" } });
  });

  it("sends a file write too big to forward whole with its long texts replaced by their sizes", async () => {
    const content = "é".repeat(1024 * 1024);
    const write = { hook_event_name: "PreToolUse", tool_name: "Write", cwd: "/w", tool_input: { file_path: "/w/big.txt", content } };
    const body = hookBody("PreToolUse", write)!;
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(HOOK_SEND_MAX_BYTES);
    expect(JSON.parse(body)).toEqual({ event: "PreToolUse", payload: { ...write, tool_input: { file_path: "/w/big.txt", content: { laterdogBytes: 2 * 1024 * 1024 } } } });
    const edits = { hook_event_name: "PreToolUse", tool_name: "MultiEdit", tool_input: { file_path: "/w/a", edits: [{ old_string: "a", new_string: "b".repeat(1_000_000) }] } };
    expect(JSON.parse(hookBody("PreToolUse", edits)!).payload.tool_input.edits[0]).toEqual({ old_string: "a", new_string: { laterdogBytes: 1_000_000 } });
    const small = { hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: "/w/a", content: "x".repeat(10_000) } };
    expect(JSON.parse(hookBody("PreToolUse", small)!)).toEqual({ event: "PreToolUse", payload: small });

    const sent: unknown[] = [];
    const deny = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no room" };
    const fetchDeny = (async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return Response.json({ ok: true, hookSpecificOutput: deny }); }) as typeof fetch;
    expect(await answerHook({ url: "http://127.0.0.1:8799", tokenFile, payload: write, fetch: fetchDeny })).toEqual({ stdout: JSON.stringify({ hookSpecificOutput: deny }), code: 0 });
    expect(sizedBytes((sent[0] as { payload: { tool_input: { content: unknown } } }).payload.tool_input.content)).toBe(2 * 1024 * 1024);
  });

  it("still gives up on oversized input it cannot size: other tools, other events, and shell commands", async () => {
    const huge = "x".repeat(1024 * 1024);
    expect(hookBody("PostToolUse", { hook_event_name: "PostToolUse", tool_name: "Write", tool_response: huge })).toBeNull();
    expect(hookBody("PreToolUse", { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: huge } })).toBeNull();
    expect(hookBody("PreToolUse", { hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: "/w/a", content: "x", padding: Array.from({ length: 300_000 }, () => "abcd") } })).toBeNull();
    let asked = 0;
    const fetchAny = (async () => { asked += 1; return Response.json({ ok: true }); }) as unknown as typeof fetch;
    expect(await answerHook({ url: "http://127.0.0.1:8799", tokenFile, requireReply: true, payload: { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: huge } }, fetch: fetchAny })).toEqual({ stdout: "", code: 2 });
    expect(asked).toBe(0);
    expect(sizedBytes({ laterdogBytes: -1 })).toBeNull();
    expect(sizedBytes("text")).toBeNull();
  });
});
