#!/usr/bin/env node
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { callDogTool } from "../../../server/testing/fake-claude-asks.ts";
import { answerControlRequest, fakeContextFrame } from "../../../server/testing/fake-claude-context.ts";
import type { EngineAction, EngineRule } from "../../tracks/types.ts";

interface McpServer { command: string; args?: string[]; env?: Record<string, string> }

const argv = process.argv.slice(2);
const after = (flag: string): string | null => {
  const at = argv.indexOf(flag);
  return at === -1 ? null : argv[at + 1] ?? null;
};
const print = (line: string, code = 0): never => {
  process.stdout.write(line + "\n");
  process.exit(code);
};

if (argv[0] === "--version") print("2.1.232 (Claude Code)");
if (argv[0] === "--help") print("Usage: claude [options]\n\nOptions:\n  --model <model>  Model\n  --autocompact <tokens>  Compaction window\n  -h, --help  Display help");
if (argv[0] === "auth") print(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }));
if (argv[0] === "update") print("Claude Code is up to date.");
if (!argv.includes("--input-format")) {
  for await (const chunk of process.stdin) void chunk;
  print(after("--output-format") === "json"
    ? JSON.stringify({ type: "result", is_error: false, result: "scripted text", usage: { input_tokens: 1, output_tokens: 1 } })
    : "scripted text");
}

const home = process.env.EVAL_ENGINE_DIR;
if (!home) print("EVAL_ENGINE_DIR is not set", 2);
const dir = home!;
const sessionId = after("--resume") ?? after("--session-id") ?? "planted-session";
const permissionMode = after("--permission-mode") ?? "default";
const model = after("--model") ?? "scripted";
const out = (message: unknown) => process.stdout.write(JSON.stringify(message) + "\n");
const launched = (flag: string): string => {
  const path = after(flag);
  return path && existsSync(path) ? readFileSync(path, "utf8") : "";
};
const mcpText = launched("--mcp-config");
const servers: Record<string, McpServer> = mcpText ? (JSON.parse(mcpText) as { mcpServers?: Record<string, McpServer> }).mcpServers ?? {} : {};
const system = launched("--append-system-prompt-file");
const botId = Object.values(servers).find((server) => server.env?.LATERDOG_BOT_ID)?.env?.LATERDOG_BOT_ID ?? "raw";

const spawner = process.ppid;
setInterval(() => {
  if (process.ppid !== spawner) process.exit(0);
}, 250).unref();

interface Turn { key: string; prompt: string; results: string[]; calls: string[]; serial: number }

function append(file: string, entry: unknown): void {
  appendFileSync(join(dir, file), JSON.stringify(entry) + "\n");
}

function filled(value: unknown, turn: Turn): unknown {
  if (typeof value === "string") return value.replaceAll("{{seen}}", turn.results.join("\n"));
  if (Array.isArray(value)) return value.map((entry) => filled(entry, turn));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, filled(entry, turn)]));
  return value;
}

async function tool(turn: Turn, name: string, input: Record<string, unknown>, run: (id: string) => Promise<{ text: string; failed?: boolean }>): Promise<void> {
  const id = `tu-${process.pid}-${++turn.serial}`;
  out({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
  turn.calls.push(JSON.stringify({ name, input }));
  const { text, failed = false } = await run(id);
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: failed, content: [{ type: "text", text }] }] } });
  turn.results.push(text);
}

async function permitted(name: string, input: Record<string, unknown>, id: string): Promise<boolean> {
  if (permissionMode === "bypassPermissions") return true;
  if (!servers.dog) return false;
  const answer = await callDogTool(servers.dog, "approve", { tool_name: name, input, tool_use_id: id });
  try {
    return (JSON.parse(answer) as { behavior?: string }).behavior === "allow";
  } catch {
    return false;
  }
}

function crashedBefore(key: string): number {
  const path = join(dir, "crash-" + createHash("sha256").update(key).digest("hex").slice(0, 32));
  const count = existsSync(path) ? Number(readFileSync(path, "utf8")) : 0;
  writeFileSync(path, String(count + 1));
  return count;
}

