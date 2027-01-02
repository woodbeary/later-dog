import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { createHarnessClient } from "./agents-client.ts";
import { MEMORY_MAX_LINES, readMemoryFile, readMemoryTopic, updateMemory, writeMemoryFile } from "../workspace.ts";
import { callTool, macCommand, TOOL_USE_ID_META, withToolUseId, type ToolCallContext } from "./agents-call.ts";

function context(overrides: Partial<ToolCallContext> = {}): ToolCallContext {
  return {
    botId: "bot-voice",
    threadId: "thread-voice",
    sharedComputers: false,
    client: {
      api: async () => ({}),
      apiResponse: async () => ({ ok: true, status: 200, body: {} }),
    },
    ...overrides,
  };
}

describe("send_voice_note", () => {
  it("refuses a missing or blank note with the shape a retry needs", async () => {
    for (const args of [{}, { text: "" }, { text: "   " }]) {
      const result = await callTool("send_voice_note", args, context());
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(result.text).toContain("send_voice_note needs text");
    }
  });

  it("refuses a note over 1000 characters and reports the length", async () => {
    const result = await callTool("send_voice_note", { text: "a".repeat(1001) }, context());
    expect(result.isError).toBe(true);
    expect(result.text).toContain("1000 characters");
    expect(result.text).toContain("1001");
  });

  it("posts the trimmed verbatim note to the harness route", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const result = await callTool("send_voice_note", { text: "  Ship it.  " }, context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return {};
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    }));
    expect(result.isError).toBeFalsy();
    expect(result.text).toContain("Voice note recorded");
    expect(calls).toEqual([
      { path: "/api/internal/voice-note", body: { fromBotId: "bot-voice", fromThreadId: "thread-voice", text: "Ship it." } },
    ]);
  });

  it("surfaces missing voice setup as a tool error, never a thrown turn", async () => {
    const result = await callTool("send_voice_note", { text: "Hello" }, context({
      client: {
        api: async () => { throw new Error("Pick a voice in the agent profile."); },
        apiResponse: async () => ({ ok: false, status: 409, body: { error: "Pick a voice in the agent profile." } }),
      },
    }));
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Pick a voice in the agent profile.");
  });
});

describe("set_plan", () => {
  it("posts the whole list with the engine's tool-use id and passes the home's line back", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const items = [{ text: "Fix the login", status: "in_progress" }];
    const result = await callTool("set_plan", { items }, withToolUseId(context({
      client: {
        api: async () => ({}),
        apiResponse: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return { ok: true, status: 200, body: { text: "Plan recorded." } };
        },
      },
    }), { [TOOL_USE_ID_META]: "toolu_1" }));
    expect(result).toEqual({ text: "Plan recorded." });
    expect(calls).toEqual([{ path: "/api/internal/plan", body: { fromBotId: "bot-voice", fromThreadId: "thread-voice", items, toolUseId: "toolu_1" } }]);
  });

  it("reports a refused list as a tool error and ignores missing metadata", async () => {
    const refused = await callTool("set_plan", { items: "x" }, withToolUseId(context({
      client: { api: async () => ({}), apiResponse: async () => ({ ok: false, status: 400, body: { error: "set_plan needs items." } }) },
    }), undefined));
    expect(refused).toEqual({ text: "set_plan needs items.", isError: true });
  });
});

