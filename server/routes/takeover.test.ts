import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import type { TakeoverRequestCardData } from "../../shared/takeover.ts";
import type { BotRecord } from "../store.ts";
import type { InternalRouteContext } from "./internal.ts";
import { createTakeoverRequestRoute } from "./takeover.ts";

const DOG = { id: "dog-1", name: "Biscuit", color: "#c08040" } as unknown as BotRecord;

async function ask(step: string): Promise<TakeoverRequestCardData | undefined> {
  const appended: Array<{ card?: { takeoverRequest?: TakeoverRequestCardData } }> = [];
  const route = createTakeoverRequestRoute({
    owner: () => ({}),
    place: () => "cloud",
    controlKey: () => "control-1",
    restateHelp: () => ({ held: false, requestId: "help-1" }),
    messages: {
      activePath: () => [],
      patchMessage: () => undefined,
      appendMessage: (_threadId: string, message: (typeof appended)[number]) => {
        appended.push(message);
        return { id: "message-1" };
      },
    } as unknown as Parameters<typeof createTakeoverRequestRoute>[0]["messages"],
    waitFor: () => undefined,
    notify: () => undefined,
  });
  await route({
    req: {} as IncomingMessage,
    res: {} as ServerResponse,
    url: new URL("http://home.test/api/internal/request-takeover"),
    path: "/api/internal/request-takeover",
    method: "POST",
    json: (() => undefined) as unknown as InternalRouteContext["json"],
    sender: DOG,
    threadId: "thread-1",
    capability: null,
    readBody: async () => ({ step, reason: "sign-in" }),
  });
  return appended[0]?.card?.takeoverRequest;
}

describe("take-over request card", () => {
  it("names the site the step is on so the card can show its icon", async () => {
    expect(await ask("Sign in to https://dash.cloudflare.com/login, then hand it back")).toMatchObject({ step: "Sign in to https://dash.cloudflare.com/login, then hand it back", site: "dash.cloudflare.com", place: "cloud" });
  });

  it("leaves the site out when the step names none", async () => {
    const request = await ask("Sign in to Cloudflare (owner@example.com), then hand it back");
    expect(request).toBeDefined();
    expect(request).not.toHaveProperty("site");
  });
});