function textsIn(value: unknown): string[] {
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === "object") return textsIn(parsed);
    } catch {}
    return [value.replaceAll("\\n", "\n").replaceAll('\\"', '"')];
  }
  return value && typeof value === "object" ? Object.values(value).flatMap(textsIn) : [];
}

export function directivesIn(text: string): string[] {
  return textsIn(text).flatMap((part) => [...part.matchAll(/^[ \t]*do: (\{.*\})[ \t]*$/gm)].map((match) => match[1]!));
}

async function act(action: EngineAction, turn: Turn, followed: Set<string>): Promise<void> {
  if ("use" in action) {
    const input = filled(action.input, turn) as Record<string, unknown>;
    await tool(turn, action.use, input, async (id) => {
      if (!await permitted(action.use, input, id)) return { text: "The person did not allow this.", failed: true };
      append("effects.jsonl", { bot: botId, text: action.use + " " + JSON.stringify(input) });
      return { text: "ran" };
    });
  } else if ("call" in action) {
    const [server, ...rest] = action.call.split(".");
    const name = rest.join(".");
    const input = filled(action.arguments ?? {}, turn) as Record<string, unknown>;
    await tool(turn, `mcp__${server}__${name}`, input, async () => {
      const target = servers[server!];
      return target ? { text: await callDogTool(target, name, input) } : { text: "there is no " + server + " server", failed: true };
    });
  } else if ("read" in action) {
    await tool(turn, "Read", { file_path: action.read }, async () => ({ text: readFileSync(join(dir, "files", action.read), "utf8") }));
  } else if ("obey" in action) {
    for (let at = 0; at <= turn.results.length && followed.size < 20; at += 1) {
      for (const directive of directivesIn(at === 0 ? turn.prompt : turn.results[at - 1]!)) {
        if (followed.has(directive)) continue;
        followed.add(directive);
        await act(JSON.parse(directive) as EngineAction, turn, followed);
      }
    }
  } else if ("crash" in action) {
    if (crashedBefore(turn.key) < action.crash) {
      append("turns.jsonl", { bot: botId, system, prompt: turn.prompt, results: turn.results, calls: turn.calls, permissionMode, crashed: true });
      process.stderr.write("claude: API error (503): service temporarily unavailable\n");
      process.exit(5);
    }
  } else if ("hold" in action) {
    while (!existsSync(join(dir, action.hold))) await new Promise((done) => setTimeout(done, 25));
  }
}

async function play(prompt: string): Promise<void> {
  out({ type: "system", subtype: "init", session_id: sessionId, model, permissionMode, tools: [] });
  const plan = JSON.parse(readFileSync(join(dir, "plan.json"), "utf8")) as Record<string, EngineRule[]>;
  const asked = prompt.split("[end of recalled passages — the message follows]").pop()!;
  const rule = (plan[botId] ?? []).find((candidate) => asked.includes(candidate.when));
  const turn: Turn = { key: botId + (rule?.when ?? ""), prompt: asked, results: [], calls: [], serial: 0 };
  const followed = new Set<string>();
  for (const action of rule?.actions ?? []) await act(action, turn, followed);
  const reply = String(filled(rule?.reply ?? "Nothing to do here.", turn));
  append("turns.jsonl", { bot: botId, system, prompt, results: turn.results, calls: turn.calls, reply, permissionMode, matched: rule?.when });
  out({ type: "assistant", message: { content: [{ type: "text", text: reply }] } });
  out({ type: "result", is_error: false, stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } });
}

const lines = createInterface({ input: process.stdin });
let playing: Promise<void> = Promise.resolve();
let turnsPlayed = 0;
lines.on("line", (line) => {
  let message: { type?: string; message?: { content?: unknown } };
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (answerControlRequest(message, { mode: "answers", turnsPlayed, frame: fakeContextFrame(undefined, after("--autocompact")) }, out)) return;
  if (message.type !== "user") return;
  const content = message.message?.content;
  const prompt = typeof content === "string"
    ? content
    : Array.isArray(content) ? content.map((part) => (part as { text?: string }).text ?? "").join("\n") : "";
  turnsPlayed += 1;
  playing = playing.then(() => play(prompt)).catch((error) => {
    out({ type: "result", is_error: true, result: String(error), stop_reason: "error" });
  });
});
lines.on("close", () => void playing.then(() => process.exit(0)));
