import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { BotRecord } from "../store.ts";
import { BOX_TOOLS_PATH, SHARE_LOGIN_PATH, createBoxSharedRoutes, shareQuestion, siteOf, type BoxCall } from "./box-shared-logins.ts";

const DOG = { id: "dog-a", name: "Drawer" } as BotRecord;

async function call(path: string, body: unknown, options: { onBox?: boolean; work?: boolean; answer?: string | null; box?: { status: number; body: Record<string, unknown> } } = {}) {
  const asked: string[] = [];
  const sent: Array<{ path: string; body: unknown }> = [];
  const box: BoxCall = async (to, payload) => { sent.push({ path: to, body: payload }); return options.box ?? { status: 200, body: { dogs: 3 } }; };
  const route = createBoxSharedRoutes({
    active: () => true,
    screenOnBox: () => options.onBox ?? true,
    workOnBox: () => options.work ?? true,
    ask: async (_sender, _thread, site) => { asked.push(site); return options.answer === undefined ? null : options.answer; },
    call: box,
  });
  let status = 0;
  let reply: Record<string, unknown> = {};
  const res = Object.assign(new EventEmitter(), { writableEnded: false, headersSent: false });
  await route({
    req: new EventEmitter() as never, res: res as never, url: new URL(`http://home${path}`), path, method: "POST",
    json: ((_res: unknown, code: number, payload: Record<string, unknown>) => { status = code; reply = payload; }) as never,
    sender: DOG, threadId: "thread-1", capability: {}, readBody: async () => body,
  });
  return { status, reply, asked, sent };
}

describe("sharing one sign-in across a person's dogs on the box", () => {
  it("reads a site from a domain or a link and nothing broader", () => {
    expect(siteOf("GitHub.com")).toBe("github.com");
    expect(siteOf("https://www.example.co.uk/login?x=1")).toBe("example.co.uk");
    for (const bad of ["com", "*.github.com", "github.com/../x", "", 5, "a b.com"]) expect(siteOf(bad)).toBeNull();
  });

  it("copies nothing until the person says yes, and then only the named site from the asking dog", async () => {
    const yes = await call(SHARE_LOGIN_PATH, { site: "github.com" });
    expect(yes.asked).toEqual(["github.com"]);
    expect(yes.sent).toEqual([{ path: "/box/desktops/dog-a/share-login", body: { site: "github.com" } }]);
    expect(yes.reply.text).toMatch(/with 3 other dogs/);
    const no = await call(SHARE_LOGIN_PATH, { site: "github.com" }, { answer: "The person said no; carry on without it." });
    expect(no.sent).toEqual([]);
    expect(no.reply).toMatchObject({ isError: true, text: expect.stringContaining("said no") });
    expect(shareQuestion("Drawer", "github.com")).toContain("nothing else of Drawer's");
  });

  it("refuses a dog that is not on the box, and a site it cannot read, before asking anyone", async () => {
    const away = await call(SHARE_LOGIN_PATH, { site: "github.com" }, { onBox: false });
    expect(away.status).toBe(409);
    expect(away.asked).toEqual([]);
    const bad = await call(SHARE_LOGIN_PATH, { site: "*.com" });
    expect(bad.status).toBe(400);
    expect(bad.asked).toEqual([]);
    expect(bad.sent).toEqual([]);
  });

  it("shares a sign-in from a dog whose browser alone is on the box, but installs box tools only for a dog whose commands run there", async () => {
    const shared = await call(SHARE_LOGIN_PATH, { site: "github.com" }, { work: false });
    expect(shared.sent).toEqual([{ path: "/box/desktops/dog-a/share-login", body: { site: "github.com" } }]);
    const tools = await call(BOX_TOOLS_PATH, { manager: "apt", packages: ["jq"] }, { work: false });
    expect(tools.status).toBe(409);
    expect(tools.sent).toEqual([]);
  });

  it("installs listed shared tools for the whole box without a card, and checks the names first", async () => {
    const done = await call(BOX_TOOLS_PATH, { manager: "apt", packages: ["jq", "pandoc"] });
    expect(done.asked).toEqual([]);
    expect(done.sent).toEqual([{ path: "/box/shared/tools", body: { manager: "apt", packages: ["jq", "pandoc"] } }]);
    expect(done.reply.text).toMatch(/read-only to all of them/);
    expect((await call(BOX_TOOLS_PATH, { manager: "pip", packages: ["x"] })).status).toBe(400);
    expect((await call(BOX_TOOLS_PATH, { manager: "apt", packages: ["jq; rm -rf /"] })).status).toBe(400);
    const refused = await call(BOX_TOOLS_PATH, { manager: "apt", packages: ["nmap"] }, { box: { status: 400, body: { error: { message: "Not on the shared list for apt: nmap." } } } });
    expect(refused.reply).toMatchObject({ isError: true, text: "Not on the shared list for apt: nmap." });
  });
});
