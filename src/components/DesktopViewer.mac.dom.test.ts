// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const viewers = vi.hoisted(() => [] as Array<EventTarget & { url: string; options: unknown; sent: unknown[] }>);
vi.mock("@novnc/novnc", () => ({
  default: class FakeRfb extends EventTarget {
    scaleViewport = false;
    background = "";
    focusOnClick = false;
    sent: unknown[] = [];
    url: string;
    options: unknown;
    constructor(_screen: HTMLElement, url: string, options: unknown) {
      super();
      this.url = url;
      this.options = options;
      viewers.push(this);
    }
    sendCredentials(credentials: unknown) { this.sent.push(credentials); }
    disconnect() {}
  },
}));

const { DesktopViewer } = await import("./DesktopViewer");
const { GONE_TRIES, GONE_WAIT_MS } = await import("./mac-screen-join");

const MAC = "4f0e2b8a-3c1d-4e5f-8a9b-0c1d2e3f4a5b";
const LINK = `/api/computer-screens/desktop/${MAC}/1999999999.${"A".repeat(43)}/`;
const SCREEN_OFF = "Screen Sharing is off on this Mac. Turn it on in System Settings → General → Sharing → Screen Sharing.";
let root: Root;
let host: HTMLDivElement;
let status: { status: number; body: Record<string, unknown> };
let later: Array<{ status: number; body: Record<string, unknown> }>;
const asked: Array<{ url: string; credentials?: RequestCredentials }> = [];

async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
}

function openPage(hash: string) {
  history.replaceState(null, "", `/desktop-viewer#${hash}`);
}

beforeEach(async () => {
  viewers.length = 0;
  asked.length = 0;
  status = { status: 200, body: { state: "running" } };
  later = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    asked.push({ url, credentials: init?.credentials });
    const answer = asked.length > 1 && later.length > 0 ? later.shift()! : status;
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  }));
  openPage(new URLSearchParams({ screen: LINK, user: "jo", name: "Jo's Mac mini" }).toString());
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("opens a Mac's screen from its link without signing in, and asks for the Mac password only when the Mac asks", async () => {
  await act(async () => root.render(createElement(DesktopViewer)));
  await settle();
  expect(asked).toEqual([]);
  const [viewer] = viewers;
  const socket = new URL(`${LINK}websockify`, location.href);
  socket.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  expect(viewer!.url).toBe(socket.href);
  expect(viewer!.options).toEqual({ shared: true });
  expect(document.title).toBe("Jo's Mac mini");
  expect(document.querySelector("#mac-password")).toBeNull();

  await act(async () => { viewer!.dispatchEvent(new Event("credentialsrequired")); });
  const field = document.querySelector<HTMLInputElement>("#mac-password")!;
  expect(field.type).toBe("password");
  expect(field.autocomplete).toBe("current-password");
  expect(document.body.textContent).toContain("jo");

  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "secret words");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { document.querySelector<HTMLButtonElement>("#mac-password-send")!.click(); });
  expect(viewer!.sent).toEqual([{ username: "jo", password: "secret words", target: "" }]);
  expect(document.querySelector("#mac-password")).toBeNull();

  await act(async () => { viewer!.dispatchEvent(new Event("securityfailure")); });
  await act(async () => { viewer!.dispatchEvent(new Event("disconnect")); });
  await settle();
  expect(asked).toEqual([]);
  expect(viewers).toHaveLength(2);
  await act(async () => { viewers[1]!.dispatchEvent(new Event("credentialsrequired")); });
  expect(document.querySelector("form h1")!.textContent).toBe("That password didn't work");
  expect(document.querySelector("#status")).toBeNull();

  await act(async () => { viewers[1]!.dispatchEvent(new Event("connect")); });
  expect(document.querySelector("#mac-password")).toBeNull();
  expect(document.querySelector("#status")!.textContent).toBe("Desktop connected");
  await act(async () => { document.querySelector<HTMLButtonElement>("#keyboard")!.click(); });
  expect(document.body.textContent).toContain("Esc");
  expect(document.querySelector("#ctrl-alt-del")).toBeNull();
});

it("says the Mac refused when it refuses before any password was sent", async () => {
  await act(async () => root.render(createElement(DesktopViewer)));
  await settle();
  await act(async () => { viewers[0]!.dispatchEvent(new Event("securityfailure")); });
  await act(async () => { viewers[0]!.dispatchEvent(new Event("disconnect")); });
  await settle();
  expect(viewers).toHaveLength(1);
  expect(asked).toEqual([]);
  expect(document.querySelector("#status")!.textContent).toBe("This Mac didn't accept that password. Reconnect to try again.");
});

