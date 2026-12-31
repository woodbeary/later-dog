// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Message } from "@/state/store";
import type { SecureFormCardData } from "../../shared/secure-form";
import type { VaultDetailsView, VaultOffers } from "../../shared/vault";
import { SecureFormCard, secureFormReady, secureFormSettledLine } from "./SecureFormCard";

const form = (patch: Partial<SecureFormCardData> = {}): SecureFormCardData => ({
  title: "Sign in to Example",
  host: "example.com",
  fields: [
    { id: "email", label: "Email", type: "email" },
    { id: "password", label: "Password", type: "password" },
  ],
  status: "open",
  ...patch,
});

const message = (secureForm: SecureFormCardData): Message => ({
  id: "form-1",
  role: "bot",
  kind: "secret",
  at: 1,
  text: "Secure Form: Sign in to Example (example.com)",
  secureForm,
});

let root: Root | null = null;

function mount(card: SecureFormCardData) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root!.render(createElement(SecureFormCard, { botId: "pepper", botName: "Pepper", threadId: "pepper-thread", message: message(card) })));
  return host;
}

const card = () => document.querySelector<HTMLElement>("[data-secure-form]")!;
const dialog = () => document.querySelector<HTMLElement>("[role=dialog]");
const openButton = () => document.querySelector<HTMLButtonElement>("button[aria-haspopup=dialog]");
const input = (id: string) => document.querySelector<HTMLInputElement>(`[data-secure-field=${id}]`)!;
const continueButton = () => document.querySelector<HTMLButtonElement>("button[type=submit]")!;
const press = (node: HTMLElement) => flushSync(() => node.click());
const type = (field: HTMLInputElement, value: string) => flushSync(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});

function later(offers: VaultOffers | null = null, details: VaultDetailsView | null = null) {
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/vault/offers")) {
      return offers ? new Response(JSON.stringify(offers), { status: 200 }) : new Response(JSON.stringify({ error: "no" }), { status: 404 });
    }
    if (url === "/api/vault/details") {
      return details ? new Response(JSON.stringify(details), { status: 200 }) : new Response(JSON.stringify({ error: "no" }), { status: 404 });
    }
    sent.push({ url, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ card: form({ status: "sending" }) }), { status: 200 });
  }));
  return sent;
}

const KIT = { id: "login-1", site: "example.com", username: "kit@example.com", updatedAt: 1 };
const CHECKOUT: Partial<SecureFormCardData> = {
  title: "Delivery details",
  host: "shop.example.com",
  fields: [
    { id: "name", label: "Full name", type: "text", autocomplete: "name" },
    { id: "street", label: "Address", type: "text", autocomplete: "address-line1" },
    { id: "unit", label: "Apartment", type: "text", autocomplete: "address-line2", optional: true },
    { id: "zip", label: "ZIP code", type: "text", autocomplete: "postal-code" },
  ],
};

function fillIn() {
  press(openButton()!);
  type(input("email"), "kit@example.com");
  type(input("password"), " hunter2 ");
}

beforeEach(() => {
  later();
});

