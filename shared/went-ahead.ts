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

export interface WentAheadRun {
  entry: WentAheadEntry;
  times: number;
}

type WentAheadTool = { name?: string; wentAhead?: WentAheadEntry[] };

const OLD_ROW = /^Full access, so it went ahead without asking: (.*?)(?: \((.*)\))?\.$/s;
const SHORT_ACTION = 56;
export const MOST_WENT_AHEAD_ENTRIES = 40;

export function clipWords(text: string, most: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > most ? `${line.slice(0, most - 1).trimEnd()}…` : line;
}

export function wentAheadLabel(entries: readonly WentAheadEntry[]): string {
  if (entries.length === 1) return `Without asking · ${clipWords(entries[0]!.action, SHORT_ACTION)}`;
  return `${entries.length} without asking`;
}

export function wentAheadView(tool: WentAheadTool | undefined, at = 0): WentAheadView | null {
  if (tool?.wentAhead?.length) return { label: wentAheadLabel(tool.wentAhead), entries: tool.wentAhead };
  const text = tool?.name?.startsWith("notice:") ? tool.name.slice("notice:".length).trim() : "";
  const old = OLD_ROW.exec(text);
  if (!old) return null;
  const entry: WentAheadEntry = { tool: "", action: old[1]!, skipped: "", ...(old[2] ? { detail: old[2] } : {}), at };
  return { label: wentAheadLabel([entry]), entries: [entry] };
}

export function foldWentAhead<T extends { role: string; at: number; tool?: WentAheadTool }>(messages: readonly T[]): T[] {
  const kept: T[] = [];
  const turns: { place: number; rows: number; entries: WentAheadEntry[] }[] = [];
  let open: (typeof turns)[number] | null = null;
  for (const message of messages) {
    if (message.role === "user") open = null;
    const view = wentAheadView(message.tool, message.at);
    if (!view) {
      kept.push(message);
    } else if (open) {
      open.rows += 1;
      open.entries.push(...view.entries);
    } else {
      open = { place: kept.length, rows: 1, entries: [...view.entries] };
      turns.push(open);
      kept.push(message);
    }
  }
  for (const { place, rows, entries } of turns) {
    if (rows === 1) continue;
    const first = kept[place]!;
    const wentAhead = entries.slice(-MOST_WENT_AHEAD_ENTRIES);
    kept[place] = { ...first, tool: { ...first.tool, name: `notice: ${wentAheadLabel(wentAhead)}`, wentAhead } };
  }
  return kept;
}

export function wentAheadRuns(entries: readonly WentAheadEntry[]): WentAheadRun[] {
  const runs: WentAheadRun[] = [];
  for (const entry of entries) {
    const last = runs.at(-1);
    if (last && last.entry.tool === entry.tool && last.entry.action === entry.action && last.entry.detail === entry.detail) last.times += 1;
    else runs.push({ entry, times: 1 });
  }
  return runs;
}
