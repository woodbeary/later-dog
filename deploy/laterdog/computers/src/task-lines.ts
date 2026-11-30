import type { Refusal } from "./auth";

export const LINE_HEADER = "laterdog-line";
export const NAMED_LINES = ["gate"] as const;
export type NamedLine = (typeof NAMED_LINES)[number];

export type LineChoice = { ok: true; home: string } | { ok: false; refusal: Refusal };

export function chooseLine(home: string, header: string | null): LineChoice {
  const name = header?.trim() ?? "";
  if (!name) return { ok: true, home };
  if ((NAMED_LINES as readonly string[]).includes(name)) return { ok: true, home: `${home}:${name}` };
  return { ok: false, refusal: { status: 400, code: "invalid_line", message: `The ${LINE_HEADER} header may only name ${NAMED_LINES.join(", ")}; leave it out for the home's own line.` } };
}
