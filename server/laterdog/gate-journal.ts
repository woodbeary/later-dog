import { appendFileSync, mkdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const SHORTENED_KIND = "context.shortened";
export const GATE_MONTH_BYTES = 48 * 1024 * 1024;

export function noteGateShortening(spillDir: string, before: number, after: number, now = new Date()): void {
  if (after >= before || basename(dirname(spillDir)) !== "tool-results") return;
  const dir = join(dirname(dirname(spillDir)), "diagnostics");
  const file = join(dir, `${now.toISOString().slice(0, 7)}.ndjson`);
  const line = `${JSON.stringify({ at: now.toISOString(), source: "home", kind: SHORTENED_KIND, threadId: basename(spillDir), fields: { at: "tool-gate", before, after } })}\n`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let size = 0;
    try { size = statSync(file).size; } catch {}
    if (size + Buffer.byteLength(line) <= GATE_MONTH_BYTES) appendFileSync(file, line, { mode: 0o600 });
  } catch {}
}
