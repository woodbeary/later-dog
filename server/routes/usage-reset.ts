import { z } from "zod";
import type { UsageResetOutcome } from "../../shared/usage-reset.ts";
import { UsageResetError } from "../laterdog/usage-reset.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface UsageResetRouteDeps {
  redeemer(instanceId: string): ((attemptId: string) => Promise<UsageResetOutcome>) | undefined;
  reread(instanceId: string, outcome: UsageResetOutcome): Promise<void>;
}

const resetRequest = z.object({
  instanceId: z.string().min(1).max(200),
  attemptId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
});

export function createUsageResetRoutes(deps: UsageResetRouteDeps): RouteHandler {
  const redeeming = new Set<string>();
  const unsettled = new Map<string, string>();
  return async ({ req, res, path, method, json, readBody }) => {
    if (path !== "/api/plan-usage/reset" || method !== "POST") return PASS;
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      return json(res, 415, { error: "content-type must be application/json" });
    }
    const body = resetRequest.safeParse(await readBody(req, 4_096));
    if (!body.success) return json(res, 400, { error: "instanceId and attemptId are required" });
    const { instanceId, attemptId } = body.data;
    const redeem = deps.redeemer(instanceId);
    if (!redeem) return json(res, 409, { error: "This account cannot use a reset from here." });
    if (redeeming.has(instanceId)) return json(res, 409, { error: "A reset is already being used on this account." });
    redeeming.add(instanceId);
    const attempt = unsettled.get(instanceId) ?? attemptId;
    unsettled.set(instanceId, attempt);
    res.setHeader("cache-control", "no-store");
    try {
      const outcome = await redeem(attempt);
      unsettled.delete(instanceId);
      await deps.reread(instanceId, outcome).catch(() => undefined);
      return json(res, 200, { outcome });
    } catch (error) {
      if (!(error instanceof UsageResetError)) throw error;
      return json(res, 502, { error: error.message });
    } finally {
      redeeming.delete(instanceId);
    }
  };
}
