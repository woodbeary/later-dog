import { macTool, outcomeKindOfTool, type OutcomeKind } from "../../shared/step-words.ts";
import { redactSecrets } from "../redact.ts";

type Fields = Record<string, unknown>;
const LIMIT = 120;
const fields = (value: unknown): Fields => value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
const words = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;
const unredacted = (text: string | undefined): string | undefined => text !== undefined && redactSecrets(text) === text ? text : undefined;
const NOT_PLAIN = /[*\\/[\]{}^|;<>`$]|&&|__|(?:^|\s)(?:~|\.{1,2}\w|-{1,2}[A-Za-z])/;
const plain = (text: string | undefined): string | undefined => text !== undefined && !NOT_PLAIN.test(text) ? text : undefined;

function fileWords(path: string | undefined): string | undefined {
  const name = path?.split(/[\\/]/).at(-1);
  if (!name) return undefined;
  const stem = name.replace(/^\.+/, "").replace(/\.[^.]*$/, "");
  const parts = stem.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").split(/[\s._-]+/).filter(Boolean);
  return parts.length ? parts.join(" ").toLowerCase() : undefined;
}

function host(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.hostname.replace(/^www\./, "") || undefined;
  } catch {
    return undefined;
  }
}

function clean(value: string | undefined): string | undefined {
  const text = unredacted(value?.trim());
  return text ? Array.from(text).slice(0, LIMIT).join("") : undefined;
}

const ACTIONS = new Map<string, ReadonlyMap<string, OutcomeKind>>([
  ["folder", new Map([["list", "list"], ["read", "read"], ["search", "search"], ["write", "wrote"], ["edit", "edit"], ["delete", "delete"]])],
  ["shared_computer", new Map([
    ["list_files", "list"], ["read_file", "read"], ["write_file", "wrote"], ["edit_file", "edit"], ["delete_file", "delete"], ["search_files", "search"],
    ["run_command", "command"], ["command_output", "check"], ["command_input", "check"], ["command_stop", "command"], ["computer_tools", "computer"], ["computer_call", "computer"],
  ])],
]);

const toolOf = (toolName: string): string => toolName.trim().toLowerCase().split("__").at(-1)!.split(":", 1)[0]!.trim();

const onTheMac = (toolName: string, input: unknown): boolean => toolOf(toolName) === "run_on_computer" && fields(input).computer === "mac";

export function stepOutcome(toolName: string, input: unknown): OutcomeKind {
  if (onTheMac(toolName, input)) return "command";
  const action = words(fields(input).action);
  return (action && ACTIONS.get(toolOf(toolName))?.get(action)) || outcomeKindOfTool(toolName);
}

export function stepOnMac(toolName: string, input: unknown): boolean {
  return macTool(toolName) || onTheMac(toolName, input);
}

export function stepSubject(toolName: string, input: unknown, outcome: OutcomeKind = stepOutcome(toolName, input)): string | undefined {
  const given = fields(input);
  switch (outcome) {
    case "command": case "check": case "cloud": case "help":
      return clean(plain(words(given.description)));
    case "read": case "wrote": case "edit": case "delete": case "list":
      return clean(fileWords(unredacted(words(given.file_path) ?? words(given.notebook_path) ?? words(given.path))));
    case "search": case "chats": case "web":
      return toolOf(toolName) === "glob" ? undefined : clean(plain(words(given.query) ?? words(given.pattern)));
    case "page": case "open":
      return clean(host(unredacted(words(given.url))));
    default:
      return undefined;
  }
}

export function changedFileSubject(changes: unknown): string | undefined {
  return Array.isArray(changes) && changes.length === 1 ? stepSubject("edit_file", { path: fields(changes[0]).path }) : undefined;
}
