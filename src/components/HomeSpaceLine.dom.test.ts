// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HomeSpaceAnswer, HomeSpaceFrame, HomeSpaceLevel, HomeSpaceState } from "../../shared/home-space";
import { setLocale } from "@/lib/i18n";
import { publishLiveFrame, publishMissedFrames } from "@/lib/live-events";
import { HomeSpaceLine } from "./HomeSpaceLine";

const GIB = 1024 ** 3;

const state = (level: HomeSpaceLevel, allowanceLeft: number, at = 100): HomeSpaceState => ({
  at, level, totalBytes: 19_228_708_864, freeBytes: allowanceLeft + GIB, systemBytes: 1_300_000_000, ownBytes: 0,
  reserve: { bytes: GIB, maxBytes: 2 * GIB }, workBytes: 16 * GIB, allowanceLeft, tightBelowBytes: 4 * GIB, fullAtBytes: 160 * 1024 ** 2,
  chatQuotaBytes: 2 * GIB, areas: [], measuredAt: null, topDogs: [], topChats: [], lastUpkeep: null, lastDay: { refusals: 0, stops: 0 },
});

const frame = (level: HomeSpaceLevel, previous: HomeSpaceLevel, at: number, allowanceLeft = GIB): HomeSpaceFrame =>
  ({ kind: "home.space", at, level, previous, allowanceLeft, workBytes: 16 * GIB });

let host: HTMLDivElement;
let root: Root;
let answers: HomeSpaceAnswer[];
let asked: string[];

function serve(...next: HomeSpaceAnswer[]) {
  answers = next;
  asked = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    asked.push(path);
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
    return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
  }));
}

async function settle() {
  for (let round = 0; round < 4; round++) await act(async () => { await Promise.resolve(); });
}

async function show() {
  await act(async () => { root.render(createElement(HomeSpaceLine)); });
  await settle();
}

async function publish(next: HomeSpaceFrame) {
  await act(async () => { publishLiveFrame(next); });
  await settle();
}

const line = () => host.querySelector<HTMLElement>("[data-home-space-line]");

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("the one-line banner about My Cloud's space", () => {
  it("stays hidden while there is room, and on a computer that is not a Cloud home", async () => {
    serve({ space: state("room", 8 * GIB), cleaning: false });
    await show();
    expect(line()).toBeNull();
    expect(asked).toEqual(["/api/storage/space"]);
    await act(async () => root.render(createElement("div")));
    serve({ space: null, cleaning: false });
    await show();
    expect(line()).toBeNull();
  });

  it("shows from tight upwards with what is left for dogs' work", async () => {
    serve({ space: state("tight", 3 * GIB), cleaning: false });
    await show();
    expect(line()?.dataset.homeSpaceLine).toBe("tight");
    expect(line()?.textContent).toBe("My Cloud is running low on space, 3 GB left for dogs' work. later.dog is moving idle chats' files to storage.");
    expect(line()?.getAttribute("role")).toBe("status");
  });

  it("follows the home.space broadcast as the level changes, and hides again once there is room", async () => {
    serve({ space: state("room", 8 * GIB, 100), cleaning: false });
    await show();
    expect(line()).toBeNull();

    serve({ space: state("tight", 2 * GIB, 200), cleaning: false });
    await publish(frame("tight", "room", 200, 2 * GIB));
    expect(line()?.dataset.homeSpaceLine).toBe("tight");
    expect(asked).toEqual(["/api/storage/space"]);

    serve({ space: state("full", 0, 300), cleaning: false });
    await publish(frame("full", "tight", 300, 0));
    expect(line()?.dataset.homeSpaceLine).toBe("full");
    expect(line()?.textContent).toBe("My Cloud is full. Dogs can still answer, but they can't add files until space is freed.");
    expect(line()?.className).toContain("text-danger");

    serve({ space: state("room", 6 * GIB, 400), cleaning: false });
    await publish(frame("room", "full", 400, 6 * GIB));
    expect(line()).toBeNull();
  });

  it("shows the level from a broadcast even when the full reading could not be fetched", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
    await show();
    expect(line()).toBeNull();
    await publish(frame("full", "tight", 50));
    expect(line()?.dataset.homeSpaceLine).toBe("full");
  });

  it("keeps a newer broadcast over an older reading that arrives late", async () => {
    serve({ space: state("room", 8 * GIB, 100), cleaning: false });
    await show();
    serve({ space: state("room", 8 * GIB, 100), cleaning: false });
    await publish(frame("tight", "room", 200));
    expect(line()?.dataset.homeSpaceLine).toBe("tight");
  });

  it("reads the space again after the live connection missed frames", async () => {
    serve({ space: state("room", 8 * GIB, 100), cleaning: false });
    await show();
    serve({ space: state("full", 0, 500), cleaning: false });
    await act(async () => { publishMissedFrames(); });
    await settle();
    expect(asked).toEqual(["/api/storage/space"]);
    expect(line()?.dataset.homeSpaceLine).toBe("full");
  });
});
