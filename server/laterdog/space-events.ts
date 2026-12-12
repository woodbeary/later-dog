import { readFileSync } from "node:fs";
import type { HomeSpaceLastDay } from "../../shared/home-space.ts";
import { capThreadLog } from "../thread-log-rotation.ts";
import type { HomeSpace, SpaceLevel } from "./disk-budget.ts";
import { appendHomeHealthLine, HOME_HEALTH_FILE_MAX_BYTES } from "./home-health-log.ts";

export const SPACE_EVENT_WINDOW_MS = 24 * 60 * 60_000;

export type SpaceEventKind = "refused" | "stopped";

const SPACE_EVENT_LINE = /^(\S+) cloud home: space (refused|stopped)\b/;

export interface SpaceEvents {
  refused(what: string): void;
  stopped(what: string): void;
  level(space: HomeSpace, previous: SpaceLevel): void;
  lastDay(): HomeSpaceLastDay;
}

export interface SpaceEventsDeps {
  file: string | null;
  now?: () => number;
  read?: (file: string) => string | null;
  append?: (file: string, line: string, at: Date) => boolean;
  maxBytes?: number;
}

export function spaceEventsInLog(text: string, since: number): Array<{ at: number; kind: SpaceEventKind }> {
  const found: Array<{ at: number; kind: SpaceEventKind }> = [];
  for (const line of text.split("\n")) {
    const match = SPACE_EVENT_LINE.exec(line);
    if (!match) continue;
    const at = Date.parse(match[1]!);
    if (Number.isFinite(at) && at >= since) found.push({ at, kind: match[2] as SpaceEventKind });
  }
  return found;
}

const readText = (file: string) => {
  try { return readFileSync(file, "utf8"); } catch { return null; }
};

const gb = (bytes: number) => `${(Math.max(0, bytes) / 1024 ** 3).toFixed(1)} GB`;

export function levelLine(space: HomeSpace, previous: SpaceLevel): string {
  return `cloud home: space ${space.level} (was ${previous}), ${gb(space.allowanceLeft)} of ${gb(space.workBytes)} left for dogs' work, ${gb(space.freeBytes)} free of ${gb(space.totalBytes)}, ${gb(space.reserve.totalBytes)} kept for later.dog`;
}

export function createSpaceEvents(deps: SpaceEventsDeps): SpaceEvents {
  const now = deps.now ?? Date.now;
  const append = deps.append ?? appendHomeHealthLine;
  const write = (line: string, at: number) => {
    if (deps.file && append(deps.file, line, new Date(at))) capThreadLog(deps.file, deps.maxBytes ?? HOME_HEALTH_FILE_MAX_BYTES);
  };
  const seeded = deps.file ? (deps.read ?? readText)(deps.file) : null;
  let events = seeded ? spaceEventsInLog(seeded, now() - SPACE_EVENT_WINDOW_MS) : [];
  const note = (kind: SpaceEventKind, what: string) => {
    const at = now();
    events.push({ at, kind });
    write(`cloud home: space ${kind}: ${what.replace(/\s+/g, " ").trim()}`, at);
  };
  return {
    refused: (what) => note("refused", what),
    stopped: (what) => note("stopped", what),
    level: (space, previous) => write(levelLine(space, previous), now()),
    lastDay() {
      const since = now() - SPACE_EVENT_WINDOW_MS;
      events = events.filter((event) => event.at >= since);
      return {
        refusals: events.filter((event) => event.kind === "refused").length,
        stops: events.filter((event) => event.kind === "stopped").length,
      };
    },
  };
}

let shared: SpaceEvents | null = null;

export function useSpaceEvents(events: SpaceEvents | null): void {
  shared = events;
}

export function noteSpaceRefusal(what: string): void {
  shared?.refused(what);
}

export function noteSpaceStop(what: string): void {
  shared?.stopped(what);
}

export function spaceEventsLastDay(): HomeSpaceLastDay {
  return shared?.lastDay() ?? { refusals: 0, stops: 0 };
}
