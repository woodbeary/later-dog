import { describe, expect, it } from "vitest";

import { turnLendsNoMore } from "./peer-join.ts";

describe("which running turn a teammate's request may ride in", () => {
  it("rides a turn that borrows the same computers it may use", () => {
    expect(turnLendsNoMore({ lender: "cloud-home", macLender: "cloud-home" }, { lender: "cloud-home" })).toBe(true);
    expect(turnLendsNoMore({ lender: "person-a", macLender: "person-a" }, { lender: "person-a", macLender: "person-a" })).toBe(true);
  });

  it("rides a turn that borrows nothing, whatever the request may use", () => {
    expect(turnLendsNoMore({ lender: null, macLender: null }, { lender: "cloud-home" })).toBe(true);
    expect(turnLendsNoMore({ lender: null, macLender: null }, {})).toBe(true);
  });

  it("never rides a turn that may use computers the request may not", () => {
    expect(turnLendsNoMore({ lender: "cloud-home", macLender: "cloud-home" }, {})).toBe(false);
    expect(turnLendsNoMore({ lender: "cloud-home", macLender: "cloud-home" }, { lender: "cloud-home", macLender: null })).toBe(false);
    expect(turnLendsNoMore({ lender: null, macLender: "person-a" }, { lender: "person-b" })).toBe(false);
    expect(turnLendsNoMore({ lender: "person-a", macLender: null }, { lender: "person-b", macLender: "person-a" })).toBe(false);
  });
});
