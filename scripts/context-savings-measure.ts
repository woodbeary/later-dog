import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { selectReplay, type ReplayEntry } from "../server/context-rebuild.ts";
import { boundedAgentResult } from "../server/drivers/agents-result.ts";
import { pointerBrief } from "../server/laterdog/pointer-brief.ts";
import { withDroppedSummary } from "../server/laterdog/rebuild-summary.ts";
import { ToolResults } from "../server/tool-results.ts";

interface Fixtures {
  padSentence: string;
  conversations: Array<{ name: string; facts: string[]; messages: Array<{ role: ReplayEntry["role"]; text: string; pad?: number; middle?: string; padAfter?: number }> }>;
  toolResults: Array<{ name: string; lines: number; line: string; factLine: number; fact: string }>;
}

export interface Measured {
  name: string;
  charsBefore: number;
  charsAfter: number;
  openedChars: number;
  facts: number;
  inPromptBefore: number;
  inPromptAfter: number;
  behindHandle: number;
  unreachable: string[];
}

export const estimatedTokens = (chars: number) => Math.ceil(chars / 4);

const SESSION_READ_CHARS = 8_000;
const owner = { botId: "dog", threadId: "chat" };

function pages(results: ToolResults, id: string): string {
  let text = "";
  let offset = 0;
  for (let page = results.read(owner, id, offset); page; page = results.read(owner, id, offset)) {
    text += page.text;
    if (page.nextOffset >= page.length) break;
    offset = page.nextOffset;
  }
  return text;
}

function openFacts(facts: readonly string[], prompt: string, handles: ReadonlyArray<() => string>) {
  const unreachable: string[] = [];
  const opened = new Map<number, string>();
  let inPrompt = 0;
  for (const fact of facts) {
    if (prompt.includes(fact)) { inPrompt++; continue; }
    const at = handles.findIndex((open) => open().includes(fact));
    if (at < 0) unreachable.push(fact);
    else opened.set(at, handles[at]!());
  }
  return { inPrompt, unreachable, behindHandle: facts.length - inPrompt - unreachable.length,
    openedChars: [...opened.values()].reduce((sum, text) => sum + text.length, 0) };
}

function conversation(fixture: Fixtures["conversations"][number], pad: string, dir: string): Measured {
  const context = fixture.messages.map((message, index): ReplayEntry => ({ id: `m${index}`, role: message.role,
    text: [message.text, pad.repeat(message.pad ?? 0), message.middle ?? "", pad.repeat(message.padAfter ?? 0)].join(" ").trim() }));
  const excludedIds = new Set<string>();
  const selection = selectReplay(context, { excludedIds });
  const rebuild = { context, transcript: selection.transcript, representedIds: selection.representedIds, excludedIds };
  const results = new ToolResults(Date.now, dir);
  const stored = (id: string) => context.find((entry) => entry.id === id)?.text ?? null;
  const baseline = withDroppedSummary(rebuild);
  const prompt = (entries: readonly ReplayEntry[]) => entries.map((entry) => entry.text).join("\n");
  const before = prompt(baseline);
  const after = prompt(pointerBrief({ ...rebuild, threadId: owner.threadId, readableChars: SESSION_READ_CHARS,
    stored, keep: (text) => results.keep(owner, text).id }, baseline));
  const handles = [
    ...[...after.matchAll(/message_id "([^"]+)"/g)].map((match) => () => (stored(match[1]!) ?? "").slice(0, SESSION_READ_CHARS)),
    ...[...after.matchAll(/tool_result_read id "(r-[0-9a-f-]+)"/g)].map((match) => () => pages(results, match[1]!)),
  ];
  const opened = openFacts(fixture.facts, after, handles);
  return { name: fixture.name, charsBefore: before.length, charsAfter: after.length, openedChars: opened.openedChars, facts: fixture.facts.length,
    inPromptBefore: fixture.facts.filter((fact) => before.includes(fact)).length, inPromptAfter: opened.inPrompt,
    behindHandle: opened.behindHandle, unreachable: opened.unreachable };
}

async function toolResult(fixture: Fixtures["toolResults"][number], dir: string): Promise<Measured> {
  const text = Array.from({ length: fixture.lines }, (_, index) => index === fixture.factLine ? fixture.fact : `${index} ${fixture.line}`).join("\n");
  const saving = new ToolResults(Date.now, dir);
  const after = await boundedAgentResult(text, async (retained, truncated) => saving.save(owner, retained, truncated));
  const restarted = new ToolResults(Date.now, dir);
  const handles = [...after.matchAll(/tool_result_read with id "(r-[0-9a-f-]+)"/g)].map((match) => () => pages(restarted, match[1]!));
  const opened = openFacts([fixture.fact], after, handles);
  return { name: `${fixture.name} (opened after a restart)`, charsBefore: text.length, charsAfter: after.length, openedChars: opened.openedChars, facts: 1,
    inPromptBefore: 1, inPromptAfter: opened.inPrompt, behindHandle: opened.behindHandle, unreachable: opened.unreachable };
}

export async function measure(): Promise<{ conversations: Measured[]; toolResults: Measured[] }> {
  const fixtures = JSON.parse(readFileSync(new URL("./context-savings/fixtures.json", import.meta.url), "utf8")) as Fixtures;
  const root = mkdtempSync(join(tmpdir(), "context-savings-"));
  try {
    return {
      conversations: fixtures.conversations.map((fixture, index) => conversation(fixture, fixtures.padSentence, join(root, `c${index}`))),
      toolResults: await Promise.all(fixtures.toolResults.map((fixture, index) => toolResult(fixture, join(root, `t${index}`)))),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function table(rows: readonly Measured[]): string[] {
  return [
    "| fixture | tokens before | tokens after | tokens to open what was needed | facts | in prompt before | in prompt after | behind a handle | unreachable |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map((row) => `| ${row.name} | ${estimatedTokens(row.charsBefore)} | ${estimatedTokens(row.charsAfter)} | ${estimatedTokens(row.openedChars)} | ${row.facts} | ${row.inPromptBefore} | ${row.inPromptAfter} | ${row.behindHandle} | ${row.unreachable.join(", ") || "none"} |`),
  ];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const found = await measure();
  console.log("Invented fixtures, no model. Tokens are estimated as characters / 4.\n");
  console.log(["New-session replay: today's replay against the pointer brief", ...table(found.conversations), "",
    "Large agents tool result: the whole text against the preview and its handle", ...table(found.toolResults)].join("\n"));
}
