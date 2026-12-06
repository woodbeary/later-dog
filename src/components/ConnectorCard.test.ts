import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { Message } from "@/state/store";
import type { ConnectorCardData } from "../../shared/wire";
import { ConnectorCard } from "./ConnectorCard";

const connector = (patch: Partial<ConnectorCardData> = {}): ConnectorCardData => ({
  slug: "acme-crm",
  label: "Acme CRM",
  description: "Scout needs Acme CRM to look up the customer.",
  status: "required",
  resumeKey: "acme-1",
  ...patch,
});

const message = (card: ConnectorCardData): Message => ({ id: "card-1", role: "bot", kind: "connector", at: 1, connector: card });
const render = (card: ConnectorCardData) => renderToStaticMarkup(createElement(ConnectorCard, { botId: "scout", threadId: "scout-thread", message: message(card) }));
const words = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();

describe("the connector card", () => {
  it("asks to connect in the same card shell as other requests, with the initial in the tile and a dismiss button", () => {
    const html = render(connector());
    expect(html).toContain("data-request-card=\"active\"");
    expect(html).toContain("data-tour=\"connector\"");
    expect(words(html)).toContain("A Connect Acme CRM");
    expect(words(html)).toContain("Scout needs Acme CRM to look up the customer.");
    expect(words(html)).toContain("Connect securely");
    expect(html).toContain("aria-label=\"Not now\"");
  });

  it("asks to continue once connected, with no badge or footnote", () => {
    const html = render(connector({ status: "connected" }));
    expect(words(html)).toContain("Acme CRM connected");
    expect(words(html)).toContain("Continue the paused task when you're ready.");
    expect(words(html)).toContain("Continue task");
    expect(html).not.toMatch(/Ready to use|bg-success|Not now/);
  });

  it("settles to one quiet line once the dog carries on", () => {
    const html = render(connector({ status: "connected", resumed: true }));
    expect(html).toContain("data-request-settled=\"went-through\"");
    expect(words(html)).toBe("Connected Acme CRM");
    expect(html).not.toContain("data-tour");
  });

  it("shows one error line and Try again when connecting failed, and nothing once dismissed", () => {
    const html = render(connector({ status: "failed", error: "Acme CRM did not finish connecting." }));
    expect(html).toContain("role=\"alert\"");
    expect(words(html)).toContain("Try again");
    expect(render(connector({ dismissed: true }))).toBe("");
  });
});
