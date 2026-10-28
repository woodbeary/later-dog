import { z } from "zod";
import { MAC_RELAY_INBOX_WAIT_MS, type MacRelayQueue } from "../laterdog/mac-relay.ts";
import { MAC_RELAY_EVENTS_PER_BATCH, relayedEvents } from "../laterdog/mac-relay-events.ts";
import { mirrorProfileSchema, type MacRelayMirrors } from "../laterdog/mac-relay-mirrors.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const MAC_RELAY_OWNER_ONLY = "Only the owner's own signed-in Mac can relay its Dev dogs.";
export const MAC_RELAY_JOB_GONE = "No such job, or it already ended.";
export const MAC_RELAY_INBOX_PATH = "/api/mac-relay/inbox";
export const MAC_RELAY_MAX_BOTS = 200;

const MIRROR = /^\/api\/mac-relay\/mirrors\/([\w-]{1,80})$/;
const JOB = /^\/api\/mac-relay\/jobs\/([\w-]{1,80})\/(events|result|fail)$/;
const BOT_ID = /^[\w-]{1,80}$/;

const eventsBody = z.object({ events: z.array(z.unknown()).max(MAC_RELAY_EVENTS_PER_BATCH) }).strict();
const resultBody = z.object({ text: z.string().max(200_000).optional() }).strict();
const failBody = z.object({ message: z.string().min(1).max(2000) }).strict();

export interface MacRelayRouteDeps {
  cloudHome: boolean;
  mayRelay(auth: RequestAuth): boolean;
  queue: MacRelayQueue;
  mirrors: MacRelayMirrors;
  waitMs?: number;
}

export function inboxBotIds(raw: string | null): string[] {
  return [...new Set((raw ?? "").split(",").map((id) => id.trim()).filter((id) => BOT_ID.test(id)))].slice(0, MAC_RELAY_MAX_BOTS);
}

export function createMacRelayRoutes(deps: MacRelayRouteDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    if (!path.startsWith("/api/mac-relay/") || !deps.cloudHome) return PASS;
    const mirror = MIRROR.exec(path);
    const job = JOB.exec(path);
    const inbox = path === MAC_RELAY_INBOX_PATH;
    if (!(mirror && method === "PUT") && !(inbox && method === "GET") && !(job && method === "POST")) return PASS;
    if (!deps.mayRelay(auth)) return json(res, 403, { error: MAC_RELAY_OWNER_ONLY });
    if (mirror) {
      const profile = mirrorProfileSchema.safeParse(await readBody(req, 16_000));
      if (!profile.success) return json(res, 400, { error: "A relayed dog needs a name, and may have a title, description and colour." });
      return json(res, 200, deps.mirrors.ensure(mirror[1]!, profile.data));
    }
    if (inbox) {
      const botIds = inboxBotIds(url.searchParams.get("bots")).filter((botId) => deps.mirrors.isRelayBot(botId));
      const seconds = Number(url.searchParams.get("wait") ?? "0");
      const waitMs = Math.min(deps.waitMs ?? MAC_RELAY_INBOX_WAIT_MS, Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0);
      const gone = new AbortController();
      res.once("close", () => gone.abort());
      const items = await deps.queue.inbox(botIds, waitMs, gone.signal);
      if (res.destroyed || res.writableEnded) return;
      return json(res, 200, { items });
    }
    const [, jobId, action] = job!;
    if (action === "events") {
      const parsed = eventsBody.safeParse(await readBody(req, 4_000_000));
      if (!parsed.success) return json(res, 400, { error: `Relay events come as { events: [...] }, at most ${MAC_RELAY_EVENTS_PER_BATCH} at a time.` });
      const { events, dropped } = relayedEvents(parsed.data.events);
      return deps.queue.pushEvents(jobId!, events) ? json(res, 200, { ok: true, dropped }) : json(res, 404, { error: MAC_RELAY_JOB_GONE });
    }
    if (action === "result") {
      const parsed = resultBody.safeParse(await readBody(req, 256_000));
      if (!parsed.success) return json(res, 400, { error: "A relay result may carry the reply's text." });
      return deps.queue.completeJob(jobId!, parsed.data.text) ? json(res, 200, { ok: true }) : json(res, 404, { error: MAC_RELAY_JOB_GONE });
    }
    const parsed = failBody.safeParse(await readBody(req, 16_000));
    if (!parsed.success) return json(res, 400, { error: "A relay failure needs a message." });
    return deps.queue.failJob(jobId!, parsed.data.message) ? json(res, 200, { ok: true }) : json(res, 404, { error: MAC_RELAY_JOB_GONE });
  };
}
