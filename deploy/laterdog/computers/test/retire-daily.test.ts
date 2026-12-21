import { describe, expect, it, vi } from "vitest";
import type { MoveRecord, StoredPackage } from "../src/box-migrate";
import { HEAVY_DOG_PROMOTE_BYTES } from "../src/box-keeping";
import { boxPersons, retireDaily, retireSettings, type RetireDeps } from "../src/retire-daily";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {}, WorkerEntrypoint: class {} }));

const now = Date.parse("2026-12-20T00:00:00Z");
const view = (id: string, state: "sleeping" | "running", lastActiveAt: string) => ({ id, name: id, size: "standard" as const, state, createdAt: "2026-10-01T00:00:00Z", lastActiveAt });
const record = (dog: string, computer: string, movedAt = "2026-11-27T12:00:00Z"): MoveRecord => ({ dog, computer, movedAt, sha256: "x", bytes: 10, files: 4, content: 100, links: 0, unreadable: 0, signins: 1, leftOut: 50, sites: 2, cliLogins: [], stored: { files: 4, content: 100, links: 0, outside: 0 } });
const stored = (matches: boolean): StoredPackage => ({ key: "k", bytes: 10, sha256: "x", matches });

function world(overrides: Partial<RetireDeps> = {}) {
  const removed: string[] = [];
  const deps: RetireDeps = {
    persons: async () => ["registry"],
    computers: async () => [
      view("cmp_due", "sleeping", "2026-11-27T12:01:00Z"),
      view("cmp_due2", "sleeping", "2026-11-27T12:01:00Z"),
      view("cmp_woke", "sleeping", "2026-12-01T00:00:00Z"),
      view("cmp_kept", "sleeping", "2026-11-27T12:01:00Z"),
      view("cmp_offbox", "sleeping", "2026-11-27T12:01:00Z"),
      view("cmp_nopackage", "sleeping", "2026-11-27T12:01:00Z"),
      view("cmp_never", "sleeping", "2026-11-01T00:00:00Z"),
    ],
    records: async () => [record("a", "cmp_due"), record("a2", "cmp_due2"), record("b", "cmp_woke"), record("keep", "cmp_kept"), record("gone", "cmp_offbox"), record("c", "cmp_nopackage"), record("z", "cmp_deleted_already")],
    packages: async () => new Map([["cmp_due", stored(true)], ["cmp_due2", stored(true)], ["cmp_woke", stored(true)], ["cmp_kept", stored(true)], ["cmp_offbox", stored(true)], ["cmp_nopackage", stored(false)]]),
    placedDogs: async () => new Set(["a", "a2", "b", "keep", "c"]),
    remove: async (_person, computer) => { removed.push(computer); return true; },
    now: () => now,
    ...overrides,
  };
  return { deps, removed };
}

describe("the daily retire of old dog computers", () => {
  it("deletes only computers whose state moved to the box, whose package is stored and checked, asleep and untouched 14 days, with the dog placed on the box and not kept", async () => {
    const { deps, removed } = world();
    const [outcome] = await retireDaily(deps, { mode: "delete", max: 10, keep: new Set(["keep"]) });
    expect(removed).toEqual(["cmp_due", "cmp_due2"]);
    expect(outcome!.retired).toEqual(["cmp_due", "cmp_due2"]);
    const why = Object.fromEntries(outcome!.held.map((held) => [held.computer, held.why]));
    expect(why.cmp_woke).toMatch(/woke after/);
    expect(why.cmp_kept).toMatch(/keep list/);
    expect(why.cmp_offbox).toMatch(/not placed on the box/);
    expect(why.cmp_nopackage).toMatch(/package/);
    expect(why.cmp_never).toBeUndefined();
  });

  it("only reports in report mode and does nothing when switched off", async () => {
    const { deps, removed } = world();
    const [outcome] = await retireDaily(deps, { mode: "report", max: 10, keep: new Set(["keep"]) });
    expect(outcome!.due).toEqual(["cmp_due", "cmp_due2"]);
    expect(removed).toEqual([]);
    expect(await retireDaily(deps, { mode: "off", max: 10, keep: new Set() })).toEqual([]);
  });

  it("stops at the day's limit and keeps a refused delete for tomorrow", async () => {
    const limited = world();
    await retireDaily(limited.deps, { mode: "delete", max: 1, keep: new Set() });
    expect(limited.removed).toEqual(["cmp_due"]);
    const refused = world({ remove: async () => false });
    const [outcome] = await retireDaily(refused.deps, { mode: "delete", max: 10, keep: new Set(["keep"]) });
    expect(outcome!.retired).toEqual([]);
    expect(outcome!.held.filter((held) => /refused/.test(held.why)).map((held) => held.computer)).toEqual(["cmp_due", "cmp_due2"]);
  });

  it("reads its settings, off unless it says report or delete", () => {
    expect(retireSettings({})).toMatchObject({ mode: "off", max: 10 });
    expect(retireSettings({ RETIRE_DAILY: "delete", RETIRE_DAILY_MAX: "3", RETIRE_KEEP_DOGS: " a, b ," })).toEqual({ mode: "delete", max: 3, keep: new Set(["a", "b"]) });
    expect(retireSettings({ RETIRE_DAILY: "yes", RETIRE_DAILY_MAX: "-1" })).toMatchObject({ mode: "off", max: 10 });
  });

  it("holds dedicated computers for heavy dogs whose stored package is at or above the 1.5 GiB shared-box threshold", async () => {
    const { deps, removed } = world({
      packages: async () => new Map([
        ["cmp_due", { key: "k", bytes: HEAVY_DOG_PROMOTE_BYTES, sha256: "x", matches: true }],
        ["cmp_due2", stored(true)],
        ["cmp_woke", stored(true)],
        ["cmp_kept", stored(true)],
        ["cmp_offbox", stored(true)],
        ["cmp_nopackage", stored(false)],
      ]),
    });
    const [outcome] = await retireDaily(deps, { mode: "delete", max: 10, keep: new Set(["keep"]) });
    expect(removed).toEqual(["cmp_due2"]);
    expect(outcome!.retired).toEqual(["cmp_due2"]);
    const why = Object.fromEntries(outcome!.held.map((held) => [held.computer, held.why]));
    expect(why.cmp_due).toMatch(/too large for a shared box/);
  });

  it("finds every person with box state in storage", async () => {
    const pages = [
      { delimitedPrefixes: ["box/registry/"], truncated: true, cursor: "c1" },
      { delimitedPrefixes: ["box/trial:abc/"], truncated: false },
    ];
    const seen: unknown[] = [];
    const bucket = { list: async (options: unknown) => { seen.push(options); return pages.shift()!; } } as unknown as R2Bucket;
    expect(await boxPersons(bucket)).toEqual(["registry", "trial:abc"]);
    expect(seen).toEqual([{ prefix: "box/", delimiter: "/" }, { prefix: "box/", delimiter: "/", cursor: "c1" }]);
  });
});
