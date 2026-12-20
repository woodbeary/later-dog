import { expect, it } from "vitest";
import { launchVerificationServer } from "../../scripts/control-laterdog.ts";

it("filters GET /api/bots to one visible bot without returning groups, sections, or other dogs", async () => {
  const fixture = await launchVerificationServer();
  const api = async (method: string, path: string, body?: unknown, expected = 200) => {
    const response = await fetch(fixture.info.url + path, {
      method,
      headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(expected);
    return result;
  };
  try {
    const first = (await api("POST", "/api/bots", { name: "Alpha" }, 201)).bot;
    const second = (await api("POST", "/api/bots", { name: "Beta" }, 201)).bot;
    await api("POST", "/api/groups", { name: "Pack", memberIds: [first.id, second.id] }, 201);

    const all = await api("GET", "/api/bots?messages=0");
    expect(all.bots.map((bot: any) => bot.id)).toEqual(expect.arrayContaining([first.id, second.id]));
    expect(all.groups.length).toBeGreaterThanOrEqual(1);

    const single = await api("GET", `/api/bots?messages=0&bot=${encodeURIComponent(first.id)}`);
    expect(single.bots.map((bot: any) => bot.id)).toEqual([first.id]);
    expect(single.bots[0].messages).toEqual([]);
    expect(single.groups).toEqual([]);
    expect(single.sections).toEqual([]);
    expect(Object.keys(single.computerControl)).toEqual([first.id]);

    const missing = await api("GET", "/api/bots?messages=0&bot=no-such-bot");
    expect(missing.bots).toEqual([]);
    expect(missing.groups).toEqual([]);
    expect(missing.sections).toEqual([]);
    expect(missing.computerControl).toEqual({});
  } finally {
    await fixture.close();
  }
}, 45_000);
