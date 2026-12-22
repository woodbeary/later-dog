import { describe, expect, it } from "vitest";
import { boxRequest, boxRoute, profileKey, validDog } from "../src/box-routes";

describe("personal box routes", () => {
  it("reads the box, desktop, screenshot and viewer paths", () => {
    expect(boxRoute("GET", "/v1/box")).toEqual({ op: "view" });
    expect(boxRoute("POST", "/v1/box")).toEqual({ op: "start" });
    expect(boxRoute("DELETE", "/v1/box")).toEqual({ op: "stop" });
    expect(boxRoute("PUT", "/v1/box")).toEqual({ op: "method_not_allowed", allow: ["GET", "POST", "DELETE"] });
    expect(boxRoute("POST", "/v1/box/desktops/dog-1")).toEqual({ op: "open", dog: "dog-1" });
    expect(boxRoute("DELETE", "/v1/box/desktops/dog-1")).toEqual({ op: "close", dog: "dog-1" });
    expect(boxRoute("GET", "/v1/box/desktops/dog-1/screenshot")).toEqual({ op: "screenshot", dog: "dog-1" });
    expect(boxRoute("GET", "/v1/box/desktops/dog-1/viewer")).toEqual({ op: "viewer", dog: "dog-1" });
    expect(boxRoute("POST", "/v1/box/desktops/dog-1/input")).toEqual({ op: "input", dog: "dog-1" });
    expect(boxRoute("GET", "/v1/box/desktops/dog-1/input")).toEqual({ op: "method_not_allowed", allow: ["POST"] });
    expect(boxRoute("POST", "/v1/box/desktops/dog-1/save")).toEqual({ op: "save", dog: "dog-1" });
    expect(boxRoute("GET", "/v1/box/desktops/dog-1/copies")).toEqual({ op: "copies", dog: "dog-1" });
    expect(boxRoute("POST", "/v1/box/desktops/dog-1/copies")).toEqual({ op: "method_not_allowed", allow: ["GET"] });
    expect(boxRoute("POST", "/v1/box/desktops/dog-1/go-back")).toEqual({ op: "goBack", dog: "dog-1" });
    expect(boxRoute("GET", "/v1/box/desktops/dog-1/go-back")).toEqual({ op: "method_not_allowed", allow: ["POST"] });
    expect(boxRoute("GET", "/v1/box/profiles")).toEqual({ op: "profiles" });
    expect(boxRoute("POST", "/v1/box/desktops/dog-1/run")).toEqual({ op: "run", dog: "dog-1" });
    expect(boxRoute("GET", "/v1/box/moves")).toEqual({ op: "inventory" });
    expect(boxRoute("GET", "/v1/box/retirement")).toEqual({ op: "retirement" });
    expect(boxRoute("DELETE", "/v1/box/retirement")).toEqual({ op: "method_not_allowed", allow: ["GET"] });
    expect(boxRoute("POST", "/v1/box/moves/dog-1/from/cmp_abc")).toEqual({ op: "move", dog: "dog-1", computer: "cmp_abc" });
    expect(boxRoute("GET", "/v1/pool")).toBeUndefined();
  });

  it("accepts only plain dog ids", () => {
    expect(validDog("729b4947-cfec-4e50-aadb-994826aa47a3")).toBe(true);
    expect(validDog("../etc")).toBe(false);
    expect(validDog("")).toBe(false);
    expect(profileKey("registry", "dog-1")).toBe("box/registry/profiles/dog-1.tgz");
  });

  it("keeps the box out of the free trial and refuses odd dog ids before reaching the box", async () => {
    const never = { get() { throw new Error("box reached"); }, idFromName() { throw new Error("box reached"); } } as never;
    const place = { boxes: never, state: never };
    const owner = (trial: boolean) => ({ person: "registry", trial, operator: false, computers: async () => [], computer: () => never });
    const trial = await boxRequest({ op: "view" }, new Request("https://x/v1/box"), place, owner(true));
    expect(trial.status).toBe(403);
    const odd = await boxRequest({ op: "open", dog: "a/b" }, new Request("https://x/v1/box/desktops/a"), place, owner(false));
    expect(odd.status).toBe(400);
  });

  it("lists a dog's copies from storage without waking the box", async () => {
    const never = { get() { throw new Error("box reached"); }, idFromName() { throw new Error("box reached"); } } as never;
    const stored = [
      { key: "box/registry/profiles-daily/dog-1/2026-12-17.tgz", size: 7, customMetadata: { savedAt: "2026-12-17T20:00:00.000Z" }, uploaded: new Date("2026-12-18T09:00:00.000Z") },
      { key: "box/registry/profiles-before/dog-1/2026-12-18T10:00:00.000Z.tgz", size: 9, customMetadata: { savedAt: "2026-12-18T10:00:00.000Z" }, uploaded: new Date("2026-12-18T10:00:00.000Z") },
      { key: "box/registry/profiles-daily/dog-1/notes.txt", size: 1, customMetadata: {}, uploaded: new Date("2026-12-18T10:00:00.000Z") },
    ];
    const state = { list: async ({ prefix }: { prefix: string }) => ({ objects: stored.filter((object) => object.key.startsWith(prefix)) }) } as unknown as R2Bucket;
    const owner = { person: "registry", trial: false, operator: false, computers: async () => [], computer: () => never };
    const listed = await boxRequest({ op: "copies", dog: "dog-1" }, new Request("https://x/v1/box/desktops/dog-1/copies"), { boxes: never, state }, owner);
    expect(await listed.json()).toEqual({ copies: [
      { kind: "before", name: "2026-12-18T10:00:00.000Z", savedAt: "2026-12-18T10:00:00.000Z", bytes: 9 },
      { kind: "day", name: "2026-12-17", savedAt: "2026-12-17T20:00:00.000Z", bytes: 7 },
    ] });
  });

  it("takes a dog back only to a copy named by kind and name, and answers on a kept-open connection", async () => {
    const asked: unknown[] = [];
    const box = { route: async () => ({ own: false, shard: 0 }), refusal: async () => undefined, ensure: async () => ({ started: false }), goBack: async (dog: string, copy: unknown, stop: boolean) => { asked.push({ dog, copy, stop }); return { went: false, why: "working" }; } };
    const boxes = { idFromName: (name: string) => name, get: () => box } as never;
    const owner = { person: "registry", trial: false, operator: false, computers: async () => [], computer: () => { throw new Error("no computer"); } };
    const post = (body: string) => boxRequest({ op: "goBack", dog: "dog-1" }, new Request("https://x/v1/box/desktops/dog-1/go-back", { method: "POST", body }), { boxes, state: {} as R2Bucket }, owner);
    expect((await post("{")).status).toBe(400);
    const odd = await post(JSON.stringify({ copy: { kind: "day", name: "../../other-dog" } }));
    expect(odd.status).toBe(400);
    expect(((await odd.json()) as { error: { code: string } }).error.code).toBe("invalid_copy");
    expect(asked).toEqual([]);
    const went = await post(JSON.stringify({ copy: { kind: "day", name: "2026-12-17" }, stop: "yes" }));
    expect(JSON.parse(await went.text())).toEqual({ went: { went: false, why: "working" } });
    expect(asked).toEqual([{ dog: "dog-1", copy: { kind: "day", name: "2026-12-17" }, stop: false }]);
  });
});
