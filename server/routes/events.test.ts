import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { RequestAuth } from "../request-auth.ts";
import { createEventsRoute } from "./events.ts";
import { PASS } from "./table.ts";

const auth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

describe("createEventsRoute", () => {
  it("passes non-matching paths and non-GET methods", async () => {
    const attach = vi.fn();
    const route = createEventsRoute({ attach });
    const req = {} as IncomingMessage;
    const res = {} as ServerResponse;
    const json = vi.fn();
    const readBody = vi.fn();

    expect(await route({ req, res, url: new URL("http://localhost/api/health"), path: "/api/health", method: "GET", auth, json, readBody })).toBe(PASS);
    expect(await route({ req, res, url: new URL("http://localhost/api/events"), path: "/api/events", method: "POST", auth, json, readBody })).toBe(PASS);
    expect(attach).not.toHaveBeenCalled();
  });

  it("delegates GET /api/events to attach", async () => {
    const attach = vi.fn();
    const route = createEventsRoute({ attach });
    const req = {} as IncomingMessage;
    const res = {} as ServerResponse;
    const url = new URL("http://localhost/api/events?screens=off");
    const json = vi.fn();
    const readBody = vi.fn();

    expect(await route({ req, res, url, path: "/api/events", method: "GET", auth, json, readBody })).toBeUndefined();
    expect(attach).toHaveBeenCalledTimes(1);
    expect(attach).toHaveBeenCalledWith(req, res, url, auth);
  });
});
