// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HomeSpaceArea, HomeSpaceState } from "../../shared/home-space";
import { setLocale } from "@/lib/i18n";
import { areasToShow } from "@/lib/home-space-view";
import { CloudAccountSettings } from "./CloudAccountSettings";
import { HomeStorage } from "./HomeStorage";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const AT = Date.UTC(2026, 11, 10, 15, 30);

const area = (name: string, bytes: number | null, budgetBytes: number): HomeSpaceArea =>
  ({ area: name, label: name, bytes, budgetBytes, eviction: "move" });

const tight: HomeSpaceState = {
  at: AT, level: "tight", totalBytes: 19_228_708_864, freeBytes: 4 * GIB, systemBytes: 1_300_000_000, ownBytes: 50 * MIB,
  reserve: { bytes: GIB, maxBytes: 2 * GIB }, workBytes: 15.5 * GIB, allowanceLeft: 3 * GIB, tightBelowBytes: 4 * GIB, fullAtBytes: 160 * MIB,
  chatQuotaBytes: 2 * GIB,
  areas: [area("Saved engine sessions", 5 * GIB, 3 * GIB), area("Dogs' work folders", 3 * GIB, 4 * GIB), area("Installed programs", 2 * GIB, GIB), area("Browser", 0, GIB)],
  measuredAt: AT - 60_000,
  topDogs: [{ dogId: "rex", name: "Rex", bytes: 1.5 * GIB }, { dogId: "gone", name: null, bytes: 300 * MIB }],
  topChats: [
    { threadId: "t-site", title: "Build the site", dogName: "Rex", bytes: 1.2 * GIB, measuredAt: AT },
    { threadId: "t-plan", title: "Planning", dogName: null, bytes: 400 * MIB, measuredAt: AT },
    { threadId: "t-new", title: null, dogName: "Pip", bytes: 20 * MIB, measuredAt: AT },
  ],
  lastUpkeep: { at: AT - 10 * 60_000, reason: "tight", evicted: true, freedBytes: 700 * MIB, levelAfter: "tight", failedSteps: 0 },
  lastDay: { refusals: 2, stops: 1 },
};

let host: HTMLDivElement;
let root: Root;
let calls: Array<{ path: string; method: string }>;

function serve(handle: (path: string, method: string) => unknown | Promise<unknown>) {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ path, method });
    return new Response(JSON.stringify(await handle(path, method)), { status: 200, headers: { "content-type": "application/json" } });
  }));
}

async function settle() {
  for (let round = 0; round < 4; round++) await act(async () => { await Promise.resolve(); });
}

async function show(element: ReactElement = createElement(HomeStorage)) {
  await act(async () => { root.render(element); });
  await settle();
}

const section = () => host.querySelector<HTMLElement>("[data-home-storage]");
const button = () => section()?.querySelector("button") ?? null;

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete (window as unknown as { laterdog?: unknown }).laterdog;
  vi.unstubAllGlobals();
});

describe("the storage state in the My Cloud settings", () => {
  it("shows the level, what is left, the reserve, areas over budget first, the largest folders and chats, the last cleanup and the last day", async () => {
    serve(() => ({ space: tight, cleaning: false }));
    await show();
    expect(section()?.dataset.homeStorage).toBe("tight");
    const text = section()?.textContent ?? "";
    expect(text).toContain("Running low · 3 GB of 15.5 GB left for dogs' work");
    expect(text).toContain("1 GB kept for later.dog itself, on a 17.9 GB disk");
    expect(text).toContain("Saved engine sessions 5 GB of 3 GB · Installed programs 2 GB of 1 GB · Dogs' work folders 3 GB of 4 GB");
    expect(text).toContain("Largest work folders: Rex 1.5 GB, a removed dog 300 MB");
    expect(text).toContain("Largest chats in use, each can hold up to 2 GB: Build the site (Rex) 1.2 GB, Planning 400 MB, an untitled chat (Pip) 20 MB");
    expect(text).toContain("Last cleanup at");
    expect(text).toContain("freed 700 MB");
    expect(text).toContain("Last 24 hours: writes refused 2, commands stopped 1");
    expect(button()?.textContent).toBe("Free up space");
  });

  it("is not there on a computer that is not a Cloud home", async () => {
    serve(() => ({ space: null, cleaning: false }));
    await show();
    expect(section()).toBeNull();
  });

  it("frees space on request, one cleanup at a time, and says what it freed", async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    serve(async (_path, method) => {
      if (method === "POST") {
        await finished;
        return { run: { freedBytes: 512 * MIB }, running: false, storage: {} };
      }
      return { space: tight, cleaning: false };
    });
    await show();
    await act(async () => { button()!.click(); });
    await act(async () => { button()!.click(); });
    expect(button()?.textContent).toBe("Freeing space…");
    expect(button()?.disabled).toBe(true);
    finish();
    await settle();
    expect(calls.filter((call) => call.method === "POST")).toEqual([{ path: "/api/storage/clean", method: "POST" }]);
    expect(section()?.textContent).toContain("Freed 512 MB.");
    expect(button()?.textContent).toBe("Free up space");
    expect(calls.at(-1)).toEqual({ path: "/api/storage/space", method: "GET" });
  });

  it("says a long cleanup is still going, and keeps the button off while the home reports one running", async () => {
    serve((_path, method) => method === "POST" ? { run: null, running: true, storage: {} } : { space: tight, cleaning: true });
    await show();
    expect(button()?.disabled).toBe(true);
    expect(button()?.textContent).toBe("Freeing space…");
    serve((_path, method) => method === "POST" ? { run: null, running: true, storage: {} } : { space: tight, cleaning: false });
    await show(createElement("div"));
    await show();
    await act(async () => { button()!.click(); });
    await settle();
    expect(section()?.textContent).toContain("Still freeing space. This can take a few minutes.");
  });

  it("sits under the account row when the page comes from My Cloud", async () => {
    serve(() => ({ space: { ...tight, level: "full", allowanceLeft: 0 }, cleaning: false }));
    (window as unknown as { laterdog?: unknown }).laterdog = {
      cloudPlan: { state: vi.fn(async () => ({ status: "paid" as const, tier: "beta", email: "jo@example.test" })), manage: vi.fn(), signOut: vi.fn() },
    };
    await show(createElement(CloudAccountSettings));
    expect(host.querySelector("[data-cloud-account='on-cloud'] [data-home-storage='full']")).not.toBeNull();
    expect(section()?.textContent).toContain("Full · 0 MB of 15.5 GB left for dogs' work");
  });
});

describe("which areas the storage state names", () => {
  it("puts areas over budget first, then the largest, and leaves out empty or unmeasured ones", () => {
    const shown = areasToShow([area("a", GIB, 2 * GIB), area("b", 3 * GIB, GIB), area("c", null, GIB), area("d", 0, GIB), area("e", 2 * GIB, 4 * GIB)]);
    expect(shown.map((entry) => entry.area)).toEqual(["b", "e", "a"]);
  });
});
