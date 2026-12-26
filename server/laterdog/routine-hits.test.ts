import { describe, expect, it } from "vitest";
import { withoutRoutinePrompts } from "./routine-hits.ts";

const hit = (threadId: string, messageId: string, role = "user") => ({ threadId, messageId, role });

describe("routine instructions in search results from the index", () => {
  it("drops them, keeps everything else and reads each chat once", () => {
    const reads: string[] = [];
    const rows = [
      { id: "typed", role: "user" },
      { id: "marked", role: "user", fromRoutine: true },
      { id: "cloud", role: "user", ownersRoutine: true },
    ];
    const kept = withoutRoutinePrompts(
      [hit("a", "typed"), hit("a", "marked"), hit("a", "cloud"), hit("a", "answer", "bot"), hit("b", "answer", "bot")],
      (threadId) => {
        reads.push(threadId);
        return rows;
      },
      10,
    );

    expect(kept.map((entry) => entry.messageId)).toEqual(["typed", "answer", "answer"]);
    expect(reads).toEqual(["a"]);
  });

  it("fills the page from further down when the newest matches are a routine's", () => {
    const rows = [{ id: "r1", role: "user", fromRoutine: true }, { id: "r2", role: "user", fromRoutine: true }, { id: "old", role: "user" }, { id: "older", role: "user" }];
    const kept = withoutRoutinePrompts([hit("a", "r1"), hit("a", "r2"), hit("a", "old"), hit("a", "older")], () => rows, 1);

    expect(kept.map((entry) => entry.messageId)).toEqual(["old"]);
  });
});
