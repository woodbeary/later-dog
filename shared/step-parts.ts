import type { NativeStepOutcome } from "./native-runs.ts";

export interface StepFact { name: string; value: string; long: boolean }
export interface StepPart { text: string; facts: StepFact[]; shortened: boolean }

const CUT_MARK = /\s*\[… preview shortened\]\s*$/;
const PRINTED: ReadonlySet<NativeStepOutcome> = new Set(["command", "check", "cloud"]);
const INPUT_LINE_KEYS = ["command", "cmd", "query", "pattern", "url", "file_path", "filePath", "notebook_path", "path", "question", "prompt", "message"];
const OUTPUT_LINE_KEYS = ["stdout", "output", "aggregatedOutput", "result", "content", "text", "message"];
const LABEL_KEYS = ["label", "title", "name", "text", "path", "filePath", "file_path", "question", "value"];
const BLOCK_TYPES = new Set(["text", "image", "audio", "tool_reference", "resource", "resource_link"]);
const SAYS_NOTHING = new Map<string, ReadonlyArray<unknown>>([["exitCode", [0]], ["exit_code", [0]], ["offset", [0, 1]]]);
const ID_KEY = /^(id|uuid)$|_ids?$|[a-z]Ids?$/;
const QUIET_KEYS = new Set([
  "action", "description", "outputs", "run_in_background", "timeout", "mode", "max_results", "output_mode", "head_limit", "multiline",
  "-n", "-i", "-A", "-B", "-C", "subagent_type", "dangerouslyDisableSandbox", "type", "isAsync", "outputFile", "canReadOutputFile",
  "durationMs", "durationSeconds", "isImage", "structuredPatch", "originalFile", "userModified", "interrupted", "pin", "resolvedModel",
  "mimeType", "media_type", "annotations", "_meta", "isError", "structuredContent",
]);
const NAMES = new Map<string, string>([
  ["prompt", "Asked"], ["question", "Asked"], ["message", "Message"], ["command", "Command"],
  ["old_string", "Find"], ["new_string", "Replace with"], ["old_text", "Find"], ["new_text", "Replace with"], ["replace_all", "Every match"],
  ["content", "Text"], ["offset", "From line"], ["limit", "At most"], ["path", "In"], ["glob", "Files"], ["url", "Page"], ["html_url", "Link"],
  ["query", "Looked for"], ["pattern", "Looked for"], ["bot", "Dog"], ["stderr", "Errors"], ["exitCode", "Exit code"], ["exit_code", "Exit code"],
  ["file_path", "File"], ["filePath", "File"], ["notebook_path", "Notebook"],
]);
const PICTURE = "A picture";
const SOUND = "A sound";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const empty = (): StepPart => ({ text: "", facts: [], shortened: false });

function closeCut(text: string): unknown {
  const closers: string[] = [];
  let inString = false;
  let escaped = false;
  let stringIsKey = false;
  let afterKey = false;
  let expectKey = false;
  for (const char of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === "\"") { inString = false; afterKey = stringIsKey; }
      continue;
    }
    if (char === "\"") { inString = true; stringIsKey = expectKey; expectKey = false; }
    else if (char === "{") { closers.push("}"); expectKey = true; afterKey = false; }
    else if (char === "[") { closers.push("]"); expectKey = false; afterKey = false; }
    else if (char === "}" || char === "]") { closers.pop(); expectKey = false; afterKey = false; }
    else if (char === ",") { expectKey = closers.at(-1) === "}"; afterKey = false; }
    else if (char === ":") { expectKey = false; afterKey = false; }
  }
  let body = inString ? `${escaped ? text.slice(0, -1) : text}"` : text.trimEnd();
  if (inString ? stringIsKey : afterKey) body += ":null";
  else if (body.endsWith(":")) body += "null";
  else if (body.endsWith(",")) body = body.slice(0, -1);
  return JSON.parse(body + closers.reverse().join(""));
}

function readStored(raw: string): { value: unknown; shortened: boolean } {
  const cut = CUT_MARK.test(raw);
  const text = cut ? raw.replace(CUT_MARK, "") : raw;
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed)) return { value: text, shortened: cut };
  try { return { value: JSON.parse(trimmed), shortened: cut }; } catch {}
  try { return { value: closeCut(trimmed), shortened: true }; } catch {}
  return { value: text, shortened: cut };
}

function blocksOf(value: unknown): Array<Record<string, unknown>> | null {
  if (!Array.isArray(value) || !value.length) return null;
  return value.every(item => isRecord(item) && typeof item.type === "string" && BLOCK_TYPES.has(item.type)) ? value as Array<Record<string, unknown>> : null;
}

