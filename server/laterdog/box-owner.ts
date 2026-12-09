import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "../routes/table.ts";
import { computersConnection, computersKey } from "./cloud-computers.ts";
import { homePlaceHeaders } from "./home-place-header.ts";

const DOG = "[\\w-]{1,64}";
const COMPUTER = "[A-Za-z0-9_-]{1,64}";
const MOVE_TIMEOUT_MS = 20 * 60_000;
const CALL_TIMEOUT_MS = 120_000;
const ANSWER_LIMIT = 4 * 1024 * 1024;

export interface BoxOwnerCall { method: "GET" | "POST" | "DELETE"; path: string; timeoutMs: number }

const ALLOWED: Array<{ method: BoxOwnerCall["method"]; pattern: RegExp; timeoutMs: number }> = [
  { method: "GET", pattern: /^$/, timeoutMs: CALL_TIMEOUT_MS },
  { method: "POST", pattern: /^$/, timeoutMs: CALL_TIMEOUT_MS },
  { method: "GET", pattern: /^\/moves$/, timeoutMs: CALL_TIMEOUT_MS },
  { method: "POST", pattern: new RegExp(`^/moves/${DOG}/from/${COMPUTER}$`), timeoutMs: MOVE_TIMEOUT_MS },
  { method: "GET", pattern: /^\/retirement$/, timeoutMs: CALL_TIMEOUT_MS },
  { method: "GET", pattern: /^\/profiles$/, timeoutMs: CALL_TIMEOUT_MS },
  { method: "POST", pattern: new RegExp(`^/desktops/${DOG}$`), timeoutMs: CALL_TIMEOUT_MS * 3 },
  { method: "DELETE", pattern: new RegExp(`^/desktops/${DOG}$`), timeoutMs: CALL_TIMEOUT_MS * 3 },
  { method: "POST", pattern: new RegExp(`^/desktops/${DOG}/save$`), timeoutMs: CALL_TIMEOUT_MS * 3 },
  { method: "GET", pattern: new RegExp(`^/desktops/${DOG}/screenshot$`), timeoutMs: CALL_TIMEOUT_MS },
  { method: "POST", pattern: new RegExp(`^/desktops/${DOG}/run$`), timeoutMs: CALL_TIMEOUT_MS * 3 },
];
const RUN_BODY_LIMIT = 70_000;

export function boxOwnerCall(method: string, path: string): BoxOwnerCall | undefined {
  const match = /^\/api\/laterdog\/box(\/.*)?$/.exec(path);
  if (!match) return undefined;
  const rest = match[1] ?? "";
  const allowed = ALLOWED.find((entry) => entry.method === method && entry.pattern.test(rest));
  return allowed ? { method: allowed.method, path: `/box${rest}`, timeoutMs: allowed.timeoutMs } : undefined;
}

export function createBoxOwnerRoutes(deps: { allowed(auth: RequestAuth): boolean; send?: typeof fetch }): RouteHandler {
  const send = deps.send ?? fetch;
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (!/^\/api\/laterdog\/box(\/|$)/.test(path)) return PASS;
    if (!deps.allowed(auth)) return json(res, 403, { error: "Only the owner can manage the personal box." });
    res.setHeader("cache-control", "no-store");
    const call = boxOwnerCall(method, path);
    if (!call) return json(res, 404, { error: "No such personal box action." });
    const body = call.path.endsWith("/run") ? await readBody(req, RUN_BODY_LIMIT).catch(() => null) : undefined;
    if (body === null) return json(res, 400, { error: "Send a JSON body with a command." });
    const connection = computersConnection();
    if (!connection) return json(res, 409, { error: "later.dog's own cloud computers are not set up on this installation." });
    let response: Response;
    try {
      response = await send(`${connection.api}${call.path}`, {
        method: call.method,
        headers: { authorization: `Bearer ${computersKey(connection)}`, ...homePlaceHeaders(), accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(call.timeoutMs),
      });
    } catch (error) {
      return json(res, 504, { error: `The personal box did not answer: ${error instanceof Error ? error.message : String(error)}` });
    }
    const type = response.headers.get("content-type") ?? "";
    if (type.startsWith("image/")) {
      res.writeHead(response.status, { "content-type": type, "cache-control": "no-store" });
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    const text = (await response.text()).slice(0, ANSWER_LIMIT);
    let answer: unknown;
    try { answer = JSON.parse(text); } catch { answer = { error: text.slice(0, 500) }; }
    return json(res, response.status, answer);
  };
}
