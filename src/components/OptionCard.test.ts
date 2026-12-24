import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { OptionCard, canDismissOptionCard, shouldHideOnboardingCard } from "./OptionCard";
import { QUESTION_DISMISS_MESSAGE } from "../../shared/ask-question";
import { dismissResponse } from "@/lib/card-answer";
import { t } from "@/lib/i18n";
import { StoreProvider, type Message } from "@/state/store";

const msg = (partial: Partial<Message> & Pick<Message, "id" | "kind">): Message => ({
  role: "bot",
  at: 1,
  ...partial,
});

describe("shouldHideOnboardingCard", () => {
  it("keeps the morning note in the chat after the person writes, until they close it", () => {
    const note: Message = { id: "n", role: "bot", kind: "options", at: 1, card: { title: "Morning check", subtitle: "", options: ["Not now"], morningNote: true } };
    const asked: Message = { id: "u", role: "user", kind: "text", at: 2, text: "why did it fail?" };
    expect(shouldHideOnboardingCard(note, [note, asked])).toBe(false);
    expect(shouldHideOnboardingCard({ ...note, card: { ...note.card!, dismissed: true } }, [note])).toBe(true);
    expect(shouldHideOnboardingCard({ ...note, card: { ...note.card!, answered: "Not now", dismissed: true } }, [note, asked])).toBe(false);
  });

  const quiz = msg({
    id: "quiz",
    kind: "options",
    card: {
      title: "What do you mostly want help with?",
      subtitle: "Pick whatever's closest; we can always expand from there.",
      options: ["Work & projects"],
    },
  });
  const greeting = msg({ id: "hi", kind: "text", text: "Hey — I'm Echo." });
  const user = msg({ id: "u1", role: "user", kind: "text", text: "Hi bro" });

  it("keeps the quiz until the person talks", () => {
    expect(shouldHideOnboardingCard(quiz, [greeting, quiz])).toBe(false);
  });

  it("hides once a later user message is on the path", () => {
    expect(shouldHideOnboardingCard(quiz, [greeting, quiz, user])).toBe(true);
  });

  it("hides an answered or dismissed quiz even with no later user message", () => {
    expect(
      shouldHideOnboardingCard({ ...quiz, card: { ...quiz.card!, answered: "Work & projects" } }, [greeting, quiz]),
    ).toBe(true);
    expect(
      shouldHideOnboardingCard({ ...quiz, card: { ...quiz.card!, dismissed: true } }, [greeting, quiz]),
    ).toBe(true);
  });

  it("never hides a live permission or question card", () => {
    const ask = msg({
      id: "ask",
      kind: "options",
      card: {
        title: "Approval needed",
        subtitle: "run rm",
        options: ["Allow", "Deny"],
        requestId: "req-1",
        tool: "Bash",
      },
    });
    expect(shouldHideOnboardingCard(ask, [greeting, quiz, user, ask])).toBe(false);
    const question = msg({
      id: "q",
      kind: "options",
      card: {
        title: "Your bot has a question",
        subtitle: "which file?",
        options: [],
        requestId: "req-2",
      },
    });
    expect(shouldHideOnboardingCard(question, [user, question])).toBe(false);
  });
});

describe("OptionCard", () => {
  it("names its icon-only dismiss button", () => {
    const card = msg({ id: "quiz", kind: "options", card: { title: "Pick one", subtitle: "", options: ["A thing"] } });
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(OptionCard, { botId: "atlas", message: card })));
    expect(markup).toContain(`aria-label="${t("onboarding.card.dismiss")}"`);
  });
});

describe("canDismissOptionCard", () => {
  it("lets a live question be closed, which tells the dog instead of leaving it waiting", () => {
    const live: NonNullable<Message["card"]> = {
      title: "Your bot has a question",
      subtitle: "which file?",
      options: ["A", "B"],
      requestId: "req-1",
      requestType: "question",
    };
    expect(canDismissOptionCard(live)).toBe(true);
    expect(dismissResponse(live)).toEqual({ behavior: "answer", message: QUESTION_DISMISS_MESSAGE, dismiss: true });
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(OptionCard, {
      botId: "atlas", threadId: "thread", message: msg({ id: "ask", kind: "options", card: live }),
    })));
    expect(markup).toContain(`aria-label="${t("onboarding.card.dismiss")}"`);
    expect(canDismissOptionCard({ ...live, answered: "answer", dismissed: true })).toBe(false);
  });

  it("keeps approval and settled-card dismissal behavior", () => {
    expect(canDismissOptionCard({
      title: "Approval needed", subtitle: "run command", options: ["Allow", "Deny"], requestId: "req-2", tool: "Bash",
    })).toBe(true);
    expect(canDismissOptionCard({
      title: "Question", subtitle: "answered", options: [], requestId: "req-3", requestType: "question", answered: "answer",
    })).toBe(true);
  });
});
