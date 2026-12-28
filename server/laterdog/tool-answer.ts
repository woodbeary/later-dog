import { createHash } from "node:crypto";

import { toolDetailPreview } from "../tool-summary.ts";
import { toolArgsDigest } from "./repeated-tool-call.ts";

const DIFFERS_EVERY_RUN: Array<[RegExp, string]> = [
  [/(background \(ID: |with ID: )[\w-]+/g, "$1"],
  [/\/tasks\/[\w-]+\.output/g, "/tasks/.output"],
  [/(\/pi-[a-z]+-)[0-9a-f]{16}(\.log)/g, "$1$2"],
  [/(Nothing changed on screen in )[\d.]+( s)/g, "$1$2"],
];

function answerDigest(said: unknown): string | undefined {
  const whole = typeof said === "string" ? said.trim() : JSON.stringify(said);
  if (!whole) return undefined;
  const steady = DIFFERS_EVERY_RUN.reduce((text, [pattern, kept]) => text.replace(pattern, kept), whole);
  return createHash("sha256").update(steady).digest("hex");
}

export function toolAnswer(raw: unknown, said: unknown = raw): { output: string | undefined; answerDigest: string | undefined } {
  return { output: toolDetailPreview(raw), answerDigest: answerDigest(said) };
}

export function toolInputDigest(input: unknown): string | undefined {
  if (!input || typeof input !== "object" || typeof (input as { command?: unknown }).command !== "string") return toolArgsDigest(input);
  const { description: _wording, ...ran } = input as Record<string, unknown>;
  return toolArgsDigest(ran);
}
