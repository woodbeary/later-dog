// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Message } from "@/state/store";
import { SENT_GRACE_MS, sentMark, useJustSent } from "./just-sent";

const SENT_AT = 1_700_000_000_000;
const sending = (extra: Partial<Message> = {}): Message =>
  ({ id: "optimistic-s1", role: "user", kind: "text", text: "hello", at: SENT_AT, sendId: "s1", ...extra }) as Message;
const landed = (extra: Partial<Message> = {}): Message =>
  ({ id: "m1", role: "user", kind: "text", text: "hello", at: SENT_AT + 40_000, sendId: "s1", ...extra }) as Message;
const reply: Message = { id: "b1", role: "bot", kind: "text", text: "on it", at: SENT_AT + 3_000 } as Message;

describe("sentMark", () => {
  it("marks a message sent from this window at the moment it was sent here", () => {
    expect(sentMark(null, sending())).toEqual({ sendId: "s1", at: SENT_AT });
  });

  it("keeps the mark when the home's copy replaces the one on its way, whatever the home's clock says", () => {
    const mark = sentMark(null, sending());
    expect(sentMark(mark, landed())).toBe(mark);
  });

  it("marks nothing for a message that was already in the chat, held, or not a text from the person", () => {
    expect(sentMark(null, landed())).toBeNull();
    expect(sentMark(null, sending({ held: true }))).toBeNull();
    expect(sentMark(null, reply)).toBeNull();
    expect(sentMark(null, sending({ sendId: undefined }))).toBeNull();
    expect(sentMark(null, undefined)).toBeNull();
  });

  it("lets go once anything else is the newest message", () => {
    expect(sentMark(sentMark(null, sending()), reply)).toBeNull();
  });
});

describe("useJustSent", () => {
  let root: Root;
  const Probe = (props: { newest: Message | undefined; busy: boolean }) =>
    createElement("i", null, useJustSent(props.newest, props.busy) ? "sent" : "quiet");
  const render = (newest: Message | undefined, busy = false) => act(() => root.render(createElement(Probe, { newest, busy })));
  const shown = () => document.body.textContent;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(SENT_AT);
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
    vi.useRealTimers();
  });

  it("is on from the send itself, through the home's copy landing, until the home says the dog is busy", () => {
    render(sending());
    expect(shown()).toBe("sent");
    render(landed());
    expect(shown()).toBe("sent");
    render(landed(), true);
    expect(shown()).toBe("quiet");
  });

  it("does not come back when a turn ends without a reply inside the grace", () => {
    render(sending());
    render(landed(), true);
    render(landed(), false);
    expect(shown()).toBe("quiet");
  });

  it("gives up after the grace when the home never starts a turn", () => {
    render(sending());
    render(landed());
    act(() => vi.advanceTimersByTime(SENT_GRACE_MS - 1));
    expect(shown()).toBe("sent");
    act(() => vi.advanceTimersByTime(1));
    expect(shown()).toBe("quiet");
  });

  it("stays off for a message sent while the dog was already busy, and for one the outbox holds", () => {
    render(sending(), true);
    expect(shown()).toBe("quiet");
    render(sending({ id: "optimistic-s2", sendId: "s2", held: true }));
    expect(shown()).toBe("quiet");
  });

  it("is off once the dog's reply is the newest message", () => {
    render(sending());
    render(reply);
    expect(shown()).toBe("quiet");
  });
});
