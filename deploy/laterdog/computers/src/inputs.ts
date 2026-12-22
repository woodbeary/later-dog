import type { Refusal } from "./auth";

export type PresetInstance = "standard-1" | "standard-2" | "standard-3" | "standard-4";

export interface CustomInstanceResources {
  readonly vcpu: number;
  readonly memoryMib: number;
  readonly diskMb: number;
}

export type SizeInstance = PresetInstance | CustomInstanceResources;

export const SIZES = {
  small: "standard-1",
  standard: "standard-2",
  large: "standard-3",
  xlarge: "standard-4",
  lean: { vcpu: 2, memoryMib: 4096, diskMb: 20000 },
  micro: { vcpu: 1, memoryMib: 2048, diskMb: 12000 },
} as const satisfies Record<string, SizeInstance>;
export type Size = keyof typeof SIZES;

export function isCustomInstance(spec: SizeInstance): spec is CustomInstanceResources {
  return typeof spec === "object" && spec !== null;
}

export function containerInstance(size: Size): PresetInstance | { vcpu: number; memoryMib: number; diskMb: number } {
  const spec = SIZES[size];
  return typeof spec === "string" ? spec : { vcpu: spec.vcpu, memoryMib: spec.memoryMib, diskMb: spec.diskMb };
}

export function describeInstance(spec: SizeInstance): string {
  return typeof spec === "string" ? spec : `${spec.vcpu}vcpu/${spec.memoryMib}MiB/${spec.diskMb}MB`;
}

export function sameInstance(a: SizeInstance, b: SizeInstance): boolean {
  if (typeof a === "string" || typeof b === "string") return a === b;
  return a.vcpu === b.vcpu && a.memoryMib === b.memoryMib && a.diskMb === b.diskMb;
}

export const EXEC_DEFAULT_TIMEOUT_MS = 120_000;
export const EXEC_MAX_TIMEOUT_MS = 600_000;
export const EXEC_MIN_TIMEOUT_MS = 1_000;
export const COMMAND_MAX_CHARS = 100_000;
export const PATH_MAX_CHARS = 4096;
export const NAME_MAX_CHARS = 64;
export const FILE_MAX_BYTES = 16 * 1024 * 1024;
export const JSON_MAX_BYTES = 1024 * 1024;
export const ENV_MAX_ENTRIES = 32;
export const ENV_VALUE_MAX_BYTES = 16 * 1024;
export const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
export const RESERVED_ENV_NAMES: readonly string[] = ["HOME", "USER", "LOGNAME", "PATH", "SHELL", "DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "ENV", "SHELLOPTS", "PS4", "IFS", "GCONV_PATH", "LOCPATH", "NLSPATH", "GLIBC_TUNABLES", "SHLVL", "SSH_CLIENT", "SSH2_CLIENT"];
export const RESERVED_ENV_PREFIXES: readonly string[] = ["LD_", "BASH", "LIBMOUNT_", "LIBBLKID_"];
const RESERVED_ENV_SAID = `env may not set ${RESERVED_ENV_NAMES.join(", ")}, or a name that starts with ${RESERVED_ENV_PREFIXES.join(", ")}.`;

export type Parsed<T> = { ok: true; value: T } | { ok: false; refusal: Refusal };

const bad = (code: string, message: string): Parsed<never> => ({ ok: false, refusal: { status: 400, code, message } });

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

export function parseName(raw: unknown): Parsed<string> {
  if (typeof raw !== "string") return bad("invalid_name", "name must be a string.");
  const name = raw.trim();
  if (name.length === 0 || name.length > NAME_MAX_CHARS || CONTROL.test(name)) {
    return bad("invalid_name", `name must be 1 to ${NAME_MAX_CHARS} printable characters.`);
  }
  return { ok: true, value: name };
}

export function parseCreate(body: unknown): Parsed<{ name?: string; size: Size }> {
  if (body === undefined) return { ok: true, value: { size: "standard" } };
  if (!isObject(body)) return bad("invalid_body", "The body must be a JSON object.");
  let name: string | undefined;
  if (body.name !== undefined && body.name !== null) {
    const parsed = parseName(body.name);
    if (!parsed.ok) return parsed;
    name = parsed.value;
  }
  const size = body.size ?? "standard";
  if (typeof size !== "string" || !Object.hasOwn(SIZES, size)) return bad("invalid_size", `size must be one of ${Object.keys(SIZES).join(", ")}.`);
  return { ok: true, value: { ...(name === undefined ? {} : { name }), size: size as Size } };
}

export function parseRename(body: unknown): Parsed<{ name?: string; size?: Size }> {
  if (!isObject(body) || (body.name === undefined && body.size === undefined)) return bad("invalid_body", 'The body must be a JSON object with a "name" or a "size".');
  let name: string | undefined;
  if (body.name !== undefined) {
    const parsed = parseName(body.name);
    if (!parsed.ok) return parsed;
    name = parsed.value;
  }
  if (body.size !== undefined && (typeof body.size !== "string" || !Object.hasOwn(SIZES, body.size))) {
    return bad("invalid_size", `size must be one of ${Object.keys(SIZES).join(", ")}.`);
  }
  return { ok: true, value: { ...(name === undefined ? {} : { name }), ...(body.size === undefined ? {} : { size: body.size as Size }) } };
}

export function parsePath(raw: unknown): Parsed<string> {
  if (typeof raw !== "string" || raw.length === 0) return bad("invalid_path", "path is required.");
  if (raw.length > PATH_MAX_CHARS || raw.includes("\u0000")) return bad("invalid_path", `path must be at most ${PATH_MAX_CHARS} characters without NUL.`);
  if (raw.endsWith("/")) return bad("invalid_path", "path must name a file, not a directory.");
  return { ok: true, value: raw };
}

export interface ExecInput {
  command: string;
  timeoutMs: number;
  cwd?: string;
  env?: Record<string, string>;
}

export function parseEnv(raw: unknown): Parsed<Record<string, string>> {
  if (!isObject(raw)) return bad("invalid_env", "env must be a JSON object of names to string values.");
  const entries = Object.entries(raw);
  if (entries.length > ENV_MAX_ENTRIES) return bad("invalid_env", `env may have at most ${ENV_MAX_ENTRIES} entries.`);
  const env: Record<string, string> = {};
  const encoder = new TextEncoder();
  for (const [name, value] of entries) {
    if (!ENV_NAME.test(name)) return bad("invalid_env", "env names must be upper-case letters, digits and underscores, not starting with a digit.");
    if (RESERVED_ENV_NAMES.includes(name) || RESERVED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) return bad("invalid_env", RESERVED_ENV_SAID);
    if (typeof value !== "string") return bad("invalid_env", "env values must be strings.");
    if (value.includes("\u0000") || encoder.encode(value).byteLength > ENV_VALUE_MAX_BYTES) {
      return bad("invalid_env", `env values must be at most ${ENV_VALUE_MAX_BYTES} bytes of UTF-8 without NUL.`);
    }
    env[name] = value;
  }
  return { ok: true, value: env };
}

export function commandEnv(base: Readonly<Record<string, string>>, extra?: Readonly<Record<string, string>>): Record<string, string> {
  return extra ? { ...base, ...extra } : { ...base };
}

export function redact(text: string, values: readonly string[]): string {
  const forms = values.flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]).filter((form) => form.length > 0);
  forms.sort((a, b) => b.length - a.length);
  return forms.reduce((out, form) => out.split(form).join("[redacted]"), text);
}

