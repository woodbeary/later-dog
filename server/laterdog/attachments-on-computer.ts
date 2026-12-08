import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isAttachmentName } from "./engine-attachments.ts";

export const COMPUTER_ATTACHMENTS = "attachments";
export const COMPUTER_ATTACHMENTS_SHOWN = `~/${COMPUTER_ATTACHMENTS}`;

const NAME = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.[a-z0-9]{1,8}";
const NAMED = new RegExp(`attachments/(${NAME})(?![A-Za-z0-9])`, "g");
const ABSOLUTE = new RegExp(`/[^\\s'"\`;|&<>()$]*?/attachments/(${NAME})(?![A-Za-z0-9])`, "g");
const TAG = /<attached-(?:file|image) path="([^"]*)" name="([^"]*)" \/>/g;

export interface AttachmentComputer {
  computerId?: string;
  exec(command: string, timeoutMs: number): Promise<{ exitCode: number | null; stdout: string }>;
  write(path: string, bytes: Uint8Array): Promise<void>;
}

export interface CommandAttachments {
  owned(name: string): string | null;
  computer(): Promise<AttachmentComputer | null>;
}

export function namedAttachments(command: string): string[] {
  return [...new Set([...command.matchAll(NAMED)].map((match) => match[1]!))];
}

export function pointAtComputer(command: string, home: string, names: readonly string[]): string {
  const placed = new Set(names);
  const there = `${home.replace(/\/+$/, "")}/${COMPUTER_ATTACHMENTS}`;
  return command.replace(ABSOLUTE, (whole, name: string) => placed.has(name) && !whole.startsWith(`${there}/`) ? `${there}/${name}` : whole);
}

export function createAttachmentCarrier(options: { timeoutMs?: number } = {}) {
  const homes = new Map<string, string>();
  const placed = new Set<string>();
  const timeoutMs = options.timeoutMs ?? 30_000;

  const homeOf = async (computer: AttachmentComputer): Promise<string | null> => {
    const known = computer.computerId ? homes.get(computer.computerId) : undefined;
    if (known) return known;
    const asked = await computer.exec(`printf %s "$HOME"`, timeoutMs);
    const home = asked.exitCode === 0 ? asked.stdout.trim() : "";
    if (!home.startsWith("/")) return null;
    if (computer.computerId) homes.set(computer.computerId, home);
    return home;
  };

  return async function carry(command: string, chat: CommandAttachments): Promise<string> {
    const wanted = namedAttachments(command).filter((name) => isAttachmentName(name));
    const owned = wanted.map((name) => ({ name, path: chat.owned(name) })).filter((entry): entry is { name: string; path: string } => entry.path !== null);
    if (!owned.length) return command;
    const computer = await chat.computer();
    if (!computer) return command;
    const home = await homeOf(computer);
    if (!home) return command;
    for (const { name, path } of owned) {
      const key = `${computer.computerId ?? ""}/${name}`;
      if (placed.has(key)) continue;
      await computer.write(`${COMPUTER_ATTACHMENTS}/${name}`, await readFile(path));
      placed.add(key);
    }
    return pointAtComputer(command, home, owned.map((entry) => entry.name));
  };
}

export function computerAttachmentNote(text: string, dir: string): string {
  const lines: string[] = [];
  for (const match of text.matchAll(TAG)) {
    const path = match[1]!;
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (path !== join(dir, name) || !isAttachmentName(name)) continue;
    lines.push(`- ${match[2]}: ${COMPUTER_ATTACHMENTS_SHOWN}/${name}`);
  }
  if (!lines.length) return text;
  return `${text}\n\n[later.dog: on your cloud computer, a command that names an attached file finds it at:\n${[...new Set(lines)].join("\n")}]`;
}
