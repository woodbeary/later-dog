import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import formats from "ajv-formats";

const validatorOptions = {
  strict: true, allErrors: false, coerceTypes: false, useDefaults: false,
  removeAdditional: false, validateFormats: true, ownProperties: true, logger: false as const,
  strictRequired: false, strictTypes: false, strictTuples: false,
};

export const KEPT_VALIDATORS = 512;
const kept = new Map<string, ValidateFunction>();
const checkers = new Map<string, Ajv | Ajv2020>();

function dialectCompiler(dialect: unknown, settings: ConstructorParameters<typeof Ajv>[0]): Ajv | Ajv2020 {
  const compiler = dialect === "https://json-schema.org/draft/2020-12/schema" ? new Ajv2020(settings) : new Ajv(settings);
  formats.default(compiler);
  compiler.addFormat("uint32", { type: "number", validate: value => Number.isInteger(value) && value >= 0 && value <= 4294967295 });
  compiler.addFormat("uint64", { type: "number", validate: value => Number.isSafeInteger(value) && value >= 0 });
  return compiler;
}

function schemaChecker(dialect: unknown): Ajv | Ajv2020 {
  const name = dialect === "https://json-schema.org/draft/2020-12/schema" ? "2020-12" : "draft-07";
  let checker = checkers.get(name);
  if (!checker) checkers.set(name, checker = dialectCompiler(dialect, validatorOptions));
  return checker;
}

export function compileToolSchema(schema: Record<string, unknown>, options: { allErrors?: boolean; strict?: boolean } = {}): ValidateFunction {
  const dialect = schema.$schema;
  if (dialect !== undefined && dialect !== "http://json-schema.org/draft-07/schema#" && dialect !== "https://json-schema.org/draft/2020-12/schema") {
    throw new Error("MCP tool schema uses an unsupported dialect; use JSON Schema draft-07 or 2020-12");
  }
  const settings = { ...validatorOptions, allErrors: options.allErrors === true, strict: options.strict !== false, validateSchema: false };
  const key = `${settings.allErrors} ${settings.strict} ${JSON.stringify(schema)}`;
  let validate = kept.get(key);
  if (validate) kept.delete(key);
  else {
    try {
      if (!schemaChecker(dialect).validateSchema(schema)) throw new Error("schema does not match its meta-schema");
      validate = dialectCompiler(dialect, settings).compile(schema);
    } catch { throw new Error("MCP tool schema could not be validated; check its constraints, formats, and references"); }
  }
  kept.set(key, validate);
  if (kept.size > KEPT_VALIDATORS) kept.delete(kept.keys().next().value!);
  return validate;
}

const SIZED: Readonly<Record<string, (value: unknown) => number | undefined>> = {
  maxLength: (value) => (typeof value === "string" ? [...value].length : undefined),
  minLength: (value) => (typeof value === "string" ? [...value].length : undefined),
  maxItems: (value) => (Array.isArray(value) ? value.length : undefined),
  minItems: (value) => (Array.isArray(value) ? value.length : undefined),
};

function valueAt(data: unknown, pointer: string): unknown {
  let value = data;
  for (const part of pointer.split("/").slice(1)) {
    const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(value)) value = value[Number(key)];
    else if (isRecord(value)) value = value[key];
    else return undefined;
  }
  return value;
}

export function schemaProblems(errors: readonly ErrorObject[] | null | undefined, max = 8, data?: unknown): string[] {
  const lines = (errors ?? []).map((error) => {
    const where = error.instancePath ? `${error.instancePath.slice(1).replace(/\//g, ".")}: ` : "";
    const params = error.params as Record<string, unknown>;
    const size = data === undefined ? undefined : SIZED[error.keyword]?.(valueAt(data, error.instancePath));
    const detail = error.keyword === "additionalProperties" ? ` (${String(params.additionalProperty)})`
      : error.keyword === "enum" ? `: ${JSON.stringify(params.allowedValues).slice(0, 200)}`
      : size !== undefined ? ` (it has ${size})` : "";
    return `${where}${error.message ?? "is not valid"}${detail}`;
  });
  return [...new Set(lines)].slice(0, max);
}

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);

export const LENIENT_SCHEMA_CHARS = 64_000;
const SCHEMA_MAPS = ["properties", "$defs", "definitions", "dependentSchemas"];
const SCHEMA_LISTS = ["anyOf", "oneOf", "allOf", "prefixItems"];
const SCHEMA_ONE = ["items", "additionalItems", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames", "unevaluatedItems", "unevaluatedProperties"];

export function lenientSchema(schema: unknown, depth = 0): unknown {
  if (Array.isArray(schema)) return schema.map((child) => lenientSchema(child, depth));
  if (!isRecord(schema) || depth > 64) return schema;
  const copy: Json = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "pattern" || key === "patternProperties" || key === "format") continue;
    if (SCHEMA_MAPS.includes(key) && isRecord(value)) copy[key] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, lenientSchema(child, depth + 1)]));
    else if (SCHEMA_LISTS.includes(key) || SCHEMA_ONE.includes(key)) copy[key] = lenientSchema(value, depth + 1);
    else if (key === "dependencies" && isRecord(value)) copy[key] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, Array.isArray(child) ? child : lenientSchema(child, depth + 1)]));
    else copy[key] = value;
  }
  const opened = "patternProperties" in schema || SCHEMA_LISTS.slice(0, 3).some((key) => key in schema);
  if (opened && copy.additionalProperties === false) delete copy.additionalProperties;
  return copy;
}

export function lenientToolValidator(schema: unknown): ValidateFunction | null {
  if (!isRecord(schema)) return null;
  try {
    if (JSON.stringify(schema).length > LENIENT_SCHEMA_CHARS) return null;
    return compileToolSchema(lenientSchema(schema) as Json, { allErrors: true, strict: false });
  } catch {
    return null;
  }
}
