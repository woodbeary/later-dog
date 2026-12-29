import { z, type ZodError } from "zod";
import { fromLocalTools } from "../request-auth.ts";
import { TASK_IN_TASK } from "../laterdog/dog-tasks.ts";
import { swarmHeldText, type SwarmHold } from "../laterdog/swarm-hold.ts";
import { MAX_PARALLEL, START_SWARM_PATH, startSwarmInput, SWARM_SETTINGS_PATH, type StartSwarmInput, type SwarmRecord, type SwarmSetting } from "../laterdog/swarm.ts";
import type { BotRecord } from "../store.ts";
import type { InternalRouteHandler } from "./internal.ts";
import { PASS, type RouteHandler } from "./table.ts";

export type SwarmStart = { ok: true; record: SwarmRecord; text: string } | { ok: false; status: number; error: string };

export interface SwarmRouteDeps {
  active(capability: unknown): boolean;
  chosen(sender: BotRecord): boolean;
  insideTask(sender: BotRecord, threadId: string): boolean;
  turnHold(threadId: string): SwarmHold | undefined;
  start(sender: BotRecord, threadId: string, input: StartSwarmInput): SwarmStart;
}

function problems(error: ZodError): string {
  return `Check the request: ${error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ")}`;
}

export const SWARM_OFF = "Swarm mode is off for this dog. Start up to 5 tasks with start_tasks instead, or do the work here.";

export function createSwarmRoute(deps: SwarmRouteDeps): InternalRouteHandler {
  return async ({ res, path, method, json, readBody, capability, sender, threadId }) => {
    if (method !== "POST" || path !== START_SWARM_PATH) return PASS;
    if (!deps.active(capability)) return json(res, 401, { error: "the internal turn capability has expired" });
    if (!deps.chosen(sender)) return json(res, 409, { error: SWARM_OFF });
    const parsed = startSwarmInput.safeParse(await readBody());
    if (!parsed.success) return json(res, 400, { error: problems(parsed.error) });
    if (deps.insideTask(sender, threadId)) return json(res, 409, { error: TASK_IN_TASK });
    const hold = deps.turnHold(threadId);
    if (hold) return json(res, 409, { error: swarmHeldText(hold) });
    const started = deps.start(sender, threadId, parsed.data);
    if (!started.ok) return json(res, started.status, { error: started.error });
    return json(res, 200, { swarm: started.record.id, parts: started.record.parts.length, text: started.text });
  };
}

const settingSchema = z.object({
  enabled: z.boolean(),
  bots: z.array(z.string().regex(/^[\w-]{1,128}$/)).max(500).optional(),
  parallel: z.number().int().min(1).max(MAX_PARALLEL).optional(),
  perSwarm: z.number().int().min(1).max(MAX_PARALLEL).optional(),
}).strict();

export interface SwarmSettingDeps {
  read(): SwarmSetting;
  save(setting: SwarmSetting): SwarmSetting;
  open(): readonly SwarmRecord[];
  recent(): readonly SwarmRecord[];
}

const summary = (record: SwarmRecord) => ({
  id: record.id, botId: record.botId, goal: record.goal, startedAt: record.startedAt, deadline: record.deadline,
  parts: record.parts.reduce<Record<string, number>>((counts, part) => ({ ...counts, [part.state]: (counts[part.state] ?? 0) + 1 }), {}),
  ...(record.gatheredAt === undefined ? {} : { gatheredAt: record.gatheredAt }),
  ...(record.stoppedAt === undefined ? {} : { stoppedAt: record.stoppedAt }),
  failed: record.parts.filter((part) => part.state === "failed").slice(0, 10).map((part) => ({ title: part.title, error: part.error ?? "no reply" })),
});

export function createSwarmSettingRoutes(deps: SwarmSettingDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== SWARM_SETTINGS_PATH) return PASS;
    if (method !== "GET" && method !== "PUT") return json(res, 405, { error: "method_not_allowed" });
    if (!auth.scopes.includes("admin") || fromLocalTools(auth)) return json(res, 403, { error: "Only the owner can turn swarm mode on or off." });
    if (method === "PUT") {
      const parsed = settingSchema.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: `Send enabled: true or false, and optionally bots (dog ids), parallel and perSwarm (1 to ${MAX_PARALLEL}).` });
      const current = deps.read();
      deps.save({ ...current, ...parsed.data, ...(parsed.data.bots ? {} : { bots: undefined }) });
    }
    return json(res, 200, { ...deps.read(), swarms: deps.open().map(summary), recent: deps.recent().map(summary) });
  };
}
