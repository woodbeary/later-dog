import { screenTouchingTool, TOOL_NAMESPACE } from "../../shared/tool-surface.ts";
import type { TurnScreenRecord } from "../../shared/turn-results.ts";
import { redactSecretsInText } from "../redact.ts";

export const SCREEN_SITES_SHOWN = 8;
export const SCREEN_CONTROLS_SHOWN = 12;
export const SCREEN_CONTROL_CHARS = 60;

export interface ScreenRecordRow {
  kind?: string;
  turnId?: string;
  tool?: { name: string; ok?: boolean; input?: string; output?: string };
}

type Fields = Record<string, unknown>;
type Act = "click" | "key" | "typing" | "secureFill";

interface Call {
  verb: string;
  touches: boolean;
  ok: boolean;
  input: Fields | undefined;
  output: string;
}

const ACTS: Record<string, Act> = {
  click: "click", double_click: "click", right_click: "click", left_click: "click", check: "click", select: "click", select_option: "click", page_click: "click", page_select: "click",
  key: "key", keypress: "key", key_press: "key", press_key: "key", hotkey: "key", press: "key", page_press: "key",
  type: "typing", type_text: "typing", fill: "typing", page_fill: "typing",
  fill_secure_field: "secureFill",
};
const SITE_TOOLS: ReadonlySet<string> = new Set(["open_url", "page_open"]);
const BATCH_TOOLS: ReadonlySet<string> = new Set(["run_actions", "batch"]);
const LISTING_TOOLS: ReadonlySet<string> = new Set(["page_open", "page_read", "page_click", "page_fill", "page_select", "page_press", "page_back", "run_actions"]);

const LISTED_CONTROL = /(?:^|[\s|])(?:link|button|checkbox|radio|switch|tab|menuitem|menuitemcheckbox|menuitemradio|option|treeitem|combobox|textbox|password|select) "([^\n]*?)"(?: checked)?(?: selected)?(?: disabled)?(?: \((?:filled|shows: [^\n]*?)\))? \[(e\d{1,7})\]/g;
const OMITTED = /\[(?:large content|additional data|additional items|additional fields|binary content) omitted\]/;
const MASKED = /•|«redacted|\[redacted\]/i;
const PLACEHOLDER = /«redacted[^»]*»|\[redacted\]/gi;
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Hangul}]/u;

