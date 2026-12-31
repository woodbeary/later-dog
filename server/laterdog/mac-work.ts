import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

export const MAC_WORK_KEEP = 2000;
const DAY_MS = 24 * 60 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BEFORE_THE_PROGRAM = new Set(["cd", "pushd", "export", "source", ".", "set"]);
export const MAC_PROGRAMS: ReadonlySet<string> = new Set(`
  ansible awk bash blender brew bun bundle bunx cargo cat cmake codesign cp curl date deno df ditto docker du eas echo electron-builder
  eslint expo fastlane ffmpeg ffprobe file find git gh go gradle grep head jest ls make mdfind mkdir mocha mv mvn node
  notarytool npm npx open osascript otool pbcopy pbpaste pip pip3 playwright plutil pnpm pod ps pytest python python3 rg rm rsync
  ruby rustc say scp screencapture security sed sh simctl sips sleep sort ssh strings swift tail tar tsc uniq unzip uv vitest wc
  wget whisper xcodebuild xcrun yarn zip zsh defaults
`.split(/\s+/).filter(Boolean));

function listed(name: unknown): string {
  return typeof name === "string" && MAC_PROGRAMS.has(name) ? name : "other";
}

export interface MacWorkEntry {
  at: number;
  dog: string;
  program: string;
  computer?: string;
  sentAway?: boolean;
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
  const masked = command.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, "_");
  for (const step of masked.split(/&&|;|\n/)) {
    if (step.trim().startsWith("#")) continue;
    for (const word of step.trim().split(/\s+/)) {
      if (!word || /^[A-Za-z_]\w*\+?=/.test(word) || word.startsWith("-") || /^\d+$/.test(word)) continue;
      const name = word.split("/").at(-1)!.toLowerCase();
      if (["nice", "nohup", "time", "env", "exec", "heavy.sh"].includes(name)) continue;
      if (BEFORE_THE_PROGRAM.has(name)) break;
      return listed(name);
    }
  }
  return "other";
}

function clean(row: MacWorkEntry): MacWorkEntry {
  return {
    at: row.at,
    dog: row.dog,
    program: listed(row.program),
    ...(typeof row.computer === "string" && UUID.test(row.computer) ? { computer: row.computer } : {}),
    ...(row.sentAway ? { sentAway: true } : {}),
    ...(row.long === true ? { long: true } : {}),
    ...(row.anyway === true ? { anyway: true } : {}),
    ...(Number.isFinite(row.load) ? { load: row.load } : {}),
  };
}

function saved(file: string): MacWorkEntry[] {
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch { return []; }
  return text.split("\n").flatMap((line) => {
    try {
      const row = JSON.parse(line) as MacWorkEntry;
      return typeof row?.at === "number" && typeof row.dog === "string" ? [clean(row)] : [];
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
      const row = clean({ at: now(), ...entry });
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
    lastDay(computers?: ReadonlySet<string>): MacWorkDay | null {
      const rows = entries.filter((row) => now() - row.at < DAY_MS && (!computers || !row.computer || computers.has(row.computer)));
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
