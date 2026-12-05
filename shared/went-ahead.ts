export interface WentAheadEntry {
  tool: string;
  action: string;
  skipped: string;
  detail?: string;
  reason?: string;
  at: number;
}

export interface WentAheadView {
  label: string;
  entries: WentAheadEntry[];
}

const OLD_ROW = /^Full access, so it went ahead without asking: (.*?)(?: \((.*)\))?\.$/s;
const SHORT_ACTION = 56;

export function clipWords(text: string, most: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > most ? `${line.slice(0, most - 1).trimEnd()}…` : line;
}

export function wentAheadLabel(entries: readonly WentAheadEntry[]): string {
  if (entries.length === 1) return `Without asking · ${clipWords(entries[0]!.action, SHORT_ACTION)}`;
  return `${entries.length} without asking`;
}

export function wentAheadView(tool: { name?: string; wentAhead?: WentAheadEntry[] } | undefined, at = 0): WentAheadView | null {
  if (tool?.wentAhead?.length) return { label: wentAheadLabel(tool.wentAhead), entries: tool.wentAhead };
  const text = tool?.name?.startsWith("notice:") ? tool.name.slice("notice:".length).trim() : "";
  const old = OLD_ROW.exec(text);
  if (!old) return null;
  const entry: WentAheadEntry = { tool: "", action: old[1]!, skipped: "", ...(old[2] ? { detail: old[2] } : {}), at };
  return { label: wentAheadLabel([entry]), entries: [entry] };
}
