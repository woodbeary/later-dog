import { createHash } from "node:crypto";

import { toolDetailPreview } from "../tool-summary.ts";

function answerDigest(raw: unknown): string | undefined {
  const whole = typeof raw === "string" ? raw.trim() : JSON.stringify(raw);
  return whole ? createHash("sha256").update(whole).digest("hex") : undefined;
}

export function toolAnswer(raw: unknown): { output: string | undefined; answerDigest: string | undefined } {
  return { output: toolDetailPreview(raw), answerDigest: answerDigest(raw) };
}
