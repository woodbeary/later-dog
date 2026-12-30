import { expect, it } from "vitest";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import type { OptionCardData } from "../../shared/wire.ts";
import { requestCardResolution } from "./native-request-resolution.ts";

const event: Extract<RuntimeEvent, { type: "request.resolved" }> = { type: "request.resolved", eventId: "event", threadId: "thread", provider: "codex", createdAt: "2026-10-16T20:00:00Z", requestId: "request", behavior: "deny", source: "system" };
const card: OptionCardData = { title: "Question", subtitle: "Which one?", options: ["A", "B"], requestType: "question", nativeActorId: "child", nativeActorLabel: "Researcher" };

it("closes externally resolved native questions without inventing a denial or an answer", () => {
  expect({ ...card, ...requestCardResolution(card, { ...event, resolvedExternally: true }) }).toMatchObject({ answered: "resolved", answeredText: "Resolved by Codex", dismissed: false, nativeActorId: "child", nativeActorLabel: "Researcher" });
  expect(requestCardResolution({ ...card, requestType: "permission" }, { ...event, resolvedExternally: true })).toMatchObject({ answered: "resolved", dismissed: false });
});

it("keeps normal persistent questions waiting through system cancellation and preserves explicit answers", () => {
  expect(requestCardResolution(card, event)).toBeUndefined();
  expect(requestCardResolution(card, { ...event, behavior: "answer", source: "user" })).toEqual({ answered: "answer", dismissed: false });
  expect(requestCardResolution({ ...card, requestType: "permission" }, event)).toEqual({ answered: "deny", dismissed: true });
});

it("leaves an approval nobody answered open while later.dog stops, and still records what a person or a time limit decided", () => {
  const approval: OptionCardData = { ...card, requestType: "permission" };
  expect(requestCardResolution(approval, event, true)).toBeUndefined();
  expect(requestCardResolution(approval, { ...event, behavior: "allow", source: "user" }, true)).toEqual({ answered: "allow", dismissed: false });
  expect(requestCardResolution(approval, { ...event, source: "timeout" }, true)).toEqual({ answered: "deny", dismissed: true });
});
