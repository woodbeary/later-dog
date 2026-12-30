import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { redactSecretsInText } from "../../shared/redact.ts";

export const MAC_WORK_KEEP = 2000;
const DAY_MS = 24 * 60 * 60_000;
const LEAD = /^(?:(?:cd|source)\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*|(?:export\s+)?[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s;&|]*)\s*(?:;|&&)?\s*|(?:nice(?:\s+-n\s+\d+)?|nohup|time|env|exec)\s+|#[^\n]*\n\s*)/;

export interface MacWorkEntry {
  at: number;
  dog: string;
  program: string;
  sentAway?: "build-or-test" | "mac-busy";
  long?: boolean;
  anyway?: boolean;
  load?: number;
}

export interface MacWorkCounts { commands: number; long: number; sent_to_cloud: number; ran_on_mac_anyway: number }

export interface MacWorkDay extends MacWorkCounts {
  peak_load_per_core?: number;
  long_programs: Record<string, number>;
  by_dog: Record<string, MacWorkCounts>;
}

export function macProgram(command: string): string {
  let rest = redactSecretsInText(command).trim();
  for (let before = ""; before !== rest;) {
    before = rest;
    rest = rest.replace(LEAD, "");
  }
  const name = /^["']?([^\s"';&|()<>]+)/.exec(rest)?.[1]?.split("/").pop() ?? "";
  return /^[A-Za-z][\w.+-]{0,31}$/.test(name) ? name : "other";
}

function saved(file: string): MacWorkEntry[] {
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch { return []; }
  return text.split("\n").flatMap((line) => {
    try {
      const row = JSON.parse(line) as MacWorkEntry;
      return typeof row?.at === "number" && typeof row.dog === "string" && typeof row.program === "string" ? [row] : [];
    } catch {
      return [];
    }
  });
}

export function createMacWork(options: { file?: string; now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  let entries = options.file ? saved(options.file).slice(-MAC_WORK_KEEP) : [];
  const lines = (rows: MacWorkEntry[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

  return {
    add(entry: Omit<MacWorkEntry, "at">): void {
      const row = { at: now(), ...entry };
      entries.push(row);
      const trim = entries.length > MAC_WORK_KEEP;
      if (trim) entries = entries.slice(-Math.floor(MAC_WORK_KEEP * 0.75));
      if (!options.file) return;
      try {
        if (trim) writeFileSync(options.file, lines(entries), { mode: 0o600 });
        else appendFileSync(options.file, lines([row]), { mode: 0o600 });
      } catch (error) {
        console.warn(`mac work: could not save (${(error as NodeJS.ErrnoException).code ?? "unknown"})`);
      }
    },
    lastDay(): MacWorkDay | null {
      const rows = entries.filter((row) => now() - row.at < DAY_MS);
      if (!rows.length) return null;
      const none = (): MacWorkCounts => ({ commands: 0, long: 0, sent_to_cloud: 0, ran_on_mac_anyway: 0 });
      const day: MacWorkDay = { ...none(), long_programs: {}, by_dog: {} };
      const dogs = new Map<string, MacWorkCounts>();
      const programs = new Map<string, number>();
      for (const row of rows) {
        const dog = dogs.get(row.dog) ?? none();
        dogs.set(row.dog, dog);
        for (const counts of [day, dog]) {
          if (row.sentAway) counts.sent_to_cloud++;
          else {
            counts.commands++;
            if (row.long) counts.long++;
            if (row.anyway) counts.ran_on_mac_anyway++;
          }
        }
        if (row.long && !row.sentAway) programs.set(row.program, (programs.get(row.program) ?? 0) + 1);
        if (row.load !== undefined) day.peak_load_per_core = Math.max(day.peak_load_per_core ?? 0, row.load);
      }
      day.long_programs = Object.fromEntries([...programs].sort((a, b) => b[1] - a[1]).slice(0, 8));
      day.by_dog = Object.fromEntries(dogs);
      return day;
    },
  };
}
