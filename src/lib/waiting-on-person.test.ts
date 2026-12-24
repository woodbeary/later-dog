import { describe, expect, it } from "vitest";
import { isSuggestion, pendingApprovals } from "@/components/PendingApproval";
import type { Message } from "@/state/store";
import { waitingOnPerson } from "./waiting-on-person";

const card = (extra: Partial<NonNullable<Message["card"]>> = {}): Message =>
  ({ id: "q", role: "bot", kind: "options", at: 1, card: { title: "Quill has a question", options: [], requestId: "r1", ...extra } }) as Message;

describe("waiting on the person", () => {
  it("is true while the open chat has a question or approval nobody answered", () => {
    expect(waitingOnPerson({ messages: [card()], activeLeafId: undefined })).toBe(true);
    expect(waitingOnPerson({ messages: [card({ answered: "Allow once" })], activeLeafId: undefined })).toBe(false);
    expect(waitingOnPerson({ messages: [card({ dismissed: true })], activeLeafId: undefined })).toBe(false);
    expect(waitingOnPerson({ messages: [{ id: "t", role: "bot", kind: "text", at: 1, text: "Hi" } as Message], activeLeafId: undefined })).toBe(false);
    expect(waitingOnPerson(undefined)).toBe(false);
  });

  it("is not waiting on a suggested trick, which also stands behind any real approval", () => {
    const suggested = card({ tool: "stage_skill", requestId: "r2", skillRequest: { suggested: true } as never });
    const approval = card({ tool: "Bash" });
    expect(waitingOnPerson({ messages: [suggested], activeLeafId: undefined })).toBe(false);
    expect(pendingApprovals([suggested, approval]).map(isSuggestion)).toEqual([false, true]);
    expect(pendingApprovals([suggested]).map(isSuggestion)).toEqual([true]);
  });

  it("is not waiting on a specialize offer or its Undo card", () => {
    for (const requestId of ["specialize-1a2b3c4d-digest", "specialize-undo-1a2b3c4d"]) {
      expect(waitingOnPerson({ messages: [card({ requestId })], activeLeafId: undefined }), requestId).toBe(false);
    }
  });
});
