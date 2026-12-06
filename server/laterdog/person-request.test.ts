import { describe, expect, it } from "vitest";
import { openPersonRequest, personRequestOf, type PersonRequestMessage } from "./person-request.ts";

const said = (role: "user" | "bot", text = "hi"): PersonRequestMessage & { text: string } => ({ role, text });
const takeover = (status: "waiting" | "in-control" | "done" | "skipped" | "replied", step = "Sign in to the bank"): PersonRequestMessage =>
  ({ role: "bot", card: { takeoverRequest: { status, step } } });
const form = (status: "open" | "sending" | "filled" | "expired" | "superseded", title = "Sign in to GitHub"): PersonRequestMessage =>
  ({ role: "bot", secureForm: { status, title } });
const key = (state: { provided?: boolean; dismissed?: boolean; superseded?: boolean } = {}): PersonRequestMessage =>
  ({ role: "bot", secret: { label: "Stripe API key", ...state } });

describe("what a dog is waiting on the person for", () => {
  it("names an open take-over step, an open form and an unanswered key", () => {
    expect(personRequestOf(takeover("waiting"))).toBe("Sign in to the bank");
    expect(personRequestOf(takeover("in-control"))).toBe("Sign in to the bank");
    expect(personRequestOf(form("open"))).toBe("Sign in to GitHub");
    expect(personRequestOf(key())).toBe("Stripe API key");
  });

  it("lets go once the person has acted on it", () => {
    for (const status of ["done", "skipped", "replied"] as const) expect(personRequestOf(takeover(status))).toBeNull();
    for (const status of ["sending", "filled", "expired", "superseded"] as const) expect(personRequestOf(form(status))).toBeNull();
    expect(personRequestOf(key({ provided: true }))).toBeNull();
    expect(personRequestOf(key({ dismissed: true }))).toBeNull();
    expect(personRequestOf(key({ superseded: true }))).toBeNull();
    expect(personRequestOf(said("bot"))).toBeNull();
  });

  it("finds the newest open request after the person's last message, while the dog keeps talking", () => {
    expect(openPersonRequest([said("user", "log in for me"), said("bot"), form("open"), said("bot", "Fill in the form and I'll carry on.")])).toBe("Sign in to GitHub");
    expect(openPersonRequest([said("user"), takeover("done"), takeover("waiting", "Approve the payment")])).toBe("Approve the payment");
  });

  it("stops waiting once the person writes again, or when nothing is open", () => {
    expect(openPersonRequest([form("open"), said("user", "I submitted")])).toBeUndefined();
    expect(openPersonRequest([said("user"), form("sending"), said("bot")])).toBeUndefined();
    expect(openPersonRequest([])).toBeUndefined();
  });
});
