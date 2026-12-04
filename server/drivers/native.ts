import { appendFileSync } from "node:fs";
import { join } from "node:path";

import { NATIVE_DIR } from "../config.ts";
import { redactSecrets } from "../redact.ts";
import { capThreadLog, currentThreadLogCap } from "../thread-log-rotation.ts";
import { heldThreadLogs } from "../laterdog/held-thread-logs.ts";

export interface NativeEntry { dir: "in" | "out"; source: string; msg: unknown }
let relay: ((threadId: string, entry: NativeEntry) => void) | undefined;
let textLimit: number | null = null;
let byteLimit: number | null = null;

export const CLOUD_NATIVE_LIMITS = { textChars: 4096, maxBytes: 4 * 1024 * 1024 } as const;
const MAX_DEPTH = 64;

export function relayNativeEntries(send: (threadId: string, entry: NativeEntry) => void) {
  relay = send;
}

export function limitNativeLog(limits: { textChars: number; maxBytes: number } | null) {
  const whole = (value: number | undefined, least: number) => typeof value === "number" && Number.isFinite(value) && value >= least ? Math.floor(value) : null;
  textLimit = whole(limits?.textChars, 64);
  byteLimit = whole(limits?.maxBytes, 4096);
}

export function nativeLogCap(threadLogCap: number | null): number | null {
  if (byteLimit === null) return threadLogCap;
  return threadLogCap === null || !Number.isFinite(threadLogCap) || threadLogCap <= 0 ? byteLimit : Math.min(threadLogCap, byteLimit);
}

export function shortenText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit / 2);
  const tail = Math.floor(limit / 4);
  return `${text.slice(0, head)}[${text.length - head - tail} characters left out of the stream log]${text.slice(text.length - tail)}`;
}

export function shortenLongText(value: unknown, limit: number): unknown {
  const seen = new WeakSet<object>();
  const walk = (item: unknown, depth: number): unknown => {
    if (typeof item === "string") return shortenText(item, limit);
    if (!item || typeof item !== "object" || depth >= MAX_DEPTH || seen.has(item)) return item;
    const plain = Array.isArray(item) || Object.getPrototypeOf(item) === Object.prototype || Object.getPrototypeOf(item) === null;
    if (!plain) return item;
    seen.add(item);
    const shortened = Array.isArray(item)
      ? item.map((entry) => walk(entry, depth + 1))
      : Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, walk(entry, depth + 1)]));
    seen.delete(item);
    return shortened;
  };
  return walk(value, 0);
}

export function appendNative(threadId: string, entry: NativeEntry) {
  const safe = { ...entry, msg: redactSecrets(entry.msg) };
  if (relay) { relay(threadId, safe); return; }
  const file = join(NATIVE_DIR, `${threadId}.ndjson`);
  try {
    const msg = textLimit === null ? safe.msg : shortenLongText(safe.msg, textLimit);
    const line = JSON.stringify({ at: new Date().toISOString(), ...safe, msg }) + "\n";
    if (heldThreadLogs.keep(threadId, file, line)) return;
    appendFileSync(file, line, { mode: 0o600 });
    capThreadLog(file, nativeLogCap(currentThreadLogCap()));
  } catch {}
}