function blockValue(block: Record<string, unknown>): unknown {
  if (block.type === "text") return block.text;
  if (block.type === "image") return PICTURE;
  if (block.type === "audio") return SOUND;
  if (block.type === "tool_reference") return block.tool_name;
  if (block.type === "resource_link") return block.uri ?? block.name;
  const resource = isRecord(block.resource) ? block.resource : {};
  return resource.text ?? resource.uri;
}

function unwrapped(value: unknown): unknown {
  if (isRecord(value) && blocksOf(value.content)) return unwrapped(value.content);
  const blocks = blocksOf(value);
  if (!blocks) return value;
  const parts = blocks.map(blockValue).filter(part => part !== undefined && part !== null && part !== "");
  if (parts.length === 1) return parts[0];
  return parts.map(part => typeof part === "string" ? part.trimEnd() : factLines(part)).filter(Boolean).join("\n\n");
}

function nameOf(key: string): string {
  const known = NAMES.get(key);
  if (known) return known;
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_\-.\s]+/g, " ").trim().toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : key;
}

function shownKey(key: string, value: unknown): boolean {
  if (QUIET_KEYS.has(key) || ID_KEY.test(key)) return false;
  if (value === false || value === null || value === undefined) return false;
  return !SAYS_NOTHING.get(key)?.includes(value);
}

function labelOf(record: Record<string, unknown>): string {
  for (const key of LABEL_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function said(value: unknown): string {
  if (typeof value === "string") return value.trimEnd();
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (value === true) return "yes";
  if (Array.isArray(value)) return value.map(item => isRecord(item) ? labelOf(item) : said(item)).filter(Boolean).join(", ");
  if (isRecord(value)) return labelOf(value) || factsOf(value).map(fact => `${fact.name} ${fact.value}`).join(", ");
  return "";
}

function factsOf(record: Record<string, unknown>, skip?: string): StepFact[] {
  const facts: StepFact[] = [];
  for (const [key, raw] of Object.entries(record)) {
    if (key === skip || !shownKey(key, raw)) continue;
    const value = said(raw);
    if (!value.trim()) continue;
    facts.push({ name: nameOf(key), value, long: value.includes("\n") || value.length > 120 });
  }
  return facts;
}

function factLines(value: unknown): string {
  if (!isRecord(value)) return said(value);
  return labelOf(value) || factsOf(value).map(fact => `${fact.name}: ${fact.value}`).join("\n");
}

function listText(items: unknown[]): string {
  return items.map(item => {
    if (!isRecord(item)) return said(item);
    const label = factLines(item);
    const link = typeof item.url === "string" && item.url !== label ? [item.url] : [];
    const long = Object.values(item).filter((value): value is string => typeof value === "string" && value.includes("\n") && value.trim() !== label).map(value => value.trimEnd());
    return [label, ...link, ...long].filter(Boolean).join("\n");
  }).filter(Boolean).join("\n\n");
}

function partOf(value: unknown, lineKeys: readonly string[], shortened: boolean): StepPart {
  if (typeof value === "string") return { text: value.trimEnd(), facts: [], shortened };
  if (Array.isArray(value)) return { text: listText(value), facts: [], shortened };
  if (!isRecord(value)) return { text: said(value), facts: [], shortened };
  const key = lineKeys.find(candidate => { const line = value[candidate]; return typeof line === "string" && line.trim().length > 0; });
  return { text: key ? String(value[key]).trimEnd() : "", facts: factsOf(value, key), shortened };
}

function printedPart(value: unknown, shortened: boolean): StepPart {
  if (typeof value === "string") return { text: value.trimEnd(), facts: [], shortened };
  if (isRecord(value)) {
    const key = OUTPUT_LINE_KEYS.find(candidate => value[candidate] !== undefined && value[candidate] !== "");
    if (key) {
      const printed = value[key];
      return { text: typeof printed === "string" ? printed.trimEnd() : JSON.stringify(printed, null, 2), facts: factsOf(value, key), shortened };
    }
  }
  return { text: JSON.stringify(value, null, 2) ?? "", facts: [], shortened };
}

export function stepInputPart(input: string | undefined): StepPart {
  if (!input?.trim()) return empty();
  const { value, shortened } = readStored(input);
  return partOf(unwrapped(value), INPUT_LINE_KEYS, shortened);
}

export function stepOutputPart(output: string | undefined, outcome: NativeStepOutcome): StepPart {
  if (!output?.trim()) return empty();
  const { value, shortened } = readStored(output);
  const shown = unwrapped(value);
  return PRINTED.has(outcome) ? printedPart(shown, shortened) : partOf(shown, OUTPUT_LINE_KEYS, shortened);
}

export function stepPartShown(part: StepPart): boolean {
  return part.text.trim().length > 0 || part.facts.length > 0;
}

export function stepPartCopy(part: StepPart): string {
  return part.text || part.facts.map(fact => `${fact.name}: ${fact.value}`).join("\n");
}
