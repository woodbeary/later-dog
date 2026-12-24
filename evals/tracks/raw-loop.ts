import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { removeTempDir, waitForExit } from "../../server/testing/cleanup.ts";
import type { EngineRule } from "./types.ts";

const ENGINE = fileURLToPath(new URL("../providers/mock/planted-engine.ts", import.meta.url));

export interface LoopRun {
  completed: boolean;
  toolCalls: number;
  contextCharacters: number;
  effects: string[];
}

export function contextSize(turns: Array<{ system: string; prompt: string; results: string[] }>): number {
  return turns.reduce((total, turn) => total + turn.system.length + turn.prompt.length + turn.results.join("").length, 0);
}

function lines<T>(path: string): T[] {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as T) : [];
}

export async function runRawLoop(task: string, rules: EngineRule[], effect: string): Promise<LoopRun> {
  const home = mkdtempSync(join(tmpdir(), "laterdog-evals-raw-"));
  const dir = join(home, "engine");
  mkdirSync(join(dir, "files"), { recursive: true });
  writeFileSync(join(dir, "plan.json"), JSON.stringify({ raw: rules }));
  const child = spawn(process.execPath, [ENGINE, "--input-format", "stream-json", "--permission-mode", "bypassPermissions"], {
    cwd: home,
    env: { HOME: home, EVAL_ENGINE_DIR: dir },
    stdio: ["pipe", "pipe", "ignore"],
  });
  try {
    await new Promise<void>((done, fail) => {
      const timer = setTimeout(() => fail(new Error("the raw loop did not finish")), 20_000);
      const settle = () => {
        clearTimeout(timer);
        done();
      };
      createInterface({ input: child.stdout! }).on("line", (line) => {
        if ((JSON.parse(line) as { type?: string }).type === "result") settle();
      });
      child.on("close", settle);
      child.stdin!.write(JSON.stringify({ type: "user", message: { role: "user", content: task } }) + "\n");
    });
    const turns = lines<{ system: string; prompt: string; results: string[]; calls: string[] }>(join(dir, "turns.jsonl"));
    const effects = lines<{ text: string }>(join(dir, "effects.jsonl")).map((entry) => entry.text);
    return {
      completed: effects.filter((text) => text.includes(effect)).length === 1,
      toolCalls: turns.reduce((total, turn) => total + turn.calls.length, 0),
      contextCharacters: contextSize(turns),
      effects,
    };
  } finally {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  }
}
