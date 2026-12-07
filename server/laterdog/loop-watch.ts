import { noteDiagnostic, type DiagnosticDetails } from "./diagnostics-journal.ts";

export const LOOP_HELD_MS = 250;
export const LOOP_HELD_KIND = "timing.loop-held";

export function watchEventLoop(options: { log: (line: string) => void; everyMs?: number; heldMs?: number; now?: () => number; context?: () => string; note?: (kind: string, details: DiagnosticDetails) => void }): () => void {
  const everyMs = options.everyMs ?? 100;
  const heldMs = options.heldMs ?? LOOP_HELD_MS;
  const now = options.now ?? Date.now;
  const note = options.note ?? noteDiagnostic;
  let last = now();
  const timer = setInterval(() => {
    const at = now();
    const held = at - last - everyMs;
    last = at;
    if (held < heldMs) return;
    const during = options.context?.();
    options.log(`event loop held ${Math.round(held)} ms${during ? ` (${during})` : ""}`);
    note(LOOP_HELD_KIND, { fields: { held: Math.round(held / 100) / 10, ...(during ? { during: during.slice(0, 160) } : {}) } });
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
