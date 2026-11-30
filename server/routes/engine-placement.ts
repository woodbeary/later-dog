import { z } from "zod";
import { fromLocalTools } from "../request-auth.ts";
import { PlacementRefused, type RemoteEngineChoice } from "../laterdog/engine-placement.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const ENGINE_PLACEMENT_PATH = /^\/api\/bots\/([\w-]+)\/engine-placement$/;

const placementSchema = z.object({ placement: z.enum(["computer", "home"]) }).strict();

export interface EnginePlacementRouteDeps {
  readDefault(): boolean;
  saveDefault(computer: boolean): boolean;
  botExists(botId: string): boolean;
  read(botId: string): RemoteEngineChoice;
  save(botId: string, computer: boolean): RemoteEngineChoice;
}

const wire = (choice: RemoteEngineChoice) => ({
  botId: choice.botId,
  placement: choice.computer ? "computer" : "home",
  fromEnvironment: choice.fromEnvironment,
  ...(choice.required ? { required: true, engines: ["claude", "codex", "grokAgent", "cursorAgent", "laterdogAi", "laterdogGrok", "grok", "openai-compat"] } : { engines: ["claude", "codex"] }),
});

export function createEnginePlacementRoutes(deps: EnginePlacementRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const match = ENGINE_PLACEMENT_PATH.exec(path);
    const isDefault = path === "/api/engine-placement";
    if (!match && !isDefault) return PASS;
    if (method !== "GET" && method !== "PUT") return json(res, 405, { error: "method_not_allowed" });
    if (!auth.scopes.includes("admin") || fromLocalTools(auth)) return json(res, 403, { error: "Only the owner can choose where a dog's engine runs." });
    const botId = match?.[1];
    if (botId && !deps.botExists(botId)) return json(res, 404, { error: "no such bot" });
    const homeChoice = (computer: boolean) => ({ placement: computer ? "computer" : "home" });
    if (method === "GET") return json(res, 200, botId ? wire(deps.read(botId)) : homeChoice(deps.readDefault()));
    const parsed = placementSchema.safeParse(await readBody(req));
    if (!parsed.success) return json(res, 400, { error: 'Send placement: "computer" or "home".' });
    if (!botId) {
      try { return json(res, 200, homeChoice(deps.saveDefault(parsed.data.placement === "computer"))); }
      catch (error) { return json(res, error instanceof PlacementRefused ? 409 : 500, { error: (error as Error).message }); }
    }
    const current = deps.read(botId);
    if (current.required && parsed.data.placement === "home") return json(res, 409, { error: "The cloud home places every dog’s engine on its computer. Change the home-wide placement first." });
    if (current.fromEnvironment && parsed.data.placement === "home") {
      return json(res, 409, { error: "This dog's engine is placed on its computer by the home's environment, so it cannot be changed here." });
    }
    try {
      return json(res, 200, wire(deps.save(botId, parsed.data.placement === "computer")));
    } catch (error) {
      return json(res, 500, { error: (error as Error).message });
    }
  };
}
