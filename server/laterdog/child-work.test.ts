import { expect, it } from "vitest";
import { childOutcome, personWroteIn, TURN_FAILED, writtenByDog } from "./child-work.ts";

const opened = (botId: string) => ({ botId, name: "Olive", kind: "work" as const, threadId: "lead", at: 1 });
const asked = { role: "user" };
const said = { role: "bot" };

it("treats a task as the dog's own writing until the person writes in it", () => {
  expect(writtenByDog(opened("olive"), "olive", [asked, said])).toBe(true);
  expect(writtenByDog(opened("olive"), "olive", [asked, said, asked])).toBe(false);
  expect(writtenByDog(opened("pip"), "olive", [asked])).toBe(false);
  expect(writtenByDog(undefined, "olive", [asked])).toBe(false);
  expect(personWroteIn([asked])).toBe(false);
});

it("reads how a child's work ended only from how its turns ended", () => {
  const reply = (turnSucceeded?: boolean) => ({ role: "bot", kind: "text", text: "Checking now.", at: 5, ...(turnSucceeded === undefined ? {} : { turnTerminal: true, turnSucceeded }) });
  expect(childOutcome([reply()], 0)).toEqual({ state: "open" });
  expect(childOutcome([reply(false)], 0)).toEqual({ state: "failed", why: TURN_FAILED });
  expect(childOutcome([reply(true)], 0)).toEqual({ state: "done", reply: "Checking now." });
  expect(childOutcome([reply(true)], 6)).toEqual({ state: "open" });
  expect(childOutcome([{ role: "bot", kind: "activity", at: 5, tool: { name: "error: nothing to run on", ok: false, itemId: "call-1" } }], 0)).toEqual({ state: "open" });
});
