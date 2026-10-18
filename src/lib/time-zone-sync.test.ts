import { describe, expect, it, vi } from "vitest";

import { readHomeTimeZone, syncHomeTimeZone, zoneLabel } from "./time-zone-sync";

function home(state: { timeZone: string; saved: string | null }, { putStatus = 200 }: { putStatus?: number } = {}) {
  const calls: Array<{ method: string; body?: unknown }> = [];
  const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) as { timeZone: string } : undefined;
    calls.push({ method, ...(body ? { body } : {}) });
    if (method === "PUT") {
      if (putStatus !== 200) return new Response(JSON.stringify({ error: "Only the owner can change the home's time zone." }), { status: putStatus });
      state.timeZone = body!.timeZone;
      state.saved = body!.timeZone;
    }
    return new Response(JSON.stringify(state), { status: 200 });
  });
  return { state, calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

describe("following this computer's time zone", () => {
  it("saves the computer's zone on a home that runs on another one", async () => {
    const cloud = home({ timeZone: "UTC", saved: null });
    await expect(syncHomeTimeZone("Asia/Kolkata", cloud.fetchImpl)).resolves.toEqual({ timeZone: "Asia/Kolkata", saved: "Asia/Kolkata" });
    expect(cloud.calls).toEqual([{ method: "GET" }, { method: "PUT", body: { timeZone: "Asia/Kolkata" } }]);
  });

  it("only reads when the home already follows this zone", async () => {
    const cloud = home({ timeZone: "Asia/Kolkata", saved: "Asia/Kolkata" });
    await syncHomeTimeZone("Asia/Kolkata", cloud.fetchImpl);
    expect(cloud.calls).toEqual([{ method: "GET" }]);
  });

  it("takes the latest computer's zone when the phone saved another one", async () => {
    const cloud = home({ timeZone: "America/New_York", saved: "America/New_York" });
    await expect(syncHomeTimeZone("America/Los_Angeles", cloud.fetchImpl)).resolves.toMatchObject({ saved: "America/Los_Angeles" });
  });

  it("leaves the home alone when it refuses the change or cannot be read", async () => {
    const guest = home({ timeZone: "UTC", saved: null }, { putStatus: 403 });
    await expect(syncHomeTimeZone("Asia/Kolkata", guest.fetchImpl)).resolves.toEqual({ timeZone: "UTC", saved: null });
    const down = vi.fn(async () => new Response("", { status: 502 })) as unknown as typeof fetch;
    await expect(syncHomeTimeZone("Asia/Kolkata", down)).resolves.toBeNull();
    expect(down).toHaveBeenCalledTimes(1);
    await expect(syncHomeTimeZone(null, down)).resolves.toBeNull();
    expect(down).toHaveBeenCalledTimes(1);
  });

  it("reads the zone the home runs in and names it in plain words", async () => {
    await expect(readHomeTimeZone(home({ timeZone: "America/Los_Angeles", saved: null }).fetchImpl)).resolves.toEqual({ timeZone: "America/Los_Angeles", saved: null });
    expect(zoneLabel("America/Argentina/Buenos_Aires")).toBe("America / Argentina / Buenos Aires");
    expect(zoneLabel("UTC")).toBe("UTC");
  });
});
