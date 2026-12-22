import { readFileSync, rmSync } from "node:fs";
import { z } from "zod";
import { writeFileAtomic } from "../atomic.ts";
import { noteDiagnostic } from "./diagnostics-journal.ts";

const KEPT_MS = 6 * 60 * 60_000;

const where = { botId: z.string(), threadId: z.string() };
const connector = z.object({ ...where, resumeKey: z.string(), labels: z.array(z.string()) });
const secret = z.object({ ...where, messageId: z.string(), label: z.string(), outcome: z.enum(["provided", "dismissed"]), vaultName: z.string().optional() });
const takeover = z.object({ ...where, messageId: z.string(), prompt: z.string() });
const saved = z.object({ at: z.number(), connector: z.array(connector), secret: z.array(secret), takeover: z.array(takeover) });

export type HeldFollowUps = Omit<z.infer<typeof saved>, "at">;

const nothing = (): HeldFollowUps => ({ connector: [], secret: [], takeover: [] });
const count = (held: HeldFollowUps): number => held.connector.length + held.secret.length + held.takeover.length;
const said = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function saveHeldFollowUps(file: string, held: HeldFollowUps, now = Date.now()): void {
  try {
    if (!count(held)) return rmSync(file, { force: true });
    writeFileAtomic(file, JSON.stringify(saved.parse({ at: now, ...held })), { mode: 0o600 });
    noteDiagnostic("cards.follow-ups-held", { fields: { count: count(held) } });
  } catch (error) {
    noteDiagnostic("cards.follow-ups-unsaved", { note: said(error) });
  }
}

export function takeHeldFollowUps(file: string, now = Date.now()): HeldFollowUps {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
    rmSync(file);
  } catch {
    return nothing();
  }
  try {
    const { at, ...held } = saved.parse(JSON.parse(text));
    return now - at > KEPT_MS ? nothing() : held;
  } catch (error) {
    noteDiagnostic("cards.follow-ups-unreadable", { note: said(error) });
    return nothing();
  }
}