afterEach(() => {
  flushSync(() => root?.unmount());
  root = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("the Secure Form card", () => {
  it("sits in the chat as one quiet line with a single Open button", () => {
    mount(form());
    expect(card().getAttribute("aria-label")).toBe("Pepper asks for sign-in details");
    expect(card().dataset.secureForm).toBe("open");
    expect(card().textContent).toContain("Sign in to Example");
    expect(card().querySelector("[data-request-card]")?.textContent).toContain("example.com");
    expect(card().textContent).not.toContain("Secure Form");
    expect(openButton()?.textContent).toBe("Open");
    expect(openButton()?.getAttribute("aria-label")).toBe("Open Secure Form: Sign in to Example");
    expect(dialog()).toBeNull();
  });

  it("shows the known account in the row and below the dialog title, with a save offer", async () => {
    const sent = later({ available: true, logins: [], lookalike: null });
    mount(form({ title: "Sign in to example.com", fields: [{ id: "password", label: "Password", type: "password" }], account: "account@example.test" }));
    expect(card().textContent).toContain("example.com · account@example.test");
    press(openButton()!);
    expect(dialog()?.querySelector("[data-secure-form-account]")?.textContent).toBe("account@example.test");
    expect(document.querySelector("[data-secure-field=email]")).toBeNull();
    await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>("[data-vault-save]")?.checked).toBe(false));
    press(document.querySelector<HTMLInputElement>("[data-vault-save]")!);
    expect(document.querySelector<HTMLInputElement>("[data-vault-save]")!.checked).toBe(true);
    type(input("password"), "fixture password");
    press(continueButton());
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(sent).toEqual([{ url: "/api/bots/pepper/secure-forms/form-1/submit", body: { threadId: "pepper-thread", values: { password: "fixture password" }, save: true, saveChoice: true } }]);
  });

  it("requires an explicit choice before updating a page-hinted saved account", async () => {
    const sent = later({ available: true, logins: [KIT], lookalike: null });
    mount(form({ fields: [{ id: "password", label: "Password", type: "password" }], account: KIT.username }));
    press(openButton()!);
    await vi.waitFor(() => expect(document.querySelector("[data-vault-type]")).not.toBeNull());
    press(document.querySelector<HTMLButtonElement>("[data-vault-type]")!);
    const box = document.querySelector<HTMLInputElement>("[data-vault-save]")!;
    expect(box.checked).toBe(false);
    expect(box.closest("label")!.textContent).toContain(KIT.username);
    type(input("password"), "fixture password");
    press(continueButton());
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(sent).toEqual([{ url: "/api/bots/pepper/secure-forms/form-1/submit", body: { threadId: "pepper-thread", values: { password: "fixture password" } } }]);
  });

  it("records saveChoice false only when the person explicitly toggles the Save box", async () => {
    const sent = later({ available: true, logins: [], lookalike: null });
    mount(form({ fields: [{ id: "password", label: "Password", type: "password" }], account: "account@example.test" }));
    press(openButton()!);
    await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>("[data-vault-save]")).not.toBeNull());
    const box = document.querySelector<HTMLInputElement>("[data-vault-save]")!;
    press(box);
    press(box);
    expect(box.checked).toBe(false);
    type(input("password"), "fixture password");
    press(continueButton());
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(sent).toEqual([{ url: "/api/bots/pepper/secure-forms/form-1/submit", body: { threadId: "pepper-thread", values: { password: "fixture password" }, saveChoice: false } }]);
  });

  it("starts ticked on email+password after an email-only step and unticked for a hint after a username-less saved login failed", async () => {
    later({ available: true, logins: [], lookalike: null });
    mount(form({ tried: { username: "entered@example.test", usernameFromPerson: true } }));
    press(openButton()!);
    await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>("[data-vault-save]")).not.toBeNull());
    expect(document.querySelector<HTMLInputElement>("[data-vault-save]")!.checked).toBe(true);
    flushSync(() => root?.unmount());
    document.body.innerHTML = "";
    mount(form({ fields: [{ id: "password", label: "Password", type: "password" }], account: "hint@example.test", tried: { login: "login-1", rejected: true } }));
    press(openButton()!);
    await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>("[data-vault-save]")).not.toBeNull());
    expect(document.querySelector<HTMLInputElement>("[data-vault-save]")!.checked).toBe(false);
  });

  it("offers no Save box for non-login password steps such as One-time password or Security token", async () => {
    const sent = later({ available: true, logins: [], lookalike: null });
    mount(form({ fields: [{ id: "password", label: "One-time password", type: "password" }], account: "account@example.test" }));
    press(openButton()!);
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    expect(document.querySelector("[data-vault-save]")).toBeNull();
    type(input("password"), "123456");
    press(continueButton());
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(sent).toEqual([{ url: "/api/bots/pepper/secure-forms/form-1/submit", body: { threadId: "pepper-thread", values: { password: "123456" } } }]);
  });

  it("keeps an explicit untick even when a rejected form refers to a saved login", async () => {
    later({ available: true, logins: [KIT], lookalike: null });
    mount(form({ tried: { username: KIT.username, login: KIT.id, save: false, rejected: true } }));
    press(openButton()!);
    await vi.waitFor(() => expect(document.querySelector("[data-vault-save]")).not.toBeNull());
    expect(document.querySelector<HTMLInputElement>("[data-vault-save]")!.checked).toBe(false);
  });

  it("keeps an account-only password's opt-out and rejected save choice", async () => {
    const sent = later({ available: true, logins: [], lookalike: null });
    mount(form({ fields: [{ id: "password", label: "Password", type: "password" }], account: "account@example.test", tried: { rejected: true, username: "account@example.test" } }));
    expect(card().textContent).toContain("example.com · account@example.test");
    press(openButton()!);
    await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>("[data-vault-save]")).not.toBeNull());
    expect(document.querySelector<HTMLInputElement>("[data-vault-save]")!.checked).toBe(false);
    type(input("password"), "fixture password");
    press(continueButton());
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(sent).toEqual([{ url: "/api/bots/pepper/secure-forms/form-1/submit", body: { threadId: "pepper-thread", values: { password: "fixture password" } } }]);
  });

  it("still offers no save for a known account on a lookalike site", async () => {
    later({ available: true, logins: [], lookalike: "example.org" });
    mount(form({ fields: [{ id: "password", label: "Password", type: "password" }], account: "account@example.test" }));
    press(openButton()!);
    await vi.waitFor(() => expect(document.querySelector("[data-vault-lookalike]")).not.toBeNull());
    expect(document.querySelector("[data-vault-save]")).toBeNull();
  });

  it("closes for now from a quiet Not now beside Open, without opening the form", async () => {
    const sent = later();
    mount(form());
    const notNow = document.querySelector<HTMLButtonElement>("[data-secure-form-not-now]")!;
    expect(notNow.getAttribute("aria-label")).toBe("Not now");
    press(notNow);
    await vi.waitFor(() => expect(sent).toEqual([{ url: "/api/bots/pepper/secure-forms/form-1/dismiss", body: { threadId: "pepper-thread" } }]));
    expect(dialog()).toBeNull();
  });

  it("says so when Not now doesn't go through, and keeps the form there to open", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "offline" }), { status: 503 })));
    mount(form());
    press(document.querySelector<HTMLButtonElement>("[data-secure-form-not-now]")!);
    await vi.waitFor(() => expect(document.querySelector("[data-secure-form-close-failed]")?.textContent).toBe("That didn't go through. Try again."));
    expect(openButton()).not.toBeNull();
  });

  it("offers no Not now once the details are on their way", () => {
    mount(form({ status: "sending", until: Date.now() + 60_000 }));
    expect(document.querySelector("[data-secure-form-not-now]")).toBeNull();
  });

  it("opens a sealed form with a labelled field for each detail, starting at the first", () => {
    mount(form());
    press(openButton()!);
    const sheet = dialog()!;
    expect(sheet.getAttribute("aria-modal")).toBe("true");
    expect(document.getElementById(sheet.getAttribute("aria-labelledby")!)?.textContent).toBe("Sign in to Example");
    expect(input("email").type).toBe("email");
    expect(input("email").autocomplete).toBe("off");
    expect(input("password").type).toBe("password");
    expect(input("password").autocomplete).toBe("new-password");
    expect(document.querySelector(`label[for="${input("email").id}"]`)?.textContent).toBe("Email");
    expect(document.querySelector(`label[for="${input("password").id}"]`)?.textContent).toBe("Password");
    expect(document.activeElement).toBe(input("email"));
    expect(sheet.textContent).toContain("Never shown in chat. Only typed into example.com.");
    expect(continueButton().disabled).toBe(true);
  });

  it("lets the person peek at a password and hide it again", () => {
    mount(form());
    press(openButton()!);
    const eye = document.querySelector<HTMLButtonElement>("button[aria-controls]")!;
    expect(eye.getAttribute("aria-controls")).toBe(input("password").id);
    expect(eye.getAttribute("aria-label")).toBe("Show Password");
    expect(eye.getAttribute("aria-pressed")).toBe("false");
    press(eye);
    expect(input("password").type).toBe("text");
    expect(eye.getAttribute("aria-label")).toBe("Hide Password");
    expect(eye.getAttribute("aria-pressed")).toBe("true");
    press(eye);
    expect(input("password").type).toBe("password");
  });

  it("only lets the person continue once every field has something in it", () => {
    mount(form());
    press(openButton()!);
    type(input("email"), "   ");
    type(input("password"), "hunter2");
    expect(continueButton().disabled).toBe(true);
    type(input("email"), "kit@example.com");
    expect(continueButton().disabled).toBe(false);
  });

  it("sends the details to later.dog rather than the chat, then closes", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ card: form({ status: "sending" }) }), { status: 200 });
    }));
    mount(form());
    fillIn();
    press(continueButton());
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(calls).toEqual([{
      url: "/api/bots/pepper/secure-forms/form-1/submit",
      body: { threadId: "pepper-thread", values: { email: "kit@example.com", password: " hunter2 " } },
    }]);
    expect(document.activeElement).toBe(openButton());
  });

  it.each([
    [400, "Something in a field can't be typed into a web page. Check each field."],
    [409, "That didn't go through. Try again."],
    [500, "That didn't go through. Try again."],
  ])("keeps the form open and says so when later.dog answers %i", async (status, text) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "no" }), { status })));
    mount(form());
    fillIn();
    press(continueButton());
    await vi.waitFor(() => expect(document.querySelector("[role=alert]")?.textContent).toBe(text));
    expect(dialog()).not.toBeNull();
    expect(input("email").value).toBe("kit@example.com");
    expect(continueButton().disabled).toBe(false);
  });

  it("closes without sending anything from the close button or Escape", () => {
    const sent = later();
    mount(form());
    fillIn();
    press(document.querySelector<HTMLButtonElement>("button[aria-label=Close]")!);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(openButton());
    press(openButton()!);
    expect(input("email").value).toBe("");
    flushSync(() => dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(dialog()).toBeNull();
    expect(sent).toEqual([]);
  });

  it("offers the login saved for the site and fills the form with it, without the person typing", async () => {
    const sent = later({ available: true, logins: [KIT], lookalike: null });
    mount(form());
    press(openButton()!);
    await vi.waitFor(() => expect(document.querySelector("[data-vault-offers]")?.textContent).toContain("kit@example.com"));
    press(document.querySelector<HTMLButtonElement>("button[aria-label='Sign in to example.com as kit@example.com']")!);
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(sent).toEqual([{ url: "/api/bots/pepper/secure-forms/form-1/submit", body: { threadId: "pepper-thread", login: "login-1" } }]);
  });

  it("offers no way to let the dog use the saved login without asking", async () => {
    later({ available: true, logins: [KIT], lookalike: null });
    mount(form());
    press(openButton()!);
    await vi.waitFor(() => expect(document.querySelector("[data-vault-offers]")).not.toBeNull());
    expect(document.querySelector("[data-vault-offers] input[type=checkbox]")).toBeNull();
    expect(document.querySelector("[data-vault-offers]")?.textContent).not.toContain("without asking");
  });

  it("warns about a site that only looks like one with a saved login, and offers nothing to save there", async () => {
    later({ available: true, logins: [], lookalike: "example.org" });
    mount(form());
    press(openButton()!);
    await vi.waitFor(() => expect(document.querySelector("[data-vault-lookalike]")?.textContent).toContain("This is example.com, not example.org"));
    expect(document.querySelector("[data-vault-offers]")).toBeNull();
    expect(document.querySelector("[data-vault-save]")).toBeNull();
  });

  it("keeps a typed login once it works unless the person unticks it, and says so", async () => {
    const sent = later({ available: true, logins: [], lookalike: null });
    mount(form());
    fillIn();
    await vi.waitFor(() => expect(document.querySelector("[data-vault-save]")).not.toBeNull());
    const box = document.querySelector<HTMLInputElement>("[data-vault-save]")!;
    expect(box.checked).toBe(true);
    expect(box.closest("label")!.textContent).toBe("Save to your vault once it works");
    expect(continueButton().textContent).toBe("Sign in");
    press(continueButton());
    await vi.waitFor(() => expect(dialog()).toBeNull());
    press(openButton()!);
    type(input("email"), "kit@example.com");
    type(input("password"), "other");
    await vi.waitFor(() => expect(document.querySelector("[data-vault-save]")).not.toBeNull());
    press(document.querySelector<HTMLInputElement>("[data-vault-save]")!);
    press(continueButton());
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(sent).toEqual([
      { url: "/api/bots/pepper/secure-forms/form-1/submit", body: { threadId: "pepper-thread", values: { email: "kit@example.com", password: " hunter2 " }, save: true } },
      { url: "/api/bots/pepper/secure-forms/form-1/submit", body: { threadId: "pepper-thread", values: { email: "kit@example.com", password: "other" }, saveChoice: false } },
    ]);
  });

  it("shows each saved account once, even when two logins differ only in letter case, and each row signs in", async () => {
    const sent = later({ available: true, logins: [KIT, { ...KIT, id: "login-2", username: "Kit@Example.com", updatedAt: 2 }, { ...KIT, id: "login-3", username: "sam@example.com" }], lookalike: null });
    mount(form());
    press(openButton()!);
    await vi.waitFor(() => expect(document.querySelectorAll("[data-vault-login]")).toHaveLength(2));
    expect([...document.querySelectorAll<HTMLElement>("[data-vault-login]")].map((row) => row.dataset.vaultLogin)).toEqual(["login-2", "login-3"]);
    expect([...document.querySelectorAll("[data-vault-offers] button")].map((button) => button.textContent)).not.toContain("Use");
    expect(continueButton()).toBeNull();
    expect(input("email")).toBeNull();
    press(document.querySelector<HTMLButtonElement>("[data-vault-login=login-3]")!);
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(sent).toEqual([{ url: "/api/bots/pepper/secure-forms/form-1/submit", body: { threadId: "pepper-thread", login: "login-3" } }]);
  });

  it("types a different login from a quiet link, offers to update an account it already keeps, and goes back to the saved ones", async () => {
    later({ available: true, logins: [KIT], lookalike: null });
    mount(form());
    press(openButton()!);
    await vi.waitFor(() => expect(document.querySelector("[data-vault-type]")).not.toBeNull());
    press(document.querySelector<HTMLButtonElement>("[data-vault-type]")!);
    expect(document.activeElement).toBe(input("email"));
    type(input("email"), "KIT@example.com");
    expect(document.querySelector("[data-vault-save]")!.closest("label")!.textContent).toBe("Update your vault once it works");
    press(document.querySelector<HTMLButtonElement>("[data-vault-pick]")!);
    expect(document.querySelectorAll("[data-vault-login]")).toHaveLength(1);
  });

  it("opens again on the fields after the site turned a try down, with the email kept and the site's words", async () => {
    const sent = later({ available: true, logins: [KIT], lookalike: null });
    mount(form({ tried: { username: "kit@example.com", rejected: true, said: "Incorrect password.", save: true } }));
    expect(card().querySelector("[data-secure-form-rejected]")?.textContent).toBe("That sign-in didn't work");
    expect(openButton()?.textContent).toBe("Try again");
    press(openButton()!);
    await vi.waitFor(() => expect(document.querySelector("[data-vault-save]")).not.toBeNull());
    expect(document.querySelector("[data-secure-form-retry]")?.textContent).toBe("That sign-in didn't workexample.com said “Incorrect password.”");
    expect(input("email").value).toBe("kit@example.com");
    expect(document.activeElement).toBe(input("password"));
    expect(document.querySelector("[data-vault-pick]")).toBeNull();
    expect(continueButton().textContent).toBe("Try again");
    type(input("password"), "right");
    press(continueButton());
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(sent).toEqual([{ url: "/api/bots/pepper/secure-forms/form-1/submit", body: { threadId: "pepper-thread", values: { email: "kit@example.com", password: "right" }, save: true } }]);
  });

  it("names the saved login whose password didn't work, and offers to update it", async () => {
    later({ available: true, logins: [KIT], lookalike: null });
    mount(form({ tried: { username: "kit@example.com", login: "login-1", rejected: true } }));
    press(openButton()!);
    await vi.waitFor(() => expect(document.querySelector("[data-vault-save]")).not.toBeNull());
    expect(document.querySelector("[data-secure-form-retry]")?.textContent).toBe("The saved password for kit@example.com didn't workType the current password. Your vault updates once it works.");
    expect(document.querySelector<HTMLInputElement>("[data-vault-save]")!.checked).toBe(true);
    expect(document.querySelector("[data-vault-save]")!.closest("label")!.textContent).toBe("Update your vault once it works");
  });

  it("says signed in on the site once the dog confirms it, and whether the login was kept, in one quiet line", () => {
    mount(form({ status: "filled", outcome: "signed-in", vault: "saved" }));
    expect(card().tagName).toBe("P");
    expect(card().dataset.requestSettled).toBe("went-through");
    expect(card().textContent).toBe("Signed in on example.com · Saved to your vault");
    expect(card().querySelector("span[title]")?.getAttribute("title")).toBe("Signed in on example.com · Saved to your vault");
    flushSync(() => root?.unmount());
    document.body.innerHTML = "";
    mount(form({ status: "filled", vault: "unsure" }));
    expect(card().textContent).toBe("Typed in on example.com · Not saved to your vault");
    flushSync(() => root?.unmount());
    document.body.innerHTML = "";
    mount(form({ status: "filled", outcome: "next-step" }));
    expect(card().textContent).toBe("Accepted on example.com, one more step");
  });

  it("fills a checkout form from the person's details in one press, for them to check before Continue", async () => {
    const sent = later(null, { available: true, details: { name: "Kit Doe", "postal-code": "94110", tel: "555 0100" } });
    mount(form(CHECKOUT));
    press(openButton()!);
    await vi.waitFor(() => expect(document.querySelector("[data-use-details]")?.textContent).toBe("Use my details"));
    expect(document.querySelector(`label[for='${input("unit").id}']`)?.textContent).toBe("Apartment · optional");
    press(document.querySelector<HTMLButtonElement>("[data-use-details]")!);
    expect([input("name").value, input("street").value, input("unit").value, input("zip").value]).toEqual(["Kit Doe", "", "", "94110"]);
    expect(continueButton().disabled).toBe(true);
    type(input("street"), "1 Main St");
    expect(continueButton().disabled).toBe(false);
    press(continueButton());
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(sent).toEqual([{
      url: "/api/bots/pepper/secure-forms/form-1/submit",
      body: { threadId: "pepper-thread", values: { name: "Kit Doe", street: "1 Main St", unit: "", zip: "94110" } },
    }]);
  });

  it("saves typed contact details to the person's details only when they tick it", async () => {
    const sent = later(null, { available: true, details: {} });
    mount(form(CHECKOUT));
    press(openButton()!);
    await vi.waitFor(() => expect(document.querySelector("[data-vault-save]")).not.toBeNull());
    expect(document.querySelector("[data-use-details]")).toBeNull();
    expect(document.querySelector("[data-vault-save]")!.closest("label")!.textContent).toBe("Save these to my details");
    type(input("name"), "Kit Doe");
    type(input("street"), "1 Main St");
    type(input("zip"), "94110");
    press(document.querySelector<HTMLInputElement>("[data-vault-save]")!);
    press(continueButton());
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(sent).toEqual([{
      url: "/api/bots/pepper/secure-forms/form-1/submit",
      body: { threadId: "pepper-thread", values: { name: "Kit Doe", street: "1 Main St", unit: "", zip: "94110" }, save: true },
    }]);
  });

  it("never asks for the person's details on a sign-in form", async () => {
    later({ available: true, logins: [KIT], lookalike: null }, { available: true, details: { name: "Kit Doe" } });
    mount(form());
    press(openButton()!);
    await vi.waitFor(() => expect(document.querySelector("[data-vault-offers]")).not.toBeNull());
    expect(document.querySelector("[data-use-details]")).toBeNull();
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).not.toContain("/api/vault/details");
  });

  it("names the saved login on an open card, and says it is typing the saved login once sent", () => {
    mount(form({ saved: { username: "kit@example.com" } }));
    expect(card().querySelector("[data-request-card]")?.textContent).toContain("example.com · kit@example.com");
    flushSync(() => root?.unmount());
    document.body.innerHTML = "";
    mount(form({ status: "sending", until: Date.now() + 60_000, saved: { username: "kit@example.com" } }));
    expect(card().textContent).toBe("Typing your saved login on example.com");
    expect(card().dataset.requestSettled).toBe("busy");
  });

  it.each([
    ["sending", { status: "sending", until: Date.now() + 60_000 }, "Typing it in on example.com", "busy"],
    ["filled", { status: "filled" }, "Typed in on example.com", "went-through"],
    ["expired", { status: "expired" }, "Not filled · the form expired", "did-not"],
    ["superseded", { status: "superseded" }, "Replaced by a newer form", "did-not"],
    ["expired", { status: "sending", until: Date.now() - 1 }, "Not filled · the form expired", "did-not"],
  ] as const)("trades its card for one quiet %s line once sent", (shown, patch, label, outcome) => {
    mount(form(patch));
    expect(card().dataset.secureForm).toBe(shown);
    expect(card().dataset.requestSettled).toBe(outcome);
    expect(card().textContent).toBe(label);
    expect(card().querySelector("[data-request-card]")).toBeNull();
    expect(openButton()).toBeNull();
  });

  it("opens from anywhere on the card while it waits, and not once it is sent", () => {
    mount(form());
    press(card().querySelector<HTMLElement>("[data-request-card]")!);
    expect(dialog()).not.toBeNull();
    flushSync(() => root?.unmount());
    document.body.innerHTML = "";
    mount(form({ status: "filled" }));
    press(card());
    expect(dialog()).toBeNull();
  });

  it("stops saying it is filling in once the details are cleared", async () => {
    mount(form({ status: "sending", until: Date.now() + 30 }));
    expect(card().textContent).toBe("Typing it in on example.com");
    await vi.waitFor(() => expect(card().dataset.secureForm).toBe("expired"));
    expect(card().textContent).toBe("Not filled · the form expired");
  });

});

