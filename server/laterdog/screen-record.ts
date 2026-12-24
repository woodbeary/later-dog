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
  bare: string;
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

const NOT_A_NAME: readonly RegExp[] = [
  /•|«redacted|\[redacted\]/i,
  /[^\s@]+@[^\s@]+\.[^\s@]+/,
  /(?:\d[\s().-]?){6,}/,
  /:\/\//,
  /(?:^|\s)[a-z][a-z0-9+.-]*:(?=\S)/i,
  /^[/#?]/,
  /(?:^|\s)\/[\w.~%-]+\//,
  /(?:^|\s)[^\s/]+\.[a-z]{2,}(?::\d+)?[/?#]\S/i,
  /^\S*[/=]\S*$/,
  /\?\S*=/,
  /(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{20,}/i,
];
const ECHO_WINDOW = 12;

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
      if (typeof fields.text === "string") texts.push(fields.text);
      else Object.values(fields).filter((child) => typeof child === "object").forEach(walk);
    }
  };
  walk(value);
  return { text: texts.join("\n"), failed };
}

const bareName = (name: string) => name.toLowerCase().replace(TOOL_NAMESPACE, "");

function toCall(row: ScreenRecordRow): Call | undefined {
  const tool = row.tool;
  if (row.kind !== "activity" || !tool?.name) return undefined;
  const bare = bareName(tool.name);
  const touches = screenTouchingTool(tool.name);
  if (!touches && !LISTING_TOOLS.has(bare)) return undefined;
  const output = readOutput(tool.output);
  return {
    bare,
    verb: bare.replace(/^(?:(?:agent_browser|browser|computer)_)+/, ""),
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

const normal = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

interface Typed {
  texts: string[];
  unreadable: boolean;
}

function typedText(calls: readonly Call[]): Typed {
  const texts: string[] = [];
  let unreadable = false;
  const take = (value: unknown) => {
    if (typeof value !== "string" || OMITTED.test(value)) unreadable = true;
    else texts.push(normal(value));
  };
  for (const call of calls) {
    if (ACTS[call.verb] === "typing") take(call.input?.text ?? call.input?.value);
    if (BATCH_TOOLS.has(call.verb)) {
      if (!call.input) unreadable = true;
      for (const step of stepsOf(call.input)) if (ACTS[stepVerb(step)] === "typing") take(step.text ?? step.value);
    }
    if (SITE_TOOLS.has(call.verb) && typeof call.input?.url === "string") {
      try {
        for (const value of new URL(call.input.url).searchParams.values()) texts.push(normal(value));
      } catch {}
    }
  }
  return { texts: texts.filter((text) => text.length >= 3), unreadable };
}

function echoes(name: string, typed: string): boolean {
  if (name.includes(typed)) return true;
  if (name.length >= 4 && ` ${typed} `.includes(` ${name} `)) return true;
  for (let at = 0; at + ECHO_WINDOW <= typed.length; at += 1) {
    if (name.includes(typed.slice(at, at + ECHO_WINDOW))) return true;
  }
  return false;
}

function shownName(raw: string, typed: Typed): string | undefined {
  const name = raw.replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/\s+/g, " ").trim();
  if (!name || typed.unreadable || redactSecretsInText(name) !== name || NOT_A_NAME.some((shape) => shape.test(name))) return undefined;
  if (typed.texts.some((text) => echoes(normal(name), text))) return undefined;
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

export function screenRecord(rows: readonly ScreenRecordRow[], turnId: string): TurnScreenRecord | undefined {
  const calls = rows.filter((row) => row.turnId === turnId).flatMap((row) => toCall(row) ?? []);
  const typed = typedText(calls);
  const refs = new Map<string, string>();
  const sites = new Set<string>();
  const controls = new Set<string>();
  const counts: Record<Act, number> = { click: 0, key: 0, typing: 0, secureFill: 0 };
  const press = (ref: unknown, output: string) => {
    if (typeof ref !== "string") return;
    const found = refs.get(ref) ?? removedName(output, ref);
    const name = found === undefined ? undefined : shownName(found, typed);
    if (name) controls.add(name);
  };
  for (const call of calls) {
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
    if (LISTING_TOOLS.has(call.bare)) for (const [ref, name] of listed(call.output)) refs.set(ref, name);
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