describe("run_on_computer on the Mac", () => {
  it("maps a command and a check-back onto the lent Mac's command actions", () => {
    expect(macCommand({ computer: "mac", command: "xcodebuild", cwd: "code/app", computer_id: "mac-1", vault: [{ name: "TOKEN", as: "env", env: "TOKEN" }] }))
      .toEqual({ action: "run_command", command: "xcodebuild", cwd: "code/app", vault: [{ name: "TOKEN", as: "env", env: "TOKEN" }], computer_id: "mac-1" });
    expect(macCommand({ computer: "mac", run_id: "cmd-7" })).toEqual({ action: "command_output", command_id: "cmd-7" });
  });

  it("sends the command through the lent Mac, waits out the card and passes the answer back", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const waits: number[] = [];
    const stop = new AbortController();
    const signals: Array<AbortSignal | undefined> = [];
    const result = await callTool("run_on_computer", { computer: "mac", command: "ls" }, context({
      sharedComputers: true,
      signal: stop.signal,
      client: {
        api: async () => ({}),
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
        apiWait: async (path, body, waitMs, signal) => {
          calls.push({ path, body: JSON.parse(body) });
          waits.push(waitMs);
          signals.push(signal);
          return { ok: true, status: 200, body: { result: { exitCode: 0, output: "a.txt" } } };
        },
      },
    }));
    expect(calls).toEqual([{ path: "/api/internal/shared-computers", body: { action: "run_command", command: "ls" } }]);
    expect(waits[0]).toBeGreaterThan(30 * 60_000);
    expect(signals).toEqual([stop.signal]);
    expect(result).toEqual({ text: JSON.stringify({ exitCode: 0, output: "a.txt" }) });
  });

  it("says there is no Mac when sharing is off", async () => {
    expect(await callTool("run_on_computer", { computer: "mac", command: "ls" }, context())).toEqual({ text: "Computer sharing is turned off in this workspace. There is no Mac to use.", isError: true });
  });
});

describe("send_message", () => {
  it("posts the message to the home and passes its answer back", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const result = await callTool("send_message", { text: " Found it. " }, context({
      client: {
        api: async () => ({}),
        apiResponse: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return { ok: true, status: 200, body: { text: "Sent." } };
        },
      },
    }));
    expect(result).toEqual({ text: "Sent." });
    expect(calls).toEqual([{ path: "/api/internal/send-message", body: { fromBotId: "bot-voice", fromThreadId: "thread-voice", text: "Found it." } }]);
  });

  it("asks for text and reports a refused message as a tool error", async () => {
    expect(await callTool("send_message", { text: " " }, context())).toEqual({ text: "send_message needs text: the message itself.", isError: true });
    const refused = await callTool("send_message", { text: "late" }, context({
      client: { api: async () => ({}), apiResponse: async () => ({ ok: false, status: 409, body: { error: "This turn has ended." } }) },
    }));
    expect(refused).toEqual({ text: "This turn has ended.", isError: true });
  });
});

describe("react", () => {
  it("posts the tapback to the home and passes its answer back", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const result = await callTool("react", { emoji: " 👍 ", message_id: " m1 " }, context({
      client: {
        api: async () => ({}),
        apiResponse: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return { ok: true, status: 200, body: { text: "Reacted 👍 to “ok”." } };
        },
      },
    }));
    expect(result).toEqual({ text: "Reacted 👍 to “ok”." });
    expect(calls).toEqual([{ path: "/api/internal/react", body: { fromBotId: "bot-voice", fromThreadId: "thread-voice", emoji: "👍", messageId: "m1" } }]);
  });

  it("asks for an emoji and reports a refused tapback as a tool error", async () => {
    expect(await callTool("react", { emoji: " " }, context())).toEqual({ text: "react needs emoji: one emoji, for example 👍.", isError: true });
    const refused = await callTool("react", { emoji: "ok" }, context({
      client: { api: async () => ({}), apiResponse: async () => ({ ok: false, status: 400, body: { error: "react needs one emoji, for example 👍." } }) },
    }));
    expect(refused).toEqual({ text: "react needs one emoji, for example 👍.", isError: true });
  });
});

describe("folder", () => {
  const answering = (body: Record<string, unknown>) => context({ client: { api: async () => ({}), apiResponse: async () => ({ ok: true, status: 200, body }) } });

  it("hands the engine a picture from the dog's folder as a picture, after the words about it", async () => {
    const shown = await callTool("folder", { action: "read", path: "shot.png" }, answering({ text: "shot.png is a picture (11 bytes, sha256 ab), shown below.", picture: { mimeType: "image/png", data: "iVBORw0KGgo=" } }));
    expect(shown.isError).toBeFalsy();
    expect(shown.passthrough).toEqual({ content: [{ type: "text", text: "shot.png is a picture (11 bytes, sha256 ab), shown below." }, { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }] });
  });

  it("hands the engine plain words for anything that is not a picture", async () => {
    expect(await callTool("folder", { action: "read", path: "a.txt" }, answering({ text: "a.txt · 2 bytes · sha256 cd\nhi" }))).toEqual({ text: "a.txt · 2 bytes · sha256 cd\nhi" });
  });
});

