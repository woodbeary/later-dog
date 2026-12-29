import { describe, expect, it } from "vitest";
import { composeNotification } from "../notify.ts";
import type { Message } from "../store.ts";
import { postedOnlyFiles, turnOutput } from "./done-ping.ts";

let next = 0;
const said = (turnId: string | undefined, text: string, attachments?: Message["attachments"]): Message =>
  ({ id: `m${next += 1}`, at: next, role: "bot", kind: "text", text, ...(turnId ? { turnId } : {}), ...(attachments ? { attachments } : {}) });
const file = (name: string) => ({ kind: "file" as const, path: `/a/${name}`, mime: "application/pdf", name });
const image = { kind: "image" as const, path: "/a/i.png", mime: "image/png" };

describe("what a finished turn's ping says", () => {
  it("names the files a turn sent when it said nothing else", () => {
    const messages = [said("t1", "", [file("a.pdf")]), said("t1", "", [file("b.pdf")]), said("t1", "", [file("c.pdf"), file("d.pdf"), file("e.pdf"), file("f.pdf")])];
    expect(turnOutput(messages, "t1", "")).toBe("Sent 6 files");
    expect(turnOutput([said("t1", "", [file("report.pdf")])], "t1", "")).toBe("Sent report.pdf");
    expect(turnOutput([said("t1", "", [image]), said("t1", "", [image])], "t1", "")).toBe("Sent 2 images");
  });

  it("sends a 'finished' ping for a files-only turn instead of none", () => {
    const bot = { id: "b1", name: "Biscuit", threadId: "c1" };
    const output = turnOutput([said("t1", "", [file("a.pdf")]), said("t1", "", [file("b.pdf")])], "t1", "");
    expect(composeNotification("done", bot, "c1", output, { turnId: "t1" })).toMatchObject({ kind: "done", title: "Biscuit finished", body: "Sent 2 files", turnId: "t1" });
  });

  it("prefers the reply, then the turn's own words, and ignores other turns", () => {
    const messages = [said("t0", "", [file("old.pdf")]), said("t1", "Here they are"), said("t1", "", [file("a.pdf")])];
    expect(turnOutput(messages, "t1", "the final answer")).toBe("the final answer");
    expect(turnOutput(messages, "t1", "")).toBe("Here they are");
    expect(turnOutput(messages, "t2", "")).toBe("");
    expect(turnOutput([said(undefined, "", [file("x.pdf")])], undefined, "")).toBe("");
  });

  it("quotes the turn's own words before an answer it gave another dog", () => {
    const answer = { ...said("t1", "@Biz there are 42 chairs."), answeringDogs: ["Biz"] };
    expect(turnOutput([said("t1", "Counting the chairs now."), answer], "t1", "@Biz there are 42 chairs.")).toBe("Counting the chairs now.");
    expect(turnOutput([answer], "t1", "@Biz there are 42 chairs.")).toBe("@Biz there are 42 chairs.");
    expect(turnOutput([answer, said("t1", "All sorted.")], "t1", "All sorted.")).toBe("All sorted.");
  });

  it("tells a posted file apart from the turn's words, so the turn's reply is still its words", () => {
    expect(postedOnlyFiles(said("t1", "", [file("a.pdf")]))).toBe(true);
    expect(postedOnlyFiles(said("t1", "Here", [file("a.pdf")]))).toBe(false);
    expect(postedOnlyFiles(said("t1", ""))).toBe(false);
  });
});
