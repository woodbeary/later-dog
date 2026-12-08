import { describe, expect, it } from "vitest";
import { createPersonAround, PERSON_AWAY_MS, personAwayMs } from "./person-around.ts";

describe("whether the home's person is around", () => {
  it("counts a server that just started as having its person around, since it cannot know otherwise", () => {
    let clock = 1_000;
    const person = createPersonAround({ now: () => clock });
    expect(person.around()).toBe(true);
    clock += PERSON_AWAY_MS - 1;
    expect(person.around()).toBe(true);
    clock += 1;
    expect(person.around()).toBe(false);
  });

  it("is around again from the moment it hears from the person, and away once they have been quiet the whole wait", () => {
    let clock = 1_000;
    const person = createPersonAround({ now: () => clock });
    clock += PERSON_AWAY_MS * 3;
    expect(person.around()).toBe(false);
    person.heard();
    expect(person.around()).toBe(true);
    clock += PERSON_AWAY_MS - 1;
    person.heard();
    clock += PERSON_AWAY_MS - 1;
    expect(person.around()).toBe(true);
    clock += 1;
    expect(person.around()).toBe(false);
  });

  it("waits twenty minutes, the quiet a release needs before it may restart the home, unless a fixture asks for at least a second", () => {
    expect(PERSON_AWAY_MS).toBe(20 * 60_000);
    expect(personAwayMs(undefined)).toBe(PERSON_AWAY_MS);
    expect(personAwayMs("1500")).toBe(1_500);
    expect(personAwayMs("999")).toBe(PERSON_AWAY_MS);
    expect(personAwayMs("1.5e3")).toBe(1_500);
    expect(personAwayMs("soon")).toBe(PERSON_AWAY_MS);
    expect(personAwayMs("")).toBe(PERSON_AWAY_MS);
  });
});