const NOT_A_NAME: readonly RegExp[] = [
  MASKED,
  /javascript:/i,
  /(?:^|\s)\/[\w.~%-]+/,
  /\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\//,
  /(?:^|\s)[^\s/]+\/[^\s/]*[-_.\d]/,
  /[^\s@]+@[^\s@]+\.[^\s@]+/,
  /(?:\d[\s().-]?){6,}/,
  /:\/\//,
  /(?:^|\s)[a-z][a-z0-9+.-]*:(?=\S)/i,
  /^[/#?]/,
  /(?:^|\s)[^\s/]+\.[a-z]{2,}(?::\d+)?[/?#]\S/i,
  /^\S*[/=]\S*$/,
  /\?\S*=/,
  /(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{20,}/i,
];
const ECHO_WINDOW = 12;
const ECHO_CHECKED_CHARS = 200;
const EARLIER_ENTRIES_KEPT = 200;

const record = (value: unknown): Fields | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;

function parsed(text: string | undefined): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function readOutput(output: string | undefined): { text: string; failed: boolean } {
  const value = parsed(output);
  if (value === undefined) return { text: (output ?? "").replace(/\\n/g, "\n").replace(/\\"/g, "\""), failed: false };
  const texts: string[] = [];
  let failed = false;
  const walk = (item: unknown): void => {
    if (typeof item === "string") texts.push(item);
    else if (Array.isArray(item)) item.forEach(walk);
    else {
      const fields = record(item);
      if (!fields) return;
      if (fields.isError === true || fields.is_error === true) failed = true;
      for (const part of [fields.text, fields.result, fields.output]) if (typeof part === "string") texts.push(part);
      Object.values(fields).filter((child) => typeof child === "object").forEach(walk);
    }
  };
  walk(value);
  return { text: texts.join("\n"), failed };
}

const verbOf = (name: string) => name.toLowerCase().replace(TOOL_NAMESPACE, "").replace(/^(?:(?:agent_browser|browser|computer)_)+/, "");

function toCall(row: ScreenRecordRow): Call | undefined {
  const tool = row.tool;
  if (row.kind !== "activity" || !tool?.name) return undefined;
  const verb = verbOf(tool.name);
  const touches = screenTouchingTool(tool.name);
  if (!touches && !LISTING_TOOLS.has(verb)) return undefined;
  const output = readOutput(tool.output);
  return {
    verb,
    touches,
    ok: tool.ok === true && !output.failed,
    input: record(parsed(tool.input)),
    output: output.text,
  };
}

function stepsOf(input: Fields | undefined): Fields[] {
  const steps = input?.steps ?? input?.actions;
  return Array.isArray(steps) ? steps.map(record).filter((step) => step !== undefined) : [];
}

const stepVerb = (step: Fields): string => String(step.action ?? step.type ?? step.tool ?? step.name ?? "").toLowerCase();

const wordsOf = (text: string) => text.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);

const distinctive = (word: string) => word.length >= 5 || (word.length >= 3 && /\p{N}/u.test(word));

interface Entered {
  typed: unknown[];
  queried: string[];
}

function enteredBy(verb: string, input: Fields | undefined): Entered {
  const typed: unknown[] = [];
  const queried: string[] = [];
  if (ACTS[verb] === "typing") typed.push(input?.text ?? input?.value);
  if (BATCH_TOOLS.has(verb)) {
    if (!input) typed.push(undefined);
    for (const step of stepsOf(input)) if (ACTS[stepVerb(step)] === "typing") typed.push(step.text ?? step.value);
  }
  if (SITE_TOOLS.has(verb) && typeof input?.url === "string") {
    try {
      queried.push(...new URL(input.url).searchParams.values());
    } catch {}
  }
  return { typed, queried };
}

interface Guard {
  runs: Set<string>;
  exact: Set<string>;
  words: Set<string>;
  windows: Set<string>;
  typedNow: string;
  seenElsewhere: string;
  unreadable: boolean;
}

const between = (phrases: readonly string[]) => phrases.map((phrase) => ` ${phrase} `).join("\n");

function guardFor(current: readonly Entered[], earlier: readonly Entered[]): Guard {
  const runs = new Set<string>();
  const exact = new Set<string>();
  const words = new Set<string>();
  const windows = new Set<string>();
  const typedNow: string[] = [];
  const seenElsewhere: string[] = [];
  const keep = (text: string, strict: boolean) => {
    const parts = wordsOf(text);
    const phrase = parts.join(" ");
    if (phrase.length < (UNSPACED.test(phrase) ? 2 : 3)) return;
    exact.add(phrase);
    if (strict || parts.length > 1 || distinctive(phrase)) runs.add(phrase);
    if (strict) for (const word of parts) if (distinctive(word)) words.add(word);
    (strict ? typedNow : seenElsewhere).push(phrase);
    for (let at = 0; at + ECHO_WINDOW <= phrase.length; at += 1) windows.add(phrase.slice(at, at + ECHO_WINDOW));
  };
  const kept = earlier.slice(-EARLIER_ENTRIES_KEPT);
  for (const [entries, strict] of [[kept, false], [current, true]] as const) {
    for (const { typed, queried } of entries) {
      for (const value of typed) if (typeof value === "string" && !OMITTED.test(value)) keep(value.replace(PLACEHOLDER, " "), strict);
      for (const value of queried) keep(value, false);
    }
  }
  const unreadable = current.some(({ typed }) => typed.some((value) => typeof value !== "string" || OMITTED.test(value) || MASKED.test(value)));
  return { runs, exact, words, windows, typedNow: between(typedNow), seenElsewhere: between(seenElsewhere), unreadable };
}

function echoes(name: string, guard: Guard): boolean {
  const parts = wordsOf(name.slice(0, ECHO_CHECKED_CHARS));
  const phrase = parts.join(" ");
  if (!phrase) return false;
  if (guard.exact.has(phrase) || parts.some((word) => guard.words.has(word))) return true;
  for (let from = 0; from < parts.length; from += 1) {
    for (let to = from + 1; to <= parts.length; to += 1) if (guard.runs.has(parts.slice(from, to).join(" "))) return true;
  }
  for (let at = 0; at + ECHO_WINDOW <= phrase.length; at += 1) if (guard.windows.has(phrase.slice(at, at + ECHO_WINDOW))) return true;
  if (UNSPACED.test(phrase)) {
    return (phrase.length >= 2 && (guard.typedNow.includes(phrase) || guard.seenElsewhere.includes(phrase))) || [...guard.exact].some((said) => UNSPACED.test(said) && phrase.includes(said));
  }
  if (phrase.length < 3) return false;
  return guard.typedNow.includes(` ${phrase} `) || (parts.length > 1 && guard.seenElsewhere.includes(` ${phrase} `));
}

function shownName(raw: string, guard: Guard): string | undefined {
  const name = raw.replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/\s+/g, " ").trim();
  if (!name || guard.unreadable || redactSecretsInText(name) !== name || NOT_A_NAME.some((shape) => shape.test(name)) || echoes(name, guard)) return undefined;
  return name.length > SCREEN_CONTROL_CHARS ? `${name.slice(0, SCREEN_CONTROL_CHARS - 1).replace(/[\uD800-\uDBFF]$/, "")}…` : name;
}

function siteOf(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  try {
    const { protocol, hostname } = new URL(url);
    if (protocol !== "http:" && protocol !== "https:") return undefined;
    const host = hostname.replace(/^www\./, "");
    return host && host.length <= 253 && redactSecretsInText(host) === host ? host : undefined;
  } catch {
    return undefined;
  }
}

function listed(text: string): Map<string, string> {
  const changes = /^[^\n]* Changes:$/m.test(text.split("\n", 1)[0] ?? "");
  const names = new Map<string, string>();
  for (const line of text.split("\n")) {
    if (changes && !line.startsWith("+ ")) continue;
    for (const [, name, ref] of line.matchAll(LISTED_CONTROL)) names.set(ref!, name!);
  }
  return names;
}

function removedName(text: string, ref: string): string | undefined {
  for (const line of text.split("\n")) {
    if (!line.startsWith("- ")) continue;
    for (const [, name, mark] of line.matchAll(LISTED_CONTROL)) if (mark === ref) return name;
  }
  return undefined;
}

function earlierEntries(rows: readonly ScreenRecordRow[], turnId: string): Entered[] {
  return rows.flatMap((row) => {
    if (row.turnId === turnId || row.kind !== "activity" || !row.tool?.name) return [];
    const verb = verbOf(row.tool.name);
    if (ACTS[verb] !== "typing" && !BATCH_TOOLS.has(verb) && !SITE_TOOLS.has(verb)) return [];
    const entered = enteredBy(verb, record(parsed(row.tool.input)));
    return entered.typed.length || entered.queried.length ? [entered] : [];
  });
}

export function screenRecord(rows: readonly ScreenRecordRow[], turnId: string): TurnScreenRecord | undefined {
  const calls = rows.filter((row) => row.turnId === turnId).flatMap((row) => toCall(row) ?? []);
  if (!calls.length) return undefined;
  const guard = guardFor(calls.map((call) => enteredBy(call.verb, call.input)), earlierEntries(rows, turnId));
  const shown = new Map<string, string | undefined>();
  const listedNames = new Set<string>();
  let listedBeforeSecret: Set<string> | undefined;
  const refs = new Map<string, string>();
  const sites = new Set<string>();
  const controls = new Set<string>();
  const counts: Record<Act, number> = { click: 0, key: 0, typing: 0, secureFill: 0 };
  const press = (ref: unknown, output: string) => {
    if (typeof ref !== "string") return;
    const found = refs.get(ref) ?? removedName(output, ref);
    if (found === undefined || (listedBeforeSecret && !listedBeforeSecret.has(found))) return;
    if (!shown.has(found)) shown.set(found, shownName(found, guard));
    const name = shown.get(found);
    if (name) controls.add(name);
  };
  for (const call of calls) {
    if (ACTS[call.verb] === "secureFill") listedBeforeSecret ??= new Set(listedNames);
    if (!call.ok) continue;
    if (call.touches) {
      const act = ACTS[call.verb];
      if (act) counts[act] += 1;
      if (call.verb === "page_click") press(call.input?.ref, call.output);
      if (SITE_TOOLS.has(call.verb)) {
        const site = siteOf(call.input?.url);
        if (site) sites.add(site);
      }
      if (BATCH_TOOLS.has(call.verb)) {
        for (const step of stepsOf(call.input)) {
          const stepped = ACTS[stepVerb(step)];
          if (stepped) counts[stepped] += 1;
          if (stepVerb(step) === "page_click") press(step.ref, "");
        }
      }
    }
    if (!LISTING_TOOLS.has(call.verb)) continue;
    for (const [ref, name] of listed(call.output)) {
      refs.set(ref, name);
      listedNames.add(name);
    }
  }
  const shownSites = [...sites].slice(0, SCREEN_SITES_SHOWN);
  const shownControls = [...controls].slice(0, SCREEN_CONTROLS_SHOWN);
  const screen: TurnScreenRecord = {
    ...(shownSites.length ? { sites: shownSites } : {}),
    ...(sites.size > shownSites.length ? { moreSites: sites.size - shownSites.length } : {}),
    ...(shownControls.length ? { controls: shownControls } : {}),
    ...(controls.size > shownControls.length ? { moreControls: controls.size - shownControls.length } : {}),
    ...(counts.click ? { clicks: counts.click } : {}),
    ...(counts.key ? { keys: counts.key } : {}),
    ...(counts.typing ? { typing: counts.typing } : {}),
    ...(counts.secureFill ? { secureFills: counts.secureFill } : {}),
  };
  return Object.keys(screen).length ? screen : undefined;
}
