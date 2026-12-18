import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";

import { asksOnlyWhichComputerToolsExist, fromThisMachineItself, TOOL_LIST_AHEAD_BYTES, TOOL_LIST_AHEAD_PATH } from "./tool-list-ahead.ts";

const caller = (remoteAddress: string | undefined, headers: Record<string, string> = {}) =>
  ({ socket: { remoteAddress, remoteFamily: remoteAddress ? "IPv4" : undefined }, headers }) as unknown as IncomingMessage;

const ask = (body: unknown, over: { method?: string; path?: string; req?: IncomingMessage } = {}) => {
  const limits: number[] = [];
  const asked = asksOnlyWhichComputerToolsExist({
    method: over.method ?? "POST",
    path: over.path ?? TOOL_LIST_AHEAD_PATH,
    req: over.req ?? caller("127.0.0.1"),
    readBody: async (_req, limit) => {
      limits.push(limit);
      if (body instanceof Error) throw body;
      return body;
    },
  });
  return asked.then((yes) => ({ yes, limits }));
};

describe("a tool server asking which computer tools exist before a turn has started", () => {
  it("is answered for the list alone, from this machine itself", async () => {
    expect(await ask({ method: "tools/list", params: {} })).toEqual({ yes: true, limits: [TOOL_LIST_AHEAD_BYTES] });
    expect((await ask({ method: "tools/list" }, { req: caller("::1") })).yes).toBe(true);
    expect((await ask({ method: "tools/list" }, { req: caller("::ffff:127.0.0.1") })).yes).toBe(true);
  });

  it("is refused for a call, any other request, and a body it cannot read", async () => {
    expect((await ask({ method: "tools/call", params: { name: "exec", arguments: { command: "id" } } })).yes).toBe(false);
    expect((await ask({ method: "initialize" })).yes).toBe(false);
    expect((await ask(null)).yes).toBe(false);
    expect((await ask("tools/list")).yes).toBe(false);
    expect((await ask(new Error("too large"))).yes).toBe(false);
  });

  it("reads no body for another path, another verb, another machine or a forwarded request", async () => {
    const list = { method: "tools/list" };
    expect(await ask(list, { path: "/api/internal/browser/mcp" })).toEqual({ yes: false, limits: [] });
    expect(await ask(list, { path: "/api/internal/computer-control" })).toEqual({ yes: false, limits: [] });
    expect(await ask(list, { method: "GET" })).toEqual({ yes: false, limits: [] });
    expect(await ask(list, { req: caller("203.0.113.9") })).toEqual({ yes: false, limits: [] });
    expect(await ask(list, { req: caller("127.0.0.1", { "x-forwarded-for": "203.0.113.9" }) })).toEqual({ yes: false, limits: [] });
    expect(await ask(list, { req: caller(undefined) })).toEqual({ yes: false, limits: [] });
  });

  it("counts only a direct connection from this machine as its own", () => {
    expect(fromThisMachineItself(caller("127.0.0.1"))).toBe(true);
    expect(fromThisMachineItself(caller("10.0.0.4"))).toBe(false);
    expect(fromThisMachineItself(caller("127.0.0.1", { forwarded: "for=203.0.113.9" }))).toBe(false);
  });
});
