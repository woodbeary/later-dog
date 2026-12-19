import { describe, expect, it } from "vitest";
import { askedToMessage, unaskedMessageText } from "./asked-to-message-dog.ts";
import type { AskLine } from "./asked-to-read-dogs.ts";

const designer = { id: "dog-designer", name: "App Designer" };
const audit = { id: "dog-audit", name: "Site Audit (iOS)" };
const person = (text: string, id = text): AskLine => ({ id, role: "user", text });
const dogSays = (text: string): AskLine => ({ id: text, role: "assistant", text });
const letterFrom = (dog: { id: string; name: string }, text: string): AskLine => ({ id: text, role: "user", text, peerAsk: { botId: dog.id, name: dog.name } });

describe("a dog messages another dog only when the person brought that dog into the chat", () => {
  it("refuses a dog the person never named, whatever the dog itself wrote about it", () => {
    const path = [person("Make the pricing page faster"), dogSays("I will hand the layout to App Designer")];
    expect(askedToMessage({ path, turnWords: ["Make the pricing page faster"], dog: designer })).toBe(false);
  });

  it("lets a dog the person named earlier in this chat be messaged in every later turn", () => {
    const path = [person("You are the project manager and App Designer is the designer"), dogSays("Understood"), person("Start on the pricing page")];
    expect(askedToMessage({ path, turnWords: ["Start on the pricing page"], dog: designer })).toBe(true);
    expect(askedToMessage({ path, turnWords: ["Start on the pricing page"], dog: audit })).toBe(false);
  });

  it("knows a dog by its name without the note in brackets and by its id", () => {
    expect(askedToMessage({ path: [person("have site audit check it")], turnWords: [], dog: audit })).toBe(true);
    expect(askedToMessage({ path: [person("send it to dog-audit")], turnWords: [], dog: audit })).toBe(true);
    expect(askedToMessage({ path: [person("run a site auditor over it")], turnWords: [], dog: audit })).toBe(false);
  });

  it("lets any dog be messaged in the turn the person asks for their dogs", () => {
    const path = [person("Split this between your teammates")];
    expect(askedToMessage({ path, turnWords: ["Split this between your teammates"], dog: designer })).toBe(true);
    expect(askedToMessage({ path, turnWords: ["Now finish the copy"], dog: designer })).toBe(false);
  });

  it("lets a dog answer a dog that wrote into this chat", () => {
    const path = [letterFrom(designer, "Which brand colour does the header use?")];
    expect(askedToMessage({ path, turnWords: [], dog: designer })).toBe(true);
    expect(askedToMessage({ path, turnWords: [], dog: audit })).toBe(false);
  });

  it("does not count another dog's letter that names a third dog as the person's words", () => {
    const path = [letterFrom(designer, "Ask Site Audit to check the header")];
    expect(askedToMessage({ path, turnWords: [], dog: audit })).toBe(false);
  });

  it("tells the dog nothing was sent and what to do instead", () => {
    expect(unaskedMessageText(["App Designer"])).toContain("has not brought App Designer into this chat");
    expect(unaskedMessageText(["App Designer"])).toContain("Nothing was sent.");
    expect(unaskedMessageText(["App Designer", "Scout", "Rex"])).toContain("App Designer, Scout and Rex");
  });
});