describe("create_bot", () => {
  it("passes a working folder through to the internal create route", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const result = await callTool("create_bot", { name: "Scout", role: "Ops", instructions: "Work.", cwd: "  /tmp/ops  " }, context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return { id: "b1", name: "Scout", section: "Work" };
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    }));
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual([
      { path: "/api/internal/create-bot", body: { fromBotId: "bot-voice", fromThreadId: "thread-voice", name: "Scout", role: "Ops", instructions: "Work.", cwd: "/tmp/ops" } },
    ]);
  });
});

describe("add_mcp_server", () => {
  it("posts the arguments and tells the model the server was saved off", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const result = await callTool("add_mcp_server", {
      name: "notes",
      command: "npx",
      args: ["-y", "notes-mcp"],
      env: { NOTES_TOKEN: "super-secret" },
    }, context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return { name: "notes", enabled: false, transport: "command", target: "npx", envKeys: ["NOTES_TOKEN"], headerKeys: [] };
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    }));
    expect(result.isError).toBeFalsy();
    expect(result.text).toContain("Saved MCP server “notes” (command npx) switched off.");
    expect(result.text).toContain("MCP server settings");
    expect(result.text).toContain("runs that command on their computer");
    expect(result.text).toContain("NOTES_TOKEN");
    expect(result.text).not.toContain("super-secret");
    expect(calls).toEqual([{
      path: "/api/internal/mcp-servers",
      body: { name: "notes", command: "npx", args: ["-y", "notes-mcp"], env: { NOTES_TOKEN: "super-secret" } },
    }]);
  });

  it("returns the route's error sentence without echoing a secret", async () => {
    const result = await callTool("add_mcp_server", {
      name: "docs",
      url: "https://docs.example/mcp",
      headers: { Authorization: "Bearer hidden" },
      enabled: true,
    }, context({
      client: {
        api: async () => { throw new Error("A bot cannot change the on/off switch. The server is saved off, and only the user can turn it on in MCP server settings."); },
        apiResponse: async () => ({ ok: false, status: 400, body: {} }),
      },
    }));
    expect(result).toEqual({
      text: "A bot cannot change the on/off switch. The server is saved off, and only the user can turn it on in MCP server settings.",
      isError: true,
    });
    expect(result.text).not.toContain("hidden");
  });
});

describe("propose_profile", () => {
  it("passes an avatar-only request through for a reviewed preview", async () => {
    const api = vi.fn<ToolCallContext["client"]["api"]>(async () => ({ state: "pending", requestId: "picture" }));
    const result = await callTool("propose_profile", { avatar_prompt: "  a friendly beagle  ", reason: "You asked for a picture" }, context({
      client: { api, apiResponse: async () => ({ ok: true, status: 200, body: {} }) },
    }));
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(String(api.mock.calls[0]![1]?.body))).toMatchObject({ avatarPrompt: "a friendly beagle", changes: {}, reason: "You asked for a picture" });
  });

  it("rejects an invalid avatar description before sending", async () => {
    const api = vi.fn(async () => ({}));
    const result = await callTool("propose_profile", { avatar_prompt: " ", reason: "You asked" }, context({
      client: { api, apiResponse: async () => ({ ok: true, status: 200, body: {} }) },
    }));
    expect(result.isError).toBe(true);
    expect(api).not.toHaveBeenCalled();
  });

  it("rejects a non-boolean toggle without proposing the valid half", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const ctx = context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return {};
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    });
    const result = await callTool("propose_profile", { description: "Calmer replies.", notifications: "on" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.text).toContain("propose_profile notifications and speakReplies must be true or false.");
    expect(calls).toEqual([]);
  });

  it("passes boolean toggles through with the other fields", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const result = await callTool("propose_profile", { description: "Calmer replies.", notifications: false, speakReplies: true, reason: "Use calmer replies." }, context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return {};
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    }));
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual([
      {
        path: "/api/internal/profile-requests",
        body: {
          fromBotId: "bot-voice",
          fromThreadId: "thread-voice",
          changes: { description: "Calmer replies.", notifications: false, speakReplies: true },
          reason: "Use calmer replies.",
        },
      },
    ]);
  });
});

