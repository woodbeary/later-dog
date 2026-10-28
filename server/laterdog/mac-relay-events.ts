import { z } from "zod";
import { MAX_OPTIONS, MAX_QUESTIONS, MAX_QUESTION_TEXT } from "../../shared/ask-question.ts";

export const MAC_RELAY_EVENTS_PER_BATCH = 500;

const text = (max: number) => z.string().max(max);
const id = z.string().min(1).max(200);
const count = z.number().finite().nonnegative();
const helperState = z.enum(["running", "done", "failed", "stopped"]);
const activity = { activity: text(500).optional(), recentActivity: z.array(text(500)).max(20).optional() };
const usage = { toolUses: count.optional(), tokens: count.optional(), durationMs: count.optional() };

const located = { itemId: id.optional(), createdAt: text(40).optional() };

const helperSchema = z.object({
  id,
  toolUseId: id.optional(),
  steps: z.array(z.object({ tool: text(200), summary: text(500).optional() })).max(200).optional(),
  kind: z.enum(["agent", "workflow"]),
  label: text(500),
  state: helperState,
  background: z.boolean(),
  startedAt: count,
  endedAt: count.optional(),
  summary: text(4000).optional(),
  members: z.array(z.object({ id, label: text(500), state: helperState, phase: text(200).optional(), ...activity, ...usage })).max(50).optional(),
  ...activity,
  ...usage,
});

const questionSchema = z.object({
  question: text(MAX_QUESTION_TEXT),
  header: text(120).optional(),
  multiSelect: z.boolean().optional(),
  options: z.array(z.object({ label: text(120), description: text(400).optional() })).max(MAX_OPTIONS),
});

const holder = z.object({ name: text(200), task: text(500).optional() }).optional();

export const relayedEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("content.delta"), streamKind: z.enum(["assistant_text", "reasoning_text"]), delta: text(64_000), summary: z.boolean().optional(), ...located }),
  z.object({ type: z.literal("item.started"), itemType: z.enum(["tool", "reasoning"]), title: text(500).optional(), summary: text(4000).optional(), input: text(64_000).optional(), ...located }),
  z.object({ type: z.literal("item.updated"), itemType: z.enum(["tool", "reasoning"]), tokens: count.nullable().optional(), ...located }),
  z.object({ type: z.literal("item.completed"), itemType: z.enum(["tool", "assistant_text"]), ok: z.boolean().optional(), output: text(128_000).optional(), text: text(200_000).optional(), ...located }),
  z.object({ type: z.literal("thread.token-usage.updated"), input: count, output: count, cachedInput: count.optional(), contextTokens: count.optional(), contextWindow: count.optional(), ...located }),
  z.object({ type: z.literal("runtime.notice"), message: text(4000), ...located }),
  z.object({ type: z.literal("runtime.error"), message: text(4000), ...located }),
  z.object({ type: z.literal("turn.retrying"), attempt: count, delayMs: count, reason: text(1000), ...located }),
  z.object({ type: z.literal("turn.wait_started"), resource: text(200), position: count.optional(), holder, ...located }),
  z.object({ type: z.literal("turn.wait_ended"), resource: text(200), holder, waitedMs: count, outcome: z.enum(["acquired", "gave_up", "parked", "stopped"]), ...located }),
  z.object({
    type: z.literal("request.opened"), requestId: id, requestType: z.enum(["permission", "question"]), tool: text(200), summary: text(4000),
    choices: z.array(text(500)).max(MAX_OPTIONS).optional(), questions: z.array(questionSchema).max(MAX_QUESTIONS).optional(),
    origin: z.enum(["tool", "output"]).optional(), requiresExplicitApproval: z.boolean().optional(), allowSession: z.boolean().optional(), ...located,
  }),
  z.object({ type: z.literal("request.resolved"), requestId: id, behavior: z.enum(["allow", "deny", "answer"]), source: z.enum(["user", "auto", "timeout", "system", "unavailable", "peer"]), ...located }),
  z.object({ type: z.literal("helper.updated"), helper: helperSchema, ...located }),
]).superRefine((event, context) => {
  if (event.type !== "item.completed") return;
  if (event.itemType === "tool" && typeof event.ok !== "boolean") context.addIssue({ code: "custom", message: "a finished tool step says whether it worked" });
  if (event.itemType === "assistant_text" && typeof event.text !== "string") context.addIssue({ code: "custom", message: "a finished reply has its text" });
});

export type RelayedEvent = z.infer<typeof relayedEventSchema>;

export function relayedEvents(raw: readonly unknown[]): { events: RelayedEvent[]; dropped: number } {
  const events: RelayedEvent[] = [];
  for (const candidate of raw.slice(0, MAC_RELAY_EVENTS_PER_BATCH)) {
    const parsed = relayedEventSchema.safeParse(candidate);
    if (parsed.success) events.push(parsed.data);
  }
  return { events, dropped: raw.length - events.length };
}