describe("Secure Form wording", () => {
  it("names each settled state in one plain line with the site", () => {
    const card = form();
    expect(["open", "sending", "filled", "expired", "superseded"].map((status) => secureFormSettledLine(card, status as SecureFormCardData["status"])?.text ?? null))
      .toEqual([null, "Typing it in on example.com", "Typed in on example.com", "Not filled · the form expired", "Replaced by a newer form"]);
    expect(secureFormSettledLine({ ...card, outcome: "signed-in" }, "filled")).toEqual({ outcome: "went-through", text: "Signed in on example.com" });
    expect(secureFormSettledLine({ ...card, outcome: "next-step" }, "expired")?.text).toBe("Accepted on example.com, one more step");
    expect(secureFormSettledLine({ ...card, outcome: "signed-in" }, "superseded")?.text).toBe("Replaced by a newer form");
    expect(secureFormSettledLine({ ...card, outcome: "signed-in" }, "open")).toBeNull();
    expect(["dismissed", "replied"].map((status) => secureFormSettledLine(card, status as SecureFormCardData["status"])))
      .toEqual([{ outcome: "did-not", text: "Closed for now" }, { outcome: "did-not", text: "Answered in chat" }]);
  });

  it("counts a password of spaces as filled in, but not other fields", () => {
    const fields = form().fields;
    expect(secureFormReady(fields, { email: "kit@example.com", password: "  " })).toBe(true);
    expect(secureFormReady(fields, { email: "  ", password: "hunter2" })).toBe(false);
    expect(secureFormReady(fields, { email: "kit@example.com" })).toBe(false);
  });
});