export function parseExec(body: unknown): Parsed<ExecInput> {
  if (!isObject(body)) return bad("invalid_body", 'The body must be a JSON object with a "command".');
  const { command, timeoutMs, cwd, env } = body;
  if (typeof command !== "string" || command.trim().length === 0) return bad("invalid_command", "command must be a non-empty string.");
  if (command.length > COMMAND_MAX_CHARS || command.includes("\u0000")) {
    return bad("invalid_command", `command must be at most ${COMMAND_MAX_CHARS} characters without NUL.`);
  }
  let timeout = EXEC_DEFAULT_TIMEOUT_MS;
  if (timeoutMs !== undefined && timeoutMs !== null) {
    if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < EXEC_MIN_TIMEOUT_MS || timeoutMs > EXEC_MAX_TIMEOUT_MS) {
      return bad("invalid_timeout", `timeoutMs must be a whole number from ${EXEC_MIN_TIMEOUT_MS} to ${EXEC_MAX_TIMEOUT_MS}.`);
    }
    timeout = timeoutMs;
  }
  const value: ExecInput = { command, timeoutMs: timeout };
  if (cwd !== undefined && cwd !== null) {
    if (typeof cwd !== "string" || cwd.length === 0 || cwd.length > PATH_MAX_CHARS || cwd.includes("\u0000")) {
      return bad("invalid_cwd", `cwd must be a path of 1 to ${PATH_MAX_CHARS} characters.`);
    }
    value.cwd = cwd;
  }
  if (env !== undefined && env !== null) {
    const parsed = parseEnv(env);
    if (!parsed.ok) return parsed;
    if (Object.keys(parsed.value).length > 0) value.env = parsed.value;
  }
  return { ok: true, value };
}

export function parseIdempotencyKey(raw: string | null): Parsed<string | undefined> {
  if (raw === null) return { ok: true, value: undefined };
  if (!/^[\x21-\x7e]{1,200}$/.test(raw)) return bad("invalid_idempotency_key", "Idempotency-Key must be 1 to 200 visible ASCII characters.");
  return { ok: true, value: raw };
}
