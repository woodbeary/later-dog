import { describe, expect, it } from "vitest";

import { SECURE_FIELD_MATCH_SOURCE } from "./secure-field-page.ts";

interface Option { text: string; value: string; off?: boolean }
type Picked = { index: number; derived: boolean } | { word: "no-match" | "ambiguous" };

const { pick, same, cardHint } = new Function(`${SECURE_FIELD_MATCH_SOURCE}\nreturn { pick, same, cardHint };`)() as {
  pick: (options: Option[], wanted: string) => Picked;
  same: (held: string, wanted: string, secret: boolean) => boolean;
  cardHint: (words: Array<string | null | undefined>) => boolean;
};

const option = (text: string, value: string = text): Option => ({ text, value });
const placeholder = option("Select one", "");
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const STATES = ["Alabama", "Alaska", "Arizona", "Arkansas", "California", "Colorado", "Connecticut", "Delaware"];
const CODES = ["AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE"];
const COUNTRIES = [["Canada", "CA"], ["Germany", "DE"], ["Colombia", "CO"], ["Albania", "AL"], ["Argentina", "AR"], ["Azerbaijan", "AZ"]] as const;

const named = (options: Option[], wanted: string) => {
  const picked = pick(options, wanted);
  return "word" in picked ? picked.word : options[picked.index]!.text;
};

describe("whether a box holds what was typed into it", () => {
  it.each([
    ["4111 1111 1111 1111", "4111111111111111"],
    ["(555) 123-4567", "555.123.4567"],
    ["01 / 27", "01/27"],
    ["ADA FIXTURE ", "Ada Fixture"],
    ["12.50", "12.50"],
  ])("takes %j for %j", (held, wanted) => {
    expect(same(held, wanted, false)).toBe(true);
  });

  it.each([
    ["4111 1111 1111 111", "4111111111111111"],
    ["1250", "12.50"],
    ["Ada", "Ada Fixture"],
    ["", "Ada Fixture"],
  ])("never takes %j for %j", (held, wanted) => {
    expect(same(held, wanted, false)).toBe(false);
  });

  it("compares a password exactly, apart from the spacing a page adds to digits", () => {
    expect(same("Hunter2", "Hunter2", true)).toBe(true);
    expect(same("hunter2", "Hunter2", true)).toBe(false);
    expect(same("Hun ter2", "Hunter2", true)).toBe(false);
    expect(same("4111 1111", "41111111", true)).toBe(true);
  });
});

describe("which boxes are for a card number or a security code", () => {
  it.each(["cc-number", "cc-csc", "cardNumber", "card_cvv", "Security code", "CVV2", "CVN", "Card code", "cardnumber", "Card verification value"])("counts %j", (words) => {
    expect(cardHint([null, words])).toBe(true);
  });

  it.each(["Username", "Postcode", "Cardholder name", "Card notes", "Gift card message", "Discount code"])("leaves %j", (words) => {
    expect(cardHint([words, undefined])).toBe(false);
  });
});

describe("which choice of a drop-down list a sealed value means", () => {
  const counted = [placeholder, ...MONTHS.map((name, index) => option(name, String(index)))];
  const numbered = [placeholder, ...MONTHS.map((_, index) => option(String(index + 1).padStart(2, "0")))];
  const both = [placeholder, ...MONTHS.map((name, index) => option(`${String(index + 1).padStart(2, "0")} - ${name.slice(0, 3)}`, `m${index}`))];

  it.each(["01", "1", "January", "jan"])("reads the month %j by name, even where the list counts from zero", (wanted) => {
    expect(named(counted, wanted)).toBe("January");
  });

  it.each([["1", "01", numbered], ["12", "12", numbered], ["march", "03", numbered], ["9", "09 - Sep", both], ["December", "12 - Dec", both]] as const)("finds month %j as %s", (wanted, text, options) => {
    expect(named([...options], wanted)).toBe(text);
  });

  it("takes a year in two or four digits, whichever the list shows", () => {
    const long = [placeholder, ...Array.from({ length: 8 }, (_, index) => option(String(2026 + index)))];
    const short = [placeholder, ...Array.from({ length: 8 }, (_, index) => option(String(26 + index)))];
    const mixed = [placeholder, ...Array.from({ length: 8 }, (_, index) => option(String(2026 + index), String(26 + index)))];
    expect(named(long, "27")).toBe("2027");
    expect(named(long, "2027")).toBe("2027");
    expect(named(short, "2027")).toBe("27");
    expect(named(mixed, "27")).toBe("2027");
    expect(named(long, "2040")).toBe("no-match");
  });

  it("never takes a list of days for a list of years", () => {
    const days = Array.from({ length: 31 }, (_, index) => option(String(index + 1).padStart(2, "0")));
    expect(named(days, "2027")).toBe("no-match");
    expect(named(days, "5")).toBe("05");
  });

  it("matches a US state by code or name, and never takes a country's code for a state", () => {
    const names = [placeholder, ...STATES.map((name, index) => option(name, String(index)))];
    const codes = [placeholder, ...CODES.map((code) => option(code))];
    const joined = [placeholder, ...CODES.map((code, index) => option(`${code} - ${STATES[index]}`, String(index)))];
    expect(named(names, "CA")).toBe("California");
    expect(named(names, "ca")).toBe("California");
    expect(named(codes, "California")).toBe("CA");
    expect(named(joined, "colorado")).toBe("CO - Colorado");
    const countries = [placeholder, ...COUNTRIES.map(([name, code]) => option(name, code))];
    expect(named(countries, "California")).toBe("no-match");
    expect(named(countries, "Canada")).toBe("Canada");
    expect(named(countries, "DE")).toBe("Germany");
  });

  it("matches a card type by its usual names, or from a card number", () => {
    const cards = [placeholder, option("Visa", "001"), option("MasterCard", "002"), option("American Express", "003"), option("Discover", "004")];
    expect(named(cards, "Master Card")).toBe("MasterCard");
    expect(named(cards, "amex")).toBe("American Express");
    for (const [number, text] of [["4111111111111111", "Visa"], ["5555 5555 5555 4444", "MasterCard"], ["2223003122003222", "MasterCard"], ["378282246310005", "American Express"], ["6011111111111117", "Discover"]]) {
      const picked = pick(cards, number!);
      expect(picked).toMatchObject({ derived: true });
      expect(named(cards, number!)).toBe(text);
    }
    expect(pick(cards, "Visa")).toEqual({ index: 1, derived: false });
    expect(named(cards, "4111111111111112")).toBe("no-match");
    expect(named([placeholder, option("Checking"), option("Savings")], "4111111111111111")).toBe("no-match");
  });

  it("matches by what a choice says, then by its value, and only when the answer is one", () => {
    expect(named([option("United States", "US"), option("Canada", "CA")], "us")).toBe("United States");
    expect(named([option("Home", "1"), option("Home", "2")], "home")).toBe("ambiguous");
    expect(named([option("Peru", "PE"), option("Chile", "CL"), option("Peru", "PE")], "peru")).toBe("Peru");
    expect(named([{ text: "Express", value: "x", off: true }, option("Standard")], "Express")).toBe("no-match");
    expect(named([option("Standard"), option("Express")], "Overnight")).toBe("no-match");
  });
});
