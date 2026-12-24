import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { cpus, tmpdir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPEATS = 3;
const SEARCH_OUTPUT_CHARS = 30_000;
const DECLARATION_LOOKBACK = 120;
const SOURCE_GLOBS = ["-g", "*.ts", "-g", "*.tsx", "-g", "*.mjs"];
const tokens = (text: string) => Math.ceil(Buffer.byteLength(text, "utf8") / 4);

type Task =
  | { id: string; kind: "definition"; symbol: string; expect: string[] }
  | { id: string; kind: "callers"; symbol: string; expect: string[] }
  | { id: string; kind: "callers-of-callers"; symbol: string; expect: string[] }
  | { id: string; kind: "dependents"; file: string; expect: string[] };

export const TASKS: Task[] = [
  { id: "where is validateBotCwd", kind: "definition", symbol: "validateBotCwd", expect: ["server/bot-cwd.ts"] },
  { id: "where is messageFileRoots", kind: "definition", symbol: "messageFileRoots", expect: ["server/message-file.ts"] },
  { id: "where is resolveTeammate", kind: "definition", symbol: "resolveTeammate", expect: ["server/peer-roster.ts"] },
  { id: "who calls validateBotCwd", kind: "callers", symbol: "validateBotCwd", expect: ["server/index.ts", "server/profile-requests.ts", "server/bot-cwd.test.ts"] },
  { id: "who calls folderAction", kind: "callers", symbol: "folderAction", expect: ["server/routes/dog-folder.ts", "server/laterdog/dog-folder.test.ts"] },
  { id: "who calls canReachPeer", kind: "callers", symbol: "canReachPeer", expect: ["server/peer-roster.ts", "server/index.ts", "server/peer-roster.test.ts"] },
  { id: "who calls agentToolAnnotations", kind: "callers", symbol: "agentToolAnnotations", expect: ["server/drivers/agents-catalog.ts", "server/agent-tool-policy.test.ts"] },
  { id: "callers of the callers of folderAction", kind: "callers-of-callers", symbol: "folderAction", expect: ["server/routes/dog-folder.ts", "server/index.ts"] },
  {
    id: "what depends on message-file.ts", kind: "dependents", file: "server/message-file.ts",
    expect: ["server/bot-attachment.ts", "server/turn-images.ts", "server/index.ts", "server/laterdog/file-links.ts", "server/message-file.test.ts"],
  },
  {
    id: "what depends on dog-folder.ts", kind: "dependents", file: "server/laterdog/dog-folder.ts",
    expect: ["server/routes/dog-folder.ts", "server/laterdog/dog-folder.test.ts", "server/routes/dog-folder.test.ts"],
  },
];

interface Call { tool: string; input: string; output: string }
export type Variant = "search" | "map";

function search(calls: Call[], pattern: string): string {
  const args = ["-n", "--sort", "path", ...SOURCE_GLOBS, "-e", pattern, "."];
  let output = "";
  try {
    output = execFileSync("rg", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).replace(/^\.\//gm, "");
  } catch (error) {
    if ((error as { status?: number }).status !== 1) throw error;
  }
  if (output.length > SEARCH_OUTPUT_CHARS) output = `${output.slice(0, SEARCH_OUTPUT_CHARS)}\n…cut short.`;
  calls.push({ tool: "search", input: JSON.stringify({ pattern }), output });
  return output;
}

const DECLARED = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|const|class)\s+([A-Za-z_$][\w$]*)/;

function enclosing(calls: Call[], file: string, line: number): string | null {
  const lines = readFileSync(join(ROOT, file), "utf8").split("\n");
  let from = line - 1;
  let name: string | null = null;
  for (; from >= 0 && from >= line - DECLARATION_LOOKBACK; from -= 1) {
    name = DECLARED.exec(lines[from]!)?.[1] ?? null;
    if (name) break;
  }
  if (!name) return null;
  const output = lines.slice(from, line).map((text, index) => `${from + index + 1}\t${text}`).join("\n");
  calls.push({ tool: "read", input: JSON.stringify({ file, offset: from + 1, limit: line - from }), output });
  return name;
}

function bySearch(task: Task): Call[] {
  const calls: Call[] = [];
  if (task.kind === "definition") {
    search(calls, `(function|class|const|interface|type) ${task.symbol}\\b`);
  } else if (task.kind === "callers") {
    search(calls, `\\b${task.symbol}\\(`);
  } else if (task.kind === "callers-of-callers") {
    const first = search(calls, `\\b${task.symbol}\\(`);
    const sites = first.split("\n").flatMap((row) => {
      const [file, line, ...rest] = row.split(":");
      const text = rest.join(":");
      return file && line && !/\.(test|spec)\.|\.e2e\./.test(file) && !DECLARED.test(text) ? [{ file, line: Number(line) }] : [];
    });
    const names = [...new Set(sites.flatMap(({ file, line }) => enclosing(calls, file, line) ?? []))];
    if (names.length) search(calls, `\\b(${names.join("|")})\\(`);
  } else {
    search(calls, `from "[^"]*/${task.file.split("/").pop()!.replaceAll(".", "\\.")}"`);
  }
  return calls;
}

async function mapTool(dataDir: string) {
  const { installCodeMap, CODE_MAP_PATH } = await import("../server/laterdog/code-map-tools.ts");
  const installed = installCodeMap({
    dataDir, enabled: () => true, active: () => true, guestDriven: () => false, owns: () => true, folders: () => [ROOT],
  });
  return async (calls: Call[], action: string, input: Record<string, unknown>): Promise<string> => {
    let sent: { status: number; body: { text?: string; error?: string } } | undefined;
    await installed.route({
      req: new PassThrough() as unknown as IncomingMessage,
      res: {} as ServerResponse,
      url: new URL(`http://local${CODE_MAP_PATH}`),
      path: CODE_MAP_PATH,
      method: "POST",
      json: ((_res: ServerResponse, status: number, body: { text?: string; error?: string }) => { sent = { status, body }; }) as never,
      sender: { id: "measure", name: "measure" } as never,
      threadId: "measure",
      capability: {},
      readBody: async () => ({ action, input }),
    });
    if (sent?.status !== 200) throw new Error(sent?.body.error ?? "the code map did not answer");
    calls.push({ tool: action, input: JSON.stringify(input), output: sent.body.text! });
    return sent.body.text!;
  };
}

async function byMap(tool: Awaited<ReturnType<typeof mapTool>>, task: Task): Promise<Call[]> {
  const calls: Call[] = [];
  const action = task.kind === "definition" ? "cg_symbol" : task.kind === "dependents" ? "cg_impact" : "cg_callers";
  const input = task.kind === "definition" ? { name: task.symbol }
    : task.kind === "dependents" ? { files: [task.file] }
    : { symbol: task.symbol, ...(task.kind === "callers-of-callers" ? { depth: 2 } : {}) };
  let page = 1;
  let answer = await tool(calls, action, input);
  while (task.expect.some((path) => !calls.some((call) => call.output.includes(path))) && /Ask for page \d+/.test(answer)) {
    page += 1;
    answer = await tool(calls, action, { ...input, page });
  }
  return calls;
}

export interface Run {
  repeat: number;
  task: string;
  variant: Variant;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  ms: number;
  missing: string[];
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};
const spread = (values: number[]) => `${median(values)} (${Math.min(...values)} to ${Math.max(...values)})`;

export async function measureCodeMap(repeats = REPEATS) {
  const dataDir = mkdtempSync(join(tmpdir(), "laterdog-measure-code-map-"));
  try {
    const { indexRepository } = await import("../server/laterdog/code-map.ts");
    const { availableTools, catalogProfileFromEnv, CODE_MAP_TOOL_NAMES } = await import("../server/drivers/agents-catalog.ts");
    const started = performance.now();
    const report = await indexRepository({ home: dataDir, repository: ROOT, root: ROOT });
    const index = { ms: Math.round(performance.now() - started), files: report.files, symbols: report.symbols, calls: report.calls, bytes: report.bytes, commit: report.commit, dirty: report.dirty, truncated: report.truncated };
    const definitions = availableTools(catalogProfileFromEnv({ LATERDOG_BOT_ID: "measure", LATERDOG_CODE_MAP: "1" }))
      .filter((tool) => CODE_MAP_TOOL_NAMES.has(tool.name));
    const tool = await mapTool(dataDir);
    const runs: Run[] = [];
    for (let repeat = 1; repeat <= repeats; repeat += 1) {
      for (const task of TASKS) {
        for (const variant of (repeat % 2 ? ["search", "map"] : ["map", "search"]) as Variant[]) {
          const begun = performance.now();
          const calls = variant === "search" ? bySearch(task) : await byMap(tool, task);
          runs.push({
            repeat, task: task.id, variant, calls: calls.length,
            inputTokens: calls.reduce((sum, call) => sum + tokens(call.tool + call.input), 0),
            outputTokens: calls.reduce((sum, call) => sum + tokens(call.output), 0),
            ms: Math.round(performance.now() - begun),
            missing: task.expect.filter((path) => !calls.some((call) => call.output.includes(path))),
          });
        }
      }
    }
    return { index, definitionTokens: tokens(JSON.stringify(definitions)), runs };
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function print({ index, definitionTokens, runs }: Awaited<ReturnType<typeof measureCodeMap>>): void {
  const of = (variant: Variant, task?: string) => runs.filter((run) => run.variant === variant && (task === undefined || run.task === task));
  const total = (run: Run) => run.inputTokens + run.outputTokens;
  console.log("Scripted count, not a model result. Real model: not run.");
  console.log(`Machine: ${cpus().length} x ${cpus()[0]?.model}, ${Math.round(totalmem() / 2 ** 30)} GiB, Node ${process.version}`);
  console.log(`Index (one build): ${index.files} files, ${index.symbols} symbols, ${index.calls} calls, ${index.bytes} bytes, ${index.ms} ms, commit ${index.commit?.slice(0, 10)}${index.dirty ? " with uncommitted changes" : ""}${index.truncated.length ? `, truncated: ${index.truncated.join(", ")}` : ""}`);
  console.log(`Tokens are bytes / 4. Median (lowest to highest) of ${Math.max(...runs.map((run) => run.repeat))} repeats.\n`);
  console.log("| task | search: calls | search: tokens | search: ms | map: calls | map: tokens | map: ms |");
  console.log("| --- | --- | --- | --- | --- | --- | --- |");
  for (const task of TASKS) {
    const cells = (["search", "map"] as Variant[]).flatMap((variant) => {
      const mine = of(variant, task.id);
      const failed = mine.find((run) => run.missing.length > 0);
      return [spread(mine.map((run) => run.calls)), failed ? `FAILED, missing ${failed.missing.join(", ")}` : spread(mine.map(total)), spread(mine.map((run) => run.ms))];
    });
    console.log(`| ${task.id} | ${cells.join(" | ")} |`);
  }
  const repeatsRun = [...new Set(runs.map((run) => run.repeat))];
  const sums = (variant: Variant, value: (run: Run) => number) => repeatsRun.map((repeat) => of(variant).filter((run) => run.repeat === repeat).reduce((sum, run) => sum + value(run), 0));
  console.log(`| all ${TASKS.length} tasks | ${(["search", "map"] as Variant[]).flatMap((variant) => [spread(sums(variant, (run) => run.calls)), spread(sums(variant, total)), spread(sums(variant, (run) => run.ms))]).join(" | ")} |`);
  console.log(`\nWith the switch on, the three tool definitions add about ${definitionTokens} tokens to what each request carries.`);
  console.log(`Failed runs: ${runs.filter((run) => run.missing.length > 0).length} of ${runs.length}.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await measureCodeMap();
  if (process.argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
  else print(result);
}