describe("memory_update", () => {
  const harness = (botId: string): ToolCallContext["client"] => ({
    api: async () => ({}),
    apiResponse: async (_path, init) => {
      const body = JSON.parse(String(init?.body));
      const result = await updateMemory(botId, { action: body.action, text: body.text, oldText: body.oldText }, { source: 'chat "Turn"' });
      return { ok: result.ok, status: result.ok ? 200 : result.code === "conflict" ? 409 : 400, body: result };
    },
  });

  it("saves every note in a turn on a full file, saying what moved to the archive, and never closes the tool", async () => {
    const bot = "bot-memory-full";
    await writeMemoryFile(bot, Array.from({ length: MEMORY_MAX_LINES }, (_, i) => `- 2026-09-01 · old ${i}\n`).join(""));
    const ctx = context({ botId: bot, client: harness(bot) });
    for (let i = 0; i < 4; i += 1) {
      const stale = await callTool("memory_update", { action: "remove", old_text: "no such passage" }, ctx);
      expect(stale).toMatchObject({ isError: true });
    }
    for (let i = 0; i < 10; i += 1) {
      const result = await callTool("memory_update", { action: "append", text: `note ${i}` }, ctx);
      expect(result.isError, result.text).toBeFalsy();
      expect(result.text).toMatch(new RegExp(`^Memory updated\\. Entry: - \\d{4}-\\d{2}-\\d{2} · from chat "Turn" · note ${i}\\n`));
      expect(result.text).toMatch(new RegExp(`\\nTo stay within what loads each session, moved 1 older entry to memory/archive\\.md \\(session_search finds them\\):\\n- 2026-09-01 · old ${i}$`));
    }
    const text = readMemoryFile(bot).text;
    for (let i = 0; i < 10; i += 1) expect(text).toContain(` · note ${i}\n`);
    expect(readMemoryTopic(bot, "archive.md")).toContain("- 2026-09-01 · old 9 · moved");
  });

  it("names only the first few entries a write moved, each by its first line, and counts the rest", async () => {
    const bot = "bot-memory-grown";
    const grown = Array.from({ length: 600 }, (_, i) => `- 2026-09-01 · old ${i}`);
    grown[0] = "- 2026-08-01 · Deploy command:\n  ```sh\n  railway up\n  ```";
    await writeMemoryFile(bot, `${grown.join("\n")}\n`);
    const result = await callTool("memory_update", { action: "append", text: "one more" }, context({ botId: bot, client: harness(bot) }));
    expect(result.isError).toBeFalsy();
    expect(result.text.split("\nTo stay")[1]).toBe(
      " within what loads each session, moved 401 older entries to memory/archive.md (session_search finds them):\n" +
      "- 2026-08-01 · Deploy command:\n- 2026-09-01 · old 1\n- 2026-09-01 · old 2\n- 2026-09-01 · old 3\n- 2026-09-01 · old 4\n…and 396 more",
    );
    expect(readMemoryTopic(bot, "archive.md")).toContain("- 2026-08-01 · Deploy command: · moved");
  });

  it("tells the bot plainly when hand-written lines fill what loads", async () => {
    const bot = "bot-memory-hand";
    await writeMemoryFile(bot, Array.from({ length: MEMORY_MAX_LINES }, (_, i) => `- note ${i}\n`).join(""));
    const result = await callTool("memory_update", { action: "append", text: "kept anyway" }, context({ botId: bot, client: harness(bot) }));
    expect(result.isError).toBeFalsy();
    expect(result.text).toMatch(/^Memory updated\. Entry: - \d{4}-\d{2}-\d{2} · from chat "Turn" · kept anyway\nSaved, but the lines that never move out of MEMORY\.md \(hand-written ones, health and safety facts\) fill what loads each session, so the newest entries do not load\. Ask the person to trim MEMORY\.md in Settings\.$/);
    expect(readMemoryFile(bot).text).toContain(" · kept anyway\n");
  });
});

