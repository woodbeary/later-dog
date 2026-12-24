import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "../atomic.ts";
import { safeModeEnabled, type AppConfig } from "../config.ts";

export const START_MARKER_FILE = "start-attempts.json";
export const FAILED_STARTS_FOR_SAFE_MODE = 3;
export const FAILED_STARTS_WINDOW_MS = 30 * 60_000;
export const HEALTHY_RUN_MS = 2 * 60_000;

const PROBE_EVERY_MS = 1_000;
const PROBE_TIMEOUT_MS = 10_000;
const STOP_SIGNALS = ["SIGTERM", "SIGINT"] as const;

export interface SignalHost {
  on(signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
  removeListener(signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
  listenerCount(signal: NodeJS.Signals): number;
  kill(pid: number, signal: NodeJS.Signals): unknown;
  readonly pid: number;
}

export interface SafeModeOptions {
  now?: () => number;
  host?: SignalHost;
  healthyMs?: number;
  probe?: (url: string) => Promise<unknown>;
  log?: (line: string) => void;
}

export interface SafeMode {
  readonly active: boolean;
  readonly notice: string;
  holds(startedAt: number): boolean;
  answering(url: string): void;
  stopped(): void;
  health(): { safeMode?: boolean };
}

const OFF: SafeMode = { active: false, notice: "", holds: () => false, answering: () => {}, stopped: () => {}, health: () => ({}) };

export function safeModeSwitchedOn(dataDir: string): boolean {
  try {
    return safeModeEnabled(JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8")) as AppConfig);
  } catch {
    return false;
  }
}

export function safeModeNotice(failed: number): string {
  return `later.dog closed soon after starting ${failed} times in a row, so it started in safe mode: you can chat as usual, and routines and other work it starts on its own wait until later.dog next restarts.`;
}

function unclearedStarts(file: string, now: number): number[] {
  try {
    const { starts } = JSON.parse(readFileSync(file, "utf8")) as { starts?: unknown };
    if (!Array.isArray(starts)) return [];
    return starts.filter((at): at is number => typeof at === "number" && at <= now && now - at < FAILED_STARTS_WINDOW_MS);
  } catch {
    return [];
  }
}

const said = (error: unknown): string => error instanceof Error ? error.message : String(error);

async function askServer(url: string): Promise<void> {
  const answer = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
  await answer.arrayBuffer();
}

export function beginStart(dataDir: string, options: SafeModeOptions = {}): SafeMode {
  if (!safeModeSwitchedOn(dataDir)) return OFF;
  const bootedAt = (options.now ?? Date.now)();
  const host: SignalHost = options.host ?? process;
  const probe = options.probe ?? askServer;
  const log = options.log ?? ((line: string) => console.warn(line));
  const healthyMs = options.healthyMs ?? (Number(process.env.LATERDOG_SAFE_MODE_HEALTHY_MS) || HEALTHY_RUN_MS);
  const file = join(dataDir, START_MARKER_FILE);
  const earlier = unclearedStarts(file, bootedAt);
  const active = earlier.length >= FAILED_STARTS_FOR_SAFE_MODE;

  const clear = () => {
    try {
      rmSync(file, { force: true });
    } catch (error) {
      log(`[safe mode] the start notes could not be cleared: ${said(error)}`);
    }
  };

  const onSignal = (signal: NodeJS.Signals) => {
    clear();
    if (host.listenerCount(signal) > 1) return;
    host.removeListener(signal, onSignal);
    host.kill(host.pid, signal);
  };
  for (const signal of STOP_SIGNALS) host.on(signal, onSignal);

  try {
    writeFileAtomic(file, JSON.stringify({ starts: [...earlier, bootedAt].slice(-FAILED_STARTS_FOR_SAFE_MODE) }), { mode: 0o600 });
  } catch (error) {
    log(`[safe mode] this start could not be noted: ${said(error)}`);
  }

  if (active) log(`[safe mode] the last ${earlier.length} starts stopped unexpectedly; this run starts nothing on its own`);

  return {
    active,
    notice: active ? safeModeNotice(earlier.length) : "",
    holds: (startedAt) => active && startedAt < bootedAt,
    answering(url) {
      const ask = () => {
        void probe(url).then(
          () => { setTimeout(clear, healthyMs).unref(); },
          () => { setTimeout(ask, PROBE_EVERY_MS).unref(); },
        );
      };
      ask();
    },
    stopped: clear,
    health: () => ({ safeMode: active }),
  };
}
