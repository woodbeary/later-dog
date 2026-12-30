import { describe, expect, it } from "vitest";

import { mayFoldAnswer } from "./may-fold-answer.ts";

const wrote = { role: "user" as const, kind: "text" as const, text: "Sort the archive." };
const started = { role: "bot" as const, kind: "text" as const, text: "Starting now." };
const asked = { role: "bot" as const, kind: "text" as const, text: "How many chairs?", roomRequest: { id: "r1", phase: "request" as const } };
const rows = [wrote, started, asked];

describe("whether an answer to a teammate can fold into one line", () => {
  it("can when it is news for the teammate", () => {
    expect(mayFoldAnswer(rows, ["r1"], "@Biz there are 42 chairs.\n\nThey are in the store room.", "Sam Reed")).toBe(true);
    expect(mayFoldAnswer(rows, ["r1"], "@Biz 42.\n\nSamples are in the drawer.", "Sam")).toBe(true);
    expect(mayFoldAnswer([wrote, asked], ["r1"], "@Biz 42.", undefined)).toBe(true);
  });

  it("cannot once the person has written since the question, or when nothing was asked", () => {
    expect(mayFoldAnswer([...rows, wrote], ["r1"], "@Biz there are 42 chairs.", "Sam")).toBe(false);
    expect(mayFoldAnswer(rows, [], "@Biz there are 42 chairs.", "Sam")).toBe(false);
  });

  it("cannot until a turn has ended on a reply to the person's question", () => {
    const question = { ...wrote, text: "How far are you?" };
    expect(mayFoldAnswer([question, asked], ["r1"], "@Biz 42.\n\nAbout half done.", "Sam")).toBe(false);
    expect(mayFoldAnswer([question, started, asked], ["r1"], "@Biz 42.\n\nAbout half done.", "Sam")).toBe(false);
    expect(mayFoldAnswer([question, { ...started, turnTerminal: true }, asked], ["r1"], "@Biz 42.", "Sam")).toBe(true);
    expect(mayFoldAnswer([{ ...wrote, text: "Can you sort the archive?" }, asked], ["r1"], "@Biz 42.", "Sam")).toBe(true);
  });

  it.each([
    "@Biz 42.\n\nShould I book the room?",
    "@Biz 42. Can you check the count? I will wait.",
    "@Biz here is the request.\n\n- **Test?** No sign of one.\n\n> I would like to request an interpreter, please.",
    "@Biz 42.\n\nLet me know which invoice you meant, and please send the file.",
    "@Biz 42. Sam would need to confirm the username.",
    "@Biz 42.\n\n- **To / Cc:** Sam Reed at the office; Cc Alex Poe.",
    "@Biz 42. Alex Poe wrote to Sam about it on Monday.",
    "@Biz 42.\n\nI need you to check the other list before I go on.",
  ])("can when its questions and requests are for the teammate: %s", (words) => {
    expect(mayFoldAnswer(rows, ["r1"], words, "Sam Reed")).toBe(true);
  });

  it.each([
    "@Biz 42.\n\nI still need Sam's ok before I send the invoice.",
    "@Biz 42. I am waiting on Sam Reed for the total.",
    "@Biz 42.\n\nSam, your export is ready.",
    "@Biz 42.\n\n@Sam your export is ready.",
    "@Biz 42.\n\nSam - your export is ready.",
    "@Biz 42.\n\nHi Sam, your export is ready.",
    "@Biz 42.\nSam, which folder should the export go in?",
    "@Biz 42. Sam, should I send the invoice now?",
    "@Biz 42.\n\nShould I send the invoice now, Sam?",
    "@Biz 42.\n\n**Sam**, can you approve it?",
    "@Biz 42.\n\n**Sam:** which account should pay?",
    "@Biz 42.\n\n- Sam: the vendor wants a signature.",
    "@Biz 42.\n\n> Sam, the vendor wants a signature.",
    "@Biz 42.\n\n## Sam, one thing first",
  ])("cannot when it speaks to the person by name: %s", (words) => {
    expect(mayFoldAnswer(rows, ["r1"], words, "Sam Reed")).toBe(false);
  });
});