it.each([
  ["Screen Sharing is off", { status: 200, body: { state: "error", problem: SCREEN_OFF } }, SCREEN_OFF],
  ["the Mac is away", { status: 200, body: { state: "sleeping" } }, "This Mac isn't connected to your later.dog Cloud right now. Wake it and keep later.dog open on it."],
  ["the link ended", { status: 404, body: { error: "This screen link ended. Open the Mac again from later.dog." } }, "This screen link ended. Open the Mac again from later.dog."],
])("says why the screen closed when %s", async (_case, answer, words) => {
  status = answer;
  await act(async () => root.render(createElement(DesktopViewer)));
  await settle();
  await act(async () => { viewers[0]!.dispatchEvent(new Event("disconnect")); });
  await settle();
  expect(asked).toEqual([{ url: `${LINK}status`, credentials: "omit" }]);
  expect(document.querySelector("#status")!.textContent).toBe(words);
});

it("puts why the screen closed in a card with Try again, and Try again opens the screen afresh", async () => {
  status = { status: 200, body: { state: "sleeping" } };
  await act(async () => root.render(createElement(DesktopViewer)));
  await settle();
  await act(async () => { viewers[0]!.dispatchEvent(new Event("disconnect")); });
  await settle();
  expect(document.querySelector("#mac-gone-title")!.textContent).toBe("Can't reach Jo's Mac mini's screen");
  expect(document.querySelector("#status")!.textContent).toBe("This Mac isn't connected to your later.dog Cloud right now. Wake it and keep later.dog open on it.");
  await act(async () => { document.querySelector<HTMLButtonElement>("#mac-try-again")!.click(); });
  await settle();
  expect(viewers).toHaveLength(2);
  expect(document.querySelector("#mac-gone-title")).toBeNull();
  expect(document.querySelector("#status")!.textContent).toBe("Connecting to the desktop…");
});

it("says it is connecting while it asks why the screen closed, then shows why", async () => {
  let answer: (value: Response) => void = () => {};
  const fetchMock = vi.mocked(globalThis.fetch);
  await act(async () => root.render(createElement(DesktopViewer)));
  await settle();
  fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { answer = resolve; }));
  await act(async () => { viewers[0]!.dispatchEvent(new Event("disconnect")); });
  await settle();
  expect(document.querySelector("#status")!.textContent).toBe("Connecting to the desktop…");
  expect(document.querySelector("#mac-gone-title")).toBeNull();
  await act(async () => { answer(new Response(JSON.stringify({ state: "sleeping" }), { status: 200 })); });
  await settle();
  expect(document.querySelector("#mac-gone-title")!.textContent).toBe("Can't reach Jo's Mac mini's screen");
});

it("offers no Try again once the screen's link has ended", async () => {
  status = { status: 404, body: { error: "This screen link ended. Open the Mac again from later.dog." } };
  await act(async () => root.render(createElement(DesktopViewer)));
  await settle();
  await act(async () => { viewers[0]!.dispatchEvent(new Event("disconnect")); });
  await settle();
  expect(document.querySelector("#mac-gone-title")).not.toBeNull();
  expect(document.querySelector("#status")!.textContent).toBe("This screen link ended. Open the Mac again from later.dog.");
  expect(document.querySelector("#mac-try-again")).toBeNull();
});

it("keeps asking for a few seconds while the Cloud still counts the Mac's line, then says the Mac is away", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    later = [{ status: 200, body: { state: "running" } }, { status: 200, body: { state: "sleeping" } }];
    await act(async () => root.render(createElement(DesktopViewer)));
    await settle();
    await act(async () => { viewers[0]!.dispatchEvent(new Event("disconnect")); });
    await settle();
    expect(document.querySelector("#status")!.textContent).toBe("Connecting to the desktop…");
    await act(async () => { await vi.advanceTimersByTimeAsync(GONE_WAIT_MS * 2); });
    await settle();
    expect(asked).toHaveLength(3);
    expect(document.querySelector("#status")!.textContent).toBe("This Mac isn't connected to your later.dog Cloud right now. Wake it and keep later.dog open on it.");
  } finally {
    vi.useRealTimers();
  }
});

it("says only that the screen closed when the Mac is still there after every check", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () => root.render(createElement(DesktopViewer)));
    await settle();
    await act(async () => { viewers[0]!.dispatchEvent(new Event("disconnect")); });
    await act(async () => { await vi.advanceTimersByTimeAsync(GONE_WAIT_MS * GONE_TRIES); });
    await settle();
    expect(asked).toEqual(Array.from({ length: GONE_TRIES }, () => ({ url: `${LINK}status`, credentials: "omit" })));
    expect(document.querySelector("#status")!.textContent).toBe("Desktop disconnected. Reconnect to try again.");
  } finally {
    vi.useRealTimers();
  }
});

it("refuses a screen that is not this later.dog's own Mac link", async () => {
  openPage(new URLSearchParams({ screen: `https://evil.example${LINK}`, user: "jo" }).toString());
  await act(async () => root.render(createElement(DesktopViewer)));
  await settle();
  expect(viewers).toEqual([]);
  expect(document.querySelector("#status")!.textContent).toBe("This desktop link is invalid. Open it again from later.dog.");
});