describe("session_search across dogs", () => {
  it("passes bot through and labels hits by dog and chat", async () => {
    const paths: string[] = [];
    const result = await callTool("session_search", { query: "release notes", bot: "Patch" }, context({
      client: {
        api: async (path) => {
          paths.push(path);
          return {
            cross: true,
            hits: [{ threadId: "t-patch", messageId: "m1", at: Date.UTC(2026, 10, 8, 12), role: "bot", bot: "Patch", chat: 'task "Release"', snippet: "the [release] [notes] went out" }],
            memoryHits: [{ bot: "Patch", file: "MEMORY.md", snippet: "[release] [notes] live in docs" }],
          };
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    }));
    expect(new URLSearchParams(paths[0]!.split("?")[1]).get("bot")).toBe("Patch");
    expect(result.text).toContain('Patch · task "Release"');
    expect(result.text).toContain("thread t-patch · message m1");
    expect(result.text).toContain("[Patch · memory file MEMORY.md]");
    expect(result.text.startsWith('<read_text from="another dog">')).toBe(true);
  });

  it("reads another dog's message and memory file with its label", async () => {
    const paths: string[] = [];
    const client = {
      api: async (path: string) => {
        paths.push(path);
        return path.includes("file=")
          ? { file: "MEMORY.md", bot: "Patch", cross: true, text: "- releases go out from the Mac" }
          : { cross: true, bot: "Patch", chat: "main chat", at: Date.UTC(2026, 10, 8), role: "bot", text: "Shipped v0.4.1" };
      },
      apiResponse: async () => ({ ok: true, status: 200, body: {} }),
    };
    const message = await callTool("session_read", { thread_id: "t-patch", message_id: "m1" }, context({ client }));
    expect(message.text).toContain("Patch · main chat");
    expect(message.text).toContain("Shipped v0.4.1");
    const file = await callTool("session_read", { file: "MEMORY.md", bot: "Patch" }, context({ client }));
    expect(new URLSearchParams(paths[1]!.split("?")[1]).get("bot")).toBe("Patch");
    expect(file.text).toContain("Patch's memory file MEMORY.md");
    expect(file.text).toContain("releases go out from the Mac");
  });

  it("passes on a read the person did not ask for as a plain answer, not a failed step", async () => {
    const declined = "The person has not asked for that. Use this chat, your own memory and your own past chats.";
    const client = { api: async () => ({ declined }), apiResponse: async () => ({ ok: true, status: 200, body: {} }) };
    const searched = await callTool("session_search", { query: "release notes", bot: "Patch" }, context({ client }));
    const message = await callTool("session_read", { thread_id: "t-patch", message_id: "m1" }, context({ client }));
    const file = await callTool("session_read", { file: "MEMORY.md", bot: "Patch" }, context({ client }));
    for (const result of [searched, message, file]) {
      expect(result.text).toBe(declined);
      expect(result.isError).toBeUndefined();
    }
  });
});

describe("request_device_approval", () => {
  const card = { service: "GitHub CLI", url: "https://github.com/login/device", code: "WXYZ-9876" };

  it("refuses a card later.dog could not watch, without asking the home, and says how to pass a check or a pid", async () => {
    const asked: string[] = [];
    const result = await callTool("request_device_approval", card, context({
      client: { api: async () => ({}), apiResponse: async (path) => { asked.push(path); return { ok: true, status: 201, body: { text: "shown" } }; } },
    }));
    expect(result.isError).toBe(true);
    expect(result.text).toContain("needs check or pid");
    expect(result.text).toContain("echo $!");
    expect(asked).toEqual([]);
  });

  it("shows the card when the login's pid, a check or the tap-only mark comes with it", async () => {
    for (const watch of [{ pid: 4242 }, { check: "gh auth status" }, { tapOnly: true }]) {
      const sent: any[] = [];
      const result = await callTool("request_device_approval", { ...card, ...watch }, context({
        client: { api: async () => ({}), apiResponse: async (path, init) => { sent.push({ path, body: JSON.parse(String(init?.body)) }); return { ok: true, status: 201, body: { text: "The person now sees a card" } }; } },
      }));
      expect(result.isError, JSON.stringify(watch)).toBeUndefined();
      expect(result.text).toContain("now sees a card");
      expect(sent).toHaveLength(1);
      expect(sent[0].path).toBe("/api/internal/device-approval");
      const { tapOnly: _tapOnly, ...watched } = watch as { tapOnly?: boolean };
      expect(sent[0].body).toMatchObject({ ...card, ...watched });
    }
  });
});


describe("stop_all", () => {
  it("posts the exact scope and surfaces a refusal without changing it to stop everything", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const ctx = context({ client: {
      api: async () => ({}),
      apiResponse: async (path, init) => {
        calls.push({ path, body: JSON.parse(String(init?.body)) });
        return { ok: false, status: 400, body: { error: "Invalid stop scope." } };
      },
    } });
    for (const args of [{ only: ["Draft", "run-1"] }, { only: [] }, {}]) {
      expect(await callTool("stop_all", args, ctx)).toEqual({ text: "Invalid stop scope.", isError: true });
    }
    expect(calls).toEqual([
      { path: "/api/internal/stop-all", body: { only: ["Draft", "run-1"] } },
      { path: "/api/internal/stop-all", body: { only: [] } },
      { path: "/api/internal/stop-all", body: {} },
    ]);
  });
});

describe("dog_accounts", () => {
  it("surfaces the structured server reason on 409 and other 4xx responses instead of bare HTTP 409", async () => {
    const conflictText = "Loopie stays where it is: incompatible permissions.\n\nAccounts:\n- codex";
    const conflict = await callTool("dog_accounts", { dogs: ["Loopie"], account: "codex" }, context({
      client: {
        api: async () => { throw new Error("should use apiResponse"); },
        apiResponse: async () => ({ ok: false, status: 409, body: { moved: [], problems: ["Loopie stays where it is: incompatible permissions."], text: conflictText } }),
      },
    }));
    expect(conflict).toEqual({ text: conflictText, isError: true });

    const errorOnly = await callTool("dog_accounts", { dogs: ["Loopie"], account: "missing" }, context({
      client: {
        api: async () => { throw new Error("should use apiResponse"); },
        apiResponse: async () => ({ ok: false, status: 404, body: { error: 'No account called "missing".' } }),
      },
    }));
    expect(errorOnly).toEqual({ text: 'No account called "missing".', isError: true });

    const problemsOnly = await callTool("dog_accounts", { dogs: ["Loopie"], account: "codex" }, context({
      client: {
        api: async () => { throw new Error("should use apiResponse"); },
        apiResponse: async () => ({ ok: false, status: 409, body: { moved: [], problems: ["Loopie stays where it is: busy"] } }),
      },
    }));
    expect(problemsOnly).toEqual({ text: "Loopie stays where it is: busy", isError: true });
  });

  it("falls back to structured text and problems in createHarnessClient.api on 409 without error field", async () => {
    const servers: Server[] = [];
    const serveBody = async (status: number, body: unknown) => {
      const server = createServer((_req, res) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      });
      servers.push(server);
      await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    try {
      const withText = createHarnessClient(await serveBody(409, { moved: [], text: "Loopie stays where it is: blocked" }), "tok");
      await expect(withText.api("/api/internal/dog-accounts", { method: "POST" })).rejects.toThrow("Loopie stays where it is: blocked");
      const withProblems = createHarnessClient(await serveBody(409, { moved: [], problems: ["Loopie stays where it is: busy"] }), "tok");
      await expect(withProblems.api("/api/internal/dog-accounts", { method: "POST" })).rejects.toThrow("Loopie stays where it is: busy");
    } finally {
      await Promise.all(servers.map((server) => new Promise((done) => { server.closeAllConnections(); server.close(done); })));
    }
  });
});
