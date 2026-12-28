import { createHash } from "node:crypto";

import { toolDetailPreview } from "../tool-summary.ts";
import { toolArgsDigest } from "./repeated-tool-call.ts";

const DIFFERS_EVERY_RUN: Array<[RegExp, string]> = [
  [/(Command running in background with ID: |was moved to the background \(ID: )[\w-]+/g, "$1"],
  [/(Output is being written to: \S*\/tasks\/)[\w-]+(\.output)/g, "$1$2"],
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

const SHELL_TOOL = /^(bash|shell|execute)$/i;

export function toolInputDigest(input: unknown, tool?: string): string | undefined {
  if (!input || typeof input !== "object" || !SHELL_TOOL.test(tool ?? "")) return toolArgsDigest(input);
  const { description: _wording, ...ran } = input as Record<string, unknown>;
  return toolArgsDigest(ran);
}
