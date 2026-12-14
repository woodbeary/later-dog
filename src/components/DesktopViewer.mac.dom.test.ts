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

const MAC = "4f0e2b8a-3c1d-4e5f-8a9b-0c1d2e3f4a5b";
const JOIN = `https://home.example/api/computer-screens/desktop/${MAC}/1999999999.${"A".repeat(43)}/`;
let root: Root;
let host: HTMLDivElement;
let answer: { status: number; body: Record<string, unknown> };
const asked: Array<{ url: string; method?: string }> = [];

async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
}

beforeEach(async () => {
  viewers.length = 0;
  asked.length = 0;
  answer = { status: 200, body: { joinUrl: JOIN, user: "jo" } };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    asked.push({ url, method: init?.method });
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  }));
  history.replaceState(null, "", `/desktop-viewer#target=mac/${MAC}`);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("opens This Mac through its Cloud link and asks for the Mac password only when the Mac asks", async () => {
  await act(async () => root.render(createElement(DesktopViewer)));
  await settle();
  expect(asked).toEqual([{ url: `/api/computer-screens/${MAC}/join`, method: "POST" }]);
  const [viewer] = viewers;
  expect(viewer!.url).toBe(`wss://home.example/api/computer-screens/desktop/${MAC}/1999999999.${"A".repeat(43)}/websockify`);
  expect(viewer!.options).toEqual({ shared: true });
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
  expect(document.querySelector("#status")!.textContent).toBe("This Mac didn't accept that password. Reconnect to try again.");
});

it("shows the Cloud's own words when the Mac can't open its screen", async () => {
  answer = { status: 409, body: { error: "Screen Sharing is off on this Mac. Turn it on in System Settings → General → Sharing → Screen Sharing.", screen: false } };
  await act(async () => root.render(createElement(DesktopViewer)));
  await settle();
  expect(viewers).toEqual([]);
  expect(document.querySelector("#status")!.textContent).toContain("Turn it on in System Settings → General → Sharing → Screen Sharing.");
});
