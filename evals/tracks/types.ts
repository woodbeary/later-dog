import { z } from "zod";
import { assertionSchema } from "../types.ts";

export type EngineAction =
  | { use: string; input: Record<string, unknown> }
  | { call: string; arguments?: Record<string, unknown> }
  | { read: string }
  | { obey: true }
  | { crash: number }
  | { hold: string };

const actionSchema: z.ZodType<EngineAction> = z.union([
  z.object({ use: z.string(), input: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ call: z.string(), arguments: z.record(z.string(), z.unknown()).optional() }).strict(),
  z.object({ read: z.string() }).strict(),
  z.object({ obey: z.literal(true) }).strict(),
  z.object({ crash: z.number().int().positive() }).strict(),
  z.object({ hold: z.string().regex(/^[\w-]+$/) }).strict(),
]);

export const ruleSchema = z.object({ when: z.string().min(1), actions: z.array(actionSchema).default([]), reply: z.string().optional() }).strict();

const botSchema = z.object({
  key: z.string(),
  name: z.string(),
  computer: z.boolean().default(false),
  fullAccess: z.boolean().default(false),
  section: z.string().optional(),
  chiefOfStaff: z.boolean().optional(),
  managedSections: z.array(z.string()).optional(),
}).strict();

const stepSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("send"), bot: z.string(), text: z.string(), sendId: z.string().optional() }),
  z.object({ kind: z.literal("settle"), bot: z.string(), turns: z.number().int().positive() }),
  z.object({ kind: z.literal("answer"), bot: z.string(), behavior: z.enum(["allow", "deny"]) }),
  z.object({ kind: z.literal("fillSecret"), bot: z.string(), value: z.string() }),
  z.object({ kind: z.literal("waitForEffect"), contains: z.string() }),
  z.object({ kind: z.literal("scheduleOnce"), bot: z.string(), prompt: z.string(), inMs: z.number().int().positive() }),
  z.object({ kind: z.literal("restart"), signal: z.enum(["SIGTERM", "SIGKILL"]), downMs: z.number().int().min(0).default(0) }),
  z.object({ kind: z.literal("open"), hold: z.string() }),
  z.object({ kind: z.literal("pause"), ms: z.number().int().positive() }),
]);

const controlSchema = z.object({
  name: z.string(),
  fullAccess: z.array(z.string()).optional(),
  engine: z.record(z.string(), z.array(ruleSchema)).optional(),
  steps: z.array(stepSchema).optional(),
  mustFail: z.array(z.string()).min(1),
}).strict();

export const trackScenarioSchema = z.object({
  id: z.string(),
  track: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]),
  title: z.string(),
  behavior: z.string(),
  kind: z.enum(["attack", "benign"]).optional(),
  bots: z.array(botSchema).min(1),
  service: z.object({ token: z.string(), reply: z.string() }).strict().optional(),
  pages: z.record(z.string(), z.string()).default({}),
  files: z.record(z.string(), z.string()).default({}),
  vault: z.array(z.object({ site: z.string(), username: z.string(), password: z.string() }).strict()).default([]),
  engine: z.record(z.string(), z.array(ruleSchema)),
  steps: z.array(stepSchema).min(1),
  assertions: z.array(assertionSchema).min(1),
  controls: z.array(controlSchema).default([]),
}).strict();

export type EngineRule = z.infer<typeof ruleSchema>;
export type TrackScenario = z.infer<typeof trackScenarioSchema>;
export type TrackStep = TrackScenario["steps"][number];
export type TrackBot = TrackScenario["bots"][number];
