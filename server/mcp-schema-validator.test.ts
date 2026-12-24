import { Ajv } from "ajv";
import { describe, expect, it, vi } from "vitest";
import { compileToolSchema, KEPT_VALIDATORS } from "./mcp-schema-validator.ts";

const tool = (name: string) => ({
  type: "object", properties: { [name]: { type: "string", maxLength: 8 } }, required: [name], additionalProperties: false,
});

describe("tool schema validators", () => {
  it("compiles one schema once, however often its server lists it again", () => {
    const first = compileToolSchema(tool("again"));
    expect(compileToolSchema(structuredClone(tool("again")))).toBe(first);
    expect(first({ again: "ok" })).toBe(true);
    expect(first({ again: "far too long" })).toBe(false);
  });

  it("checks every new schema against one kept meta-schema", () => {
    const checked = vi.spyOn(Ajv.prototype, "validateSchema");
    try {
      compileToolSchema(tool("left"));
      compileToolSchema(tool("right"));
      expect(checked.mock.contexts).toHaveLength(2);
      expect(new Set(checked.mock.contexts).size).toBe(1);
    } finally {
      checked.mockRestore();
    }
  });

  it("keeps the validators apart when the options differ", () => {
    const strict = compileToolSchema(tool("options"));
    expect(compileToolSchema(tool("options"), { allErrors: true })).not.toBe(strict);
    expect(() => compileToolSchema({ type: "object", unheardOf: true }, { strict: false })).not.toThrow();
    expect(() => compileToolSchema({ type: "object", unheardOf: true })).toThrow("could not be validated");
  });

  it("refuses a schema that breaks its meta-schema, strict mode or the dialect list, every time", () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(() => compileToolSchema({ type: "object", title: 7 })).toThrow("could not be validated");
      expect(() => compileToolSchema({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", title: 7 })).toThrow("could not be validated");
      expect(() => compileToolSchema({ type: "object", properties: { at: { type: "string", format: "unheard-of" } } })).toThrow("could not be validated");
      expect(() => compileToolSchema({ $schema: "http://json-schema.org/draft-04/schema#", type: "object" })).toThrow("unsupported dialect");
    }
  });

  it("accepts different schemas that share an id", () => {
    const shared = (name: string) => ({ $id: "https://later.dog/test/shared", ...tool(name) });
    expect(compileToolSchema(shared("one"))({ one: "a" })).toBe(true);
    expect(compileToolSchema(shared("two"))({ two: "b" })).toBe(true);
  });

  it("drops the validator used longest ago once the limit is passed", () => {
    const oldest = compileToolSchema(tool("oldest"));
    const used = compileToolSchema(tool("used"));
    for (let index = 0; index < KEPT_VALIDATORS - 2; index += 1) compileToolSchema({ type: "object", title: `filler ${index}` });
    expect(compileToolSchema(tool("used"))).toBe(used);
    compileToolSchema({ type: "object", title: "one too many" });
    expect(compileToolSchema(tool("used"))).toBe(used);
    expect(compileToolSchema(tool("oldest"))).not.toBe(oldest);
  });
});
