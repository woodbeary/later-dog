import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import WebSocket from "ws";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
export const COMPUTER_ID = /^cmp_[A-Za-z0-9_-]{1,64}$/;
export const DOG_ID = /^[\w-]{1,64}$/;
export const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const MAX_ARTIFACT_BYTES = 512 * 1024 * 1024;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const ARTIFACT_PATH_MAX_CHARS = 512;
const SHA256_HEX = /^[a-f0-9]{64}$/i;

function hasControlChars(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
const JSON_TYPE = { "content-type": "application/json" };
const UPDATE_TIMEOUT_MS = 11 * 60_000;
const PROMOTE_TIMEOUT_MS = 12 * 60_000;

export class ComputersConfigError extends Error { readonly status = 409; }

export class ComputersApiError extends Error {
  readonly httpStatus: number;
  readonly code: string | undefined;
  constructor(message: string, httpStatus: number, code?: string, options?: ErrorOptions) {
    super(message, options); this.name = "ComputersApiError"; this.httpStatus = httpStatus; this.code = code;
  }
}

const dataDir = () => process.env.LATERDOG_HOME ?? join(homedir(), ".laterdog");
export const computersConnectionFile = (): string => join(dataDir(), "computers.json");
const defaultKeyFile = () => join(dataDir(), "computers-key");
const savedSchema = z.object({ api: z.string().min(1).max(2048),
  keyFile: z.string().min(1).transform((file) => file.replace(/^~(?=\/)/, homedir())).refine(isAbsolute, "keyFile must be an absolute path").optional() }).strict();
export interface ComputersConnection { api: string; keyFile: string; source: "environment" | "file" | "trial" }
export const TRIAL_KEY = /^ldt_[A-Za-z0-9_-]{43}$/;
export const trialKeyFile = (): string => join(dataDir(), "computers-trial-key");
export const trialStateFile = (): string => join(dataDir(), "computers-trial.json");
export const INCLUDED_SERVICES = ["decisions", "voice", "ai"] as const;
export type IncludedService = typeof INCLUDED_SERVICES[number];
const includedList = z.array(z.string().max(32)).max(16).transform((list) => list.filter((name): name is IncludedService => (INCLUDED_SERVICES as readonly string[]).includes(name)));
const trialSchema = z.object({ api: z.string().min(1).max(2048), confirmed: z.literal(true).optional(), ended: z.literal(true).optional(), planCheckout: z.literal(true).optional(), included: includedList.optional() }).strict();
export type SavedTrial = z.infer<typeof trialSchema>;

export function savedTrial(): SavedTrial | null {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(trialStateFile(), "utf8")); } catch { return null; }
  const saved = trialSchema.safeParse(raw);
  if (!saved.success) return null;
  try { return { ...saved.data, api: serviceApi(saved.data.api) }; } catch { return null; }
}

function usableTrial(): SavedTrial | null {
  const saved = savedTrial();
  return saved?.confirmed === true && saved.ended !== true && existsSync(trialKeyFile()) ? saved : null;
}

export const trialInUse = (): boolean => usableTrial() !== null;

export function ownComputersChosen(): boolean {
  return Boolean(process.env.LATERDOG_COMPUTERS_API?.trim()) || existsSync(computersConnectionFile());
}

export function computersSelected(): boolean {
  return ownComputersChosen() || trialInUse();
}

export function computersConnection(): ComputersConnection | null {
  const api = process.env.LATERDOG_COMPUTERS_API?.trim();
  if (api) {
    const keyFile = process.env.LATERDOG_COMPUTERS_KEY_FILE?.trim() || defaultKeyFile();
    if (!isAbsolute(keyFile)) throw new ComputersConfigError("LATERDOG_COMPUTERS_KEY_FILE must be an absolute path");
    return { api: serviceApi(api), keyFile, source: "environment" };
  }
  const file = computersConnectionFile();
  if (!existsSync(file)) {
    const trial = usableTrial();
    return trial ? { api: trial.api, keyFile: trialKeyFile(), source: "trial" } : null;
  }
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, "utf8")); } catch { throw new ComputersConfigError(`${file} is not valid JSON`); }
  const saved = savedSchema.safeParse(raw);
  if (!saved.success) throw new ComputersConfigError(`${file} is invalid: ${saved.error.issues.map((issue) => issue.message).join("; ")}`);
  return { api: serviceApi(saved.data.api), keyFile: saved.data.keyFile ?? defaultKeyFile(), source: "file" };
}

export const COMPUTERS_SERVICE_ORIGIN = "https://cloud.later.dog";
const RETIRED_SERVICE_ORIGINS = new Set(["https://laterdog-computers.lopez731.workers.dev"]);

export function serviceApi(raw: string): string {
  let url: URL | null = null;
  try { url = new URL(raw); } catch {}
  if (!url || url.username || url.password || url.search || url.hash || !httpsOrLoopback(url)) {
    throw new ComputersConfigError("Use a credential-free HTTPS later.dog computers API, or loopback HTTP");
  }
  const origin = RETIRED_SERVICE_ORIGINS.has(url.origin) ? COMPUTERS_SERVICE_ORIGIN : url.origin;
  return `${origin}${url.pathname.replace(/\/+$/, "")}`;
}
const httpsOrLoopback = (url: URL) => url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));

export function computersKey(connection: ComputersConnection): string {
  let key: string;
  try { key = readFileSync(connection.keyFile, "utf8").trim(); }
  catch (error) {
    const missing = (error as NodeJS.ErrnoException)?.code === "ENOENT";
    throw new ComputersConfigError(`The later.dog computers key file ${connection.keyFile} ${missing ? "does not exist" : "could not be read"}`);
  }
  if (connection.source === "trial") {
    if (!TRIAL_KEY.test(key)) throw new ComputersConfigError(`${connection.keyFile} does not hold a later.dog free trial key`);
  } else if (!/^ldc_[!-~]{8,1024}$/.test(key)) throw new ComputersConfigError(`${connection.keyFile} does not hold a later.dog computers key (they start with ldc_)`);
  return key;
}

export const REASON_MAX_CHARS = 300;
const shortReason = (reason: string | undefined) => reason === undefined || reason.length <= REASON_MAX_CHARS ? reason : `${reason.slice(0, REASON_MAX_CHARS - 1)}…`;
export interface LastStart { generation?: number; outcome?: "starting" | "ready" | "failed"; at?: number; ms?: number }
const START_OUTCOMES: ReadonlySet<string> = new Set(["starting", "ready", "failed"]);
function readLastStart(raw: unknown): LastStart | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { generation, outcome, at, ms } = raw as { generation?: unknown; outcome?: unknown; at?: unknown; ms?: unknown };
  const startedAt = typeof at === "string" ? Date.parse(at) : NaN;
  const start: LastStart = {
    ...(Number.isFinite(startedAt) ? { at: startedAt } : {}),
    ...(typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? { ms } : {}),
    ...(Number.isSafeInteger(generation) ? { generation: generation as number } : {}),
    ...(typeof outcome === "string" && START_OUTCOMES.has(outcome) ? { outcome: outcome as LastStart["outcome"] } : {}),
  };
  return Object.keys(start).length ? start : undefined;
}
const computerSchema = z.object({ durableJobs: z.boolean().optional(), id: z.string().regex(COMPUTER_ID), name: z.string().min(1).max(200).regex(/^[^\r\n]*$/), state: z.string().min(1).max(40), size: z.string().max(20).optional(), error: z.string().optional().transform(shortReason),
  lastStart: z.unknown().optional().transform(readLastStart) });
export type Computer = z.infer<typeof computerSchema>;
const computerBody = z.object({ computer: computerSchema });
const listBody = z.object({ computers: z.array(computerSchema).max(10_000) });
const execBody = z.object({ exitCode: z.number().int().nullable(), stdout: z.string(), stderr: z.string() });
export type ExecResult = z.infer<typeof execBody>;
const environmentSchema = z.object({
  key: z.string().regex(/^env_[0-9a-f]{32}$/), repository: z.string().regex(REPOSITORY),
  state: z.enum(["none", "building", "fresh", "stale", "expiring", "uncached", "failed"]), building: z.boolean(), custom: z.boolean(),
  builtAt: z.string().max(64).optional(), rebuildAt: z.string().max(64).optional(), expiresAt: z.string().max(64).optional(),
  setupMs: z.number().int().min(0).optional(), lastOutcome: z.enum(["ready", "uncached", "failed"]).optional(), error: z.string().max(2000).optional(),
});
export type RepositoryEnvironment = z.infer<typeof environmentSchema>;
const environmentBody = z.object({ environment: environmentSchema });
const environmentsBody = z.object({ environments: z.array(environmentSchema).max(10_000) });
const desktopBody = z.object({ url: z.string().min(1).max(8192), expiresAt: z.union([z.string(), z.number()]).optional() });
const errorBody = z.object({ error: z.object({ code: z.string().optional(), message: z.string().optional() }) });
const planInfo = z.object({ status: z.enum(["none", "pending", "active", "canceled", "ended"]), periodEnd: z.string().min(1).max(64).optional() });
export type PlanInfo = z.infer<typeof planInfo>;
const trialBody = z.object({ trial: z.object({ state: z.enum(["active", "used_up"]), minutes: z.number().int().min(1).max(100_000),
  minutesLeft: z.number().int().min(0).max(100_000), expiresAt: z.string().min(1).max(64) }), plan: planInfo.optional(), planOffered: z.boolean().optional(), included: includedList.optional() });
export type TrialView = z.infer<typeof trialBody>["trial"] & { plan?: PlanInfo; planOffered?: boolean; included?: IncludedService[] };
const checkoutBody = z.union([z.object({ url: z.string().url().max(4096) }), z.object({ plan: planInfo })]);

const boxPlacementTierSchema = z.enum(["shared", "dedicated"]);
export type BoxPlacementTier = z.infer<typeof boxPlacementTierSchema>;
const boxPromoteReasonSchema = z.enum(["disk_threshold", "repository", "manual"]);
export type BoxPromoteReason = z.infer<typeof boxPromoteReasonSchema>;
const boxMigrationSchema = z.object({
  to: boxPlacementTierSchema,
  leaseId: z.string().min(1).max(128),
  startedAt: z.number().finite(),
});
const boxDogPlacementSchema = z.object({
  dog: z.string().regex(DOG_ID),
  tier: boxPlacementTierSchema,
  shard: z.number().int().min(0).optional(),
  computerId: z.string().regex(COMPUTER_ID).optional(),
  diskBytes: z.number().finite().min(0).optional(),
  promotedReason: boxPromoteReasonSchema.optional(),
  migrating: boxMigrationSchema.optional(),
  updatedAt: z.number().finite().optional(),
});
export type BoxDogPlacement = z.infer<typeof boxDogPlacementSchema>;

const boxPromotionCandidateSchema = z.union([
  z.string().regex(DOG_ID).transform((dog) => ({ dog })),
  z.object({
    dog: z.string().regex(DOG_ID),
    bytes: z.number().finite().min(0).optional(),
    diskBytes: z.number().finite().min(0).optional(),
    shard: z.number().int().min(0).optional(),
  }).transform((entry) => ({
    dog: entry.dog,
    ...(entry.bytes !== undefined ? { bytes: entry.bytes } : entry.diskBytes !== undefined ? { bytes: entry.diskBytes } : {}),
    ...(entry.shard !== undefined ? { shard: entry.shard } : {}),
  })),
]);
export interface BoxPromotionCandidate {
  dog: string;
  bytes?: number;
  shard?: number;
}
export interface BoxPlacements {
  dogs: Record<string, number>;
  placements: Record<string, BoxDogPlacement>;
  heavyThresholdBytes?: number;
  promotionCandidates: BoxPromotionCandidate[];
}

const boxPlacementsBody = z.object({
  dogs: z.record(z.string().regex(DOG_ID), z.number().int().min(0)).optional(),
  placements: z.union([
    z.record(z.string().regex(DOG_ID), boxDogPlacementSchema),
    z.array(boxDogPlacementSchema).max(10_000),
  ]).optional(),
  heavyThresholdBytes: z.number().finite().min(0).optional(),
  promotionCandidates: z.array(boxPromotionCandidateSchema).max(10_000).optional(),
});

const boxPromotePayloadSchema = z.object({
  dog: z.string().regex(DOG_ID).optional(),
  tier: boxPlacementTierSchema.optional(),
  computerId: z.string().regex(COMPUTER_ID).optional(),
  placement: boxDogPlacementSchema.optional(),
  reused: z.boolean().optional(),
  bytes: z.number().finite().min(0).optional(),
  sha256: z.string().regex(SHA256_HEX).optional(),
});

const boxPromoteBody = z.union([
  z.object({ error: z.object({ code: z.string().optional(), message: z.string().optional(), status: z.number().int().optional() }) }),
  z.object({ promoted: boxPromotePayloadSchema }),
  boxPromotePayloadSchema,
]);

export interface BoxPromotionResult {
  dog: string;
  tier: "dedicated";
  computerId: string;
  placement?: BoxDogPlacement;
  reused?: boolean;
  bytes?: number;
  sha256?: string;
}

const artifactEntrySchema = z.object({
  path: z.string().min(1).max(ARTIFACT_PATH_MAX_CHARS),
  bytes: z.number().int().min(0),
  uploadedAt: z.string().min(1).max(64),
  etag: z.string().max(256),
  contentType: z.string().min(1).max(256),
  sha256: z.string().regex(SHA256_HEX).optional(),
});
export type ArtifactEntry = z.infer<typeof artifactEntrySchema>;

const artifactListingBody = z.object({
  dog: z.string().regex(DOG_ID),
  objects: z.array(artifactEntrySchema).max(10_000),
  totalBytes: z.number().int().min(0),
  truncated: z.boolean(),
  cursor: z.string().min(1).max(2048).optional(),
});
export type ArtifactListing = z.infer<typeof artifactListingBody>;

const artifactPutBody = z.object({
  dog: z.string().regex(DOG_ID),
  path: z.string().min(1).max(ARTIFACT_PATH_MAX_CHARS),
  bytes: z.number().int().min(0),
  etag: z.string().max(256),
  contentType: z.string().min(1).max(256).optional(),
  sha256: z.string().regex(SHA256_HEX).optional(),
});
export type ArtifactPutResult = z.infer<typeof artifactPutBody>;

export interface ArtifactObject {
  bytes: Buffer;
  contentType: string;
  etag?: string;
  sha256?: string;
}

const artifactDeleteBody = z.object({
  deleted: z.literal(true),
  dog: z.string().regex(DOG_ID),
  path: z.string().min(1).max(ARTIFACT_PATH_MAX_CHARS),
});

const unexpected = (what = "an unexpected answer") => new ComputersApiError(`later.dog's computers service returned ${what}`, 502, "invalid_response");

function refusalMessage(status: number, theirs: string, keyFile: string, trial: boolean): string {
  if ((status === 401 || status === 403) && !trial) return `later.dog's computers service rejected the key in ${keyFile}`;
  if (theirs) return theirs;
  if (status === 404 || status === 410) return "that cloud computer no longer exists";
  if (status === 429) return "later.dog's computers service is rate-limiting this installation — wait a minute and try again";
  return `later.dog's computers service could not complete that request (${status})`;
}

function computerPath(id: string): string {
  if (!COMPUTER_ID.test(id)) throw Object.assign(new Error("invalid cloud computer id"), { status: 400 });
  return id;
}
function dogPath(dog: string): string {
  if (!DOG_ID.test(dog)) throw Object.assign(new Error("invalid dog id"), { status: 400 });
  return encodeURIComponent(dog);
}
function encodedArtifactPath(path: string): string {
  if (
    !path ||
    path.length > ARTIFACT_PATH_MAX_CHARS ||
    path.startsWith("/") ||
    path.endsWith("/") ||
    path.includes("\\") ||
    hasControlChars(path)
  ) {
    throw Object.assign(new Error("invalid artifact path"), { status: 400 });
  }
  const segments = path.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw Object.assign(new Error("invalid artifact path"), { status: 400 });
    }
  }
  return segments.map((segment) => encodeURIComponent(segment)).join("/");
}
function filesPath(id: string, path: string): string {
  if (!path || path.length > 4096 || path.includes("\0")) throw Object.assign(new Error("invalid file path"), { status: 400 });
  return `/computers/${computerPath(id)}/files?path=${encodeURIComponent(path)}`;
}

export async function readCapped(response: Response, maxBytes: number, tooLarge: () => Error): Promise<Buffer> {
  const declared = response.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) { await response.body?.cancel().catch(() => {}); throw tooLarge(); }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks, size);
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel().catch(() => {}); throw tooLarge(); }
    chunks.push(value);
  }
}

const READ_RETRY_MS = 400;

type Send = { method?: string; body?: RequestInit["body"]; headers?: Record<string, string>; accept?: string; timeoutMs?: number; signal?: AbortSignal };

export class ComputersClient {
  readonly api: string;
  readonly keyFile: string;
  readonly #key: string;
  readonly #trial: boolean;
  readonly #fetch: typeof fetch;
  constructor(connection: ComputersConnection, options: { fetch?: typeof fetch } = {}) {
    this.api = connection.api; this.keyFile = connection.keyFile; this.#key = computersKey(connection); this.#trial = connection.source === "trial"; this.#fetch = options.fetch ?? fetch;
  }

  async #send(path: string, options: Send = {}): Promise<Response> {
    try {
      return await this.#once(path, options);
    } catch (error) {
      const read = (options.method ?? "GET") === "GET";
      if (!read || options.signal?.aborted || !(error instanceof ComputersApiError) || error.httpStatus < 500) throw error;
      await new Promise((resolve) => setTimeout(resolve, READ_RETRY_MS));
      return this.#once(path, options);
    }
  }

  async #once(path: string, { method = "GET", body, headers = {}, accept = "application/json", timeoutMs = 20_000, signal }: Send = {}): Promise<Response> {
    const timeout = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      const init: RequestInit & { duplex?: "half" } = {
        method,
        body,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { accept, ...headers, authorization: `Bearer ${this.#key}` },
        ...(typeof ReadableStream !== "undefined" && body instanceof ReadableStream ? { duplex: "half" } : {}),
      };
      response = await this.#fetch(`${this.api}${path}`, init);
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new ComputersApiError(timeout.aborted ? "later.dog's computers service did not answer in time" : "later.dog's computers service could not be reached", 0, undefined, { cause: error });
    }
    if (response.ok) return response;
    let failure: unknown = null;
    try { failure = JSON.parse((await readCapped(response, MAX_ERROR_BYTES, () => unexpected())).toString("utf8")); } catch {}
    const parsed = errorBody.safeParse(failure);
    const code = parsed.success && /^[a-z0-9_]{1,64}$/.test(parsed.data.error.code ?? "") ? parsed.data.error.code : undefined;
    const theirs = parsed.success ? (parsed.data.error.message ?? "").trim().slice(0, 300) : "";
    throw new ComputersApiError(refusalMessage(response.status, theirs, this.keyFile, this.#trial), response.status, code);
  }

  async #read<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
    let body: unknown;
    try { body = JSON.parse((await readCapped(response, MAX_JSON_BYTES, () => unexpected("an answer over 16 MB"))).toString("utf8")); }
    catch (error) { throw error instanceof ComputersApiError ? error : unexpected(); }
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw unexpected();
    return parsed.data;
  }

  async list(): Promise<Computer[]> { return (await this.#read(await this.#send("/computers"), listBody)).computers; }

  async get(id: string, options: { signal?: AbortSignal } = {}): Promise<Computer | null> {
    let response: Response;
    try { response = await this.#send(`/computers/${computerPath(id)}`, { signal: options.signal }); }
    catch (error) { if (error instanceof ComputersApiError && (error.httpStatus === 404 || error.httpStatus === 410)) return null; throw error; }
    const { computer } = await this.#read(response, computerBody);
    if (computer.id !== id) throw unexpected("a different cloud computer");
    return computer;
  }

  async create(input: { name: string; size?: string; repository?: string }, idempotencyKey: string): Promise<Computer> {
    const send = () => this.#send("/computers", { method: "POST", body: JSON.stringify(input), timeoutMs: 45_000,
      headers: { ...JSON_TYPE, "idempotency-key": idempotencyKey } });
    let response: Response;
    try { response = await send(); }
    catch (error) {
      if (!(error instanceof ComputersApiError) || (error.httpStatus !== 0 && error.httpStatus < 500)) throw error;
      response = await send();
    }
    return (await this.#read(response, computerBody)).computer;
  }

  async rename(id: string, name: string): Promise<Computer> {
    return (await this.#read(await this.#send(`/computers/${computerPath(id)}`, { method: "PATCH", body: JSON.stringify({ name }), headers: JSON_TYPE }), computerBody)).computer;
  }

  async resize(id: string, size: string): Promise<Computer> {
    return (await this.#read(await this.#send(`/computers/${computerPath(id)}`, { method: "PATCH", body: JSON.stringify({ size }), headers: JSON_TYPE }), computerBody)).computer;
  }

  async remove(id: string): Promise<"deleted" | "absent"> {
    let response: Response;
    try { response = await this.#send(`/computers/${computerPath(id)}`, { method: "DELETE" }); }
    catch (error) { if (error instanceof ComputersApiError && (error.httpStatus === 404 || error.httpStatus === 410)) return "absent"; throw error; }
    await this.#read(response, z.object({ deleted: z.literal(true) }));
    return "deleted";
  }

  wake(id: string, options: { signal?: AbortSignal; repository?: string } = {}): Promise<Computer> {
    return this.#lifecycle(id, "wake", options.signal, undefined, options.repository ? { repository: options.repository } : {});
  }
  sleep(id: string): Promise<Computer> { return this.#lifecycle(id, "sleep"); }
  reset(id: string): Promise<Computer> { return this.#lifecycle(id, "reset"); }
  update(id: string): Promise<Computer> { return this.#lifecycle(id, "update", undefined, UPDATE_TIMEOUT_MS); }
  async #lifecycle(id: string, action: "wake" | "sleep" | "reset" | "update", signal?: AbortSignal, timeoutMs = 30_000, input: Record<string, string> = {}): Promise<Computer> {
    return (await this.#read(await this.#send(`/computers/${computerPath(id)}/${action}`, { method: "POST", body: JSON.stringify(input), headers: JSON_TYPE, timeoutMs, signal }), computerBody)).computer;
  }

  async prepareEnvironment(input: { repository: string; setupScript?: string | null }): Promise<RepositoryEnvironment> {
    if (!REPOSITORY.test(input.repository)) throw Object.assign(new Error("repository must be owner/name"), { status: 400 });
    return (await this.#read(await this.#send("/environments", { method: "POST", body: JSON.stringify(input), headers: JSON_TYPE, timeoutMs: 45_000 }), environmentBody)).environment;
  }

  async environments(): Promise<RepositoryEnvironment[]> {
    return (await this.#read(await this.#send("/environments"), environmentsBody)).environments;
  }

  async process(id: string): Promise<WebSocket> {
    const url = new URL(`${this.api}/computers/${computerPath(id)}/process`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, { headers: { authorization: `Bearer ${this.#key}` },
        handshakeTimeout: 15_000, followRedirects: false, maxPayload: 2 * 1024 * 1024 });
      let settled = false;
      const failed = () => {
        if (settled) return;
        settled = true;
        socket.terminate();
        reject(new ComputersApiError("The cloud computer could not open a process stream.", 502, "process_unavailable"));
      };
      socket.on("error", failed);
      socket.once("unexpected-response", (_request, response) => { response.destroy(); failed(); });
      socket.once("close", failed);
      socket.once("open", () => {
        if (settled) return;
        settled = true;
        resolve(socket);
      });
    });
  }

  async exec(id: string, input: { command: string; timeoutMs?: number; cwd?: string }, options: { signal?: AbortSignal } = {}): Promise<ExecResult> {
    return this.#read(await this.#send(`/computers/${computerPath(id)}/exec`, { method: "POST", body: JSON.stringify(input), headers: JSON_TYPE,
      timeoutMs: (input.timeoutMs ?? 120_000) + 10_000, signal: options.signal }), execBody);
  }

  async readFile(id: string, path: string, options: { maxBytes?: number; signal?: AbortSignal } = {}): Promise<Buffer> {
    const maxBytes = options.maxBytes ?? MAX_FILE_BYTES;
    const response = await this.#send(filesPath(id, path), { accept: "application/octet-stream", timeoutMs: 60_000, signal: options.signal });
    return readCapped(response, maxBytes, () => new ComputersApiError(`that file is larger than ${maxBytes} bytes`, 413, "too_large"));
  }

  async writeFile(id: string, path: string, bytes: Uint8Array, options: { signal?: AbortSignal } = {}): Promise<void> {
    const response = await this.#send(filesPath(id, path), { method: "PUT", body: Uint8Array.from(bytes), headers: { "content-type": "application/octet-stream" }, timeoutMs: 60_000, signal: options.signal });
    await response.body?.cancel().catch(() => {});
  }

  async screenshot(id: string, options: { signal?: AbortSignal } = {}): Promise<Buffer> {
    const response = await this.#send(`/computers/${computerPath(id)}/screenshot`, { accept: "image/jpeg", timeoutMs: 30_000, signal: options.signal });
    if (!/^image\/jpeg\b/i.test(response.headers.get("content-type") ?? "")) { await response.body?.cancel().catch(() => {}); throw unexpected("a frame that is not a JPEG image"); }
    const frame = await readCapped(response, MAX_FRAME_BYTES, () => new ComputersApiError("the cloud computer frame exceeds the 8 MB limit", 502, "frame_too_large"));
    if (!frame.length) throw unexpected("an empty frame");
    return frame;
  }

  async desktop(id: string): Promise<{ url: string; expiresAt?: string | number }> {
    const body = await this.#read(await this.#send(`/computers/${computerPath(id)}/desktop`, { method: "POST", body: "{}", headers: JSON_TYPE, timeoutMs: 30_000 }), desktopBody);
    let url: URL | null = null;
    try { url = new URL(body.url); } catch {}
    if (!url || url.username || url.password || !httpsOrLoopback(url)) throw unexpected("an unusable desktop link");
    return body;
  }

  async trial(): Promise<TrialView | null> {
    let response: Response;
    try { response = await this.#send("/trial", { timeoutMs: 15_000 }); }
    catch (error) { if (error instanceof ComputersApiError && error.httpStatus === 401) return null; throw error; }
    const read = await this.#read(response, trialBody);
    return { ...read.trial, ...(read.plan ? { plan: read.plan } : {}), ...(read.planOffered ? { planOffered: true } : {}), ...(read.included ? { included: read.included } : {}) };
  }

  async planCheckout(): Promise<{ url: string } | { plan: PlanInfo }> {
    const response = await this.#send("/plan/checkout", { method: "POST", timeoutMs: 30_000 });
    const body = await this.#read(response, checkoutBody);
    if ("url" in body) {
      const url = new URL(body.url);
      if (url.protocol !== "https:" || url.username || url.password) throw unexpected("an unusable checkout link");
    }
    return body;
  }

  async cancelPlan(): Promise<PlanInfo> {
    const response = await this.#send("/plan", { method: "DELETE", timeoutMs: 30_000 });
    return (await this.#read(response, z.object({ plan: planInfo }))).plan;
  }

  async endTrial(): Promise<void> {
    let response: Response;
    try { response = await this.#send("/trial", { method: "DELETE", timeoutMs: 30_000 }); }
    catch (error) { if (error instanceof ComputersApiError && error.httpStatus === 401) return; throw error; }
    await this.#read(response, z.object({ ended: z.literal(true) }));
  }

  async boxPlacements(options: { signal?: AbortSignal } = {}): Promise<BoxPlacements> {
    const body = await this.#read(await this.#send("/box/placements", { timeoutMs: 15_000, signal: options.signal }), boxPlacementsBody);
    const placements: Record<string, BoxDogPlacement> = {};
    if (Array.isArray(body.placements)) {
      for (const record of body.placements) placements[record.dog] = record;
    } else if (body.placements) {
      for (const [key, record] of Object.entries(body.placements)) {
        if (record.dog !== key) throw unexpected("a mismatched dog placement entry");
        placements[key] = record;
      }
    }
    return {
      dogs: body.dogs ?? {},
      placements,
      ...(body.heavyThresholdBytes !== undefined ? { heavyThresholdBytes: body.heavyThresholdBytes } : {}),
      promotionCandidates: body.promotionCandidates ?? [],
    };
  }

  async promoteBoxDog(
    dog: string,
    options: { size?: string; reason?: BoxPromoteReason; signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<BoxPromotionResult> {
    const id = dogPath(dog);
    const payload = {
      ...(options.size ? { size: options.size } : {}),
      ...(options.reason ? { reason: options.reason } : {}),
    };
    const response = await this.#send(`/box/desktops/${id}/promote`, {
      method: "POST",
      body: JSON.stringify(payload),
      headers: JSON_TYPE,
      timeoutMs: options.timeoutMs ?? PROMOTE_TIMEOUT_MS,
      signal: options.signal,
    });
    const parsed = await this.#read(response, boxPromoteBody);
    if ("error" in parsed) {
      const code = typeof parsed.error.code === "string" && /^[a-z0-9_]{1,64}$/.test(parsed.error.code) ? parsed.error.code : undefined;
      const status = typeof parsed.error.status === "number" && parsed.error.status >= 400 && parsed.error.status < 600 ? parsed.error.status : 500;
      const message = (parsed.error.message ?? "").trim().slice(0, 300) || `later.dog's computers service could not promote that dog (${status})`;
      throw new ComputersApiError(message, status, code);
    }
    const detail = "promoted" in parsed ? parsed.promoted : parsed;
    const computerId = detail.computerId ?? detail.placement?.computerId;
    if (!computerId || !COMPUTER_ID.test(computerId)) throw unexpected("a promotion answer without a valid computer id");
    if (detail.dog && detail.dog !== dog) throw unexpected("a promotion answer for a different dog");
    if (detail.placement && detail.placement.dog !== dog) throw unexpected("a promotion placement for a different dog");
    return {
      dog,
      tier: "dedicated",
      computerId,
      ...(detail.placement ? { placement: detail.placement } : {}),
      ...(detail.reused !== undefined ? { reused: detail.reused } : {}),
      ...(detail.bytes !== undefined ? { bytes: detail.bytes } : {}),
      ...(detail.sha256 ? { sha256: detail.sha256 } : {}),
    };
  }

  async listArtifacts(
    dog: string,
    cursor?: string,
    options: { limit?: number; prefix?: string; signal?: AbortSignal } = {},
  ): Promise<ArtifactListing> {
    const params = new URLSearchParams();
    if (cursor) params.set("cursor", cursor);
    if (options.limit !== undefined) {
      if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 1000) {
        throw Object.assign(new Error("invalid artifact list limit"), { status: 400 });
      }
      params.set("limit", String(options.limit));
    }
    if (options.prefix !== undefined && options.prefix !== "") {
      encodedArtifactPath(options.prefix);
      params.set("prefix", options.prefix);
    }
    const query = params.size ? `?${params.toString()}` : "";
    const listing = await this.#read(
      await this.#send(`/artifacts/${dogPath(dog)}${query}`, { timeoutMs: 30_000, signal: options.signal }),
      artifactListingBody,
    );
    if (listing.dog !== dog) throw unexpected("an artifact listing for a different dog");
    return listing;
  }

  async putArtifact(
    dog: string,
    path: string,
    body: Uint8Array | Buffer | ReadableStream<Uint8Array> | string,
    contentType = "application/octet-stream",
    options: { sha256?: string; signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<ArtifactPutResult> {
    if (options.sha256 !== undefined && !SHA256_HEX.test(options.sha256)) {
      throw Object.assign(new Error("invalid artifact sha256"), { status: 400 });
    }
    const headers: Record<string, string> = {
      "content-type": contentType,
      ...(options.sha256 ? { "x-laterdog-sha256": options.sha256.toLowerCase() } : {}),
    };
    const payload = typeof body === "string" || body instanceof ReadableStream ? body : Uint8Array.from(body);
    const result = await this.#read(
      await this.#send(`/artifacts/${dogPath(dog)}/${encodedArtifactPath(path)}`, {
        method: "PUT",
        body: payload,
        headers,
        timeoutMs: options.timeoutMs ?? 120_000,
        signal: options.signal,
      }),
      artifactPutBody,
    );
    if (result.dog !== dog || result.path !== path) throw unexpected("an artifact upload answer for a different object");
    return result;
  }

  async getArtifact(
    dog: string,
    path: string,
    options: { maxBytes?: number; signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<ArtifactObject | null> {
    const maxBytes = options.maxBytes ?? MAX_ARTIFACT_BYTES;
    let response: Response;
    try {
      response = await this.#send(`/artifacts/${dogPath(dog)}/${encodedArtifactPath(path)}`, {
        accept: "*/*",
        timeoutMs: options.timeoutMs ?? 120_000,
        signal: options.signal,
      });
    } catch (error) {
      if (error instanceof ComputersApiError && error.httpStatus === 404) return null;
      throw error;
    }
    const bytes = await readCapped(response, maxBytes, () => new ComputersApiError(`that artifact is larger than ${maxBytes} bytes`, 413, "artifact_too_large"));
    const contentType = response.headers.get("content-type") ?? "application/octet-stream";
    const etag = response.headers.get("etag") ?? undefined;
    const sha256 = response.headers.get("x-laterdog-sha256") ?? undefined;
    return {
      bytes,
      contentType,
      ...(etag ? { etag } : {}),
      ...(sha256 ? { sha256 } : {}),
    };
  }

  async deleteArtifact(dog: string, path: string, options: { signal?: AbortSignal } = {}): Promise<boolean> {
    let response: Response;
    try {
      response = await this.#send(`/artifacts/${dogPath(dog)}/${encodedArtifactPath(path)}`, {
        method: "DELETE",
        timeoutMs: 30_000,
        signal: options.signal,
      });
    } catch (error) {
      if (error instanceof ComputersApiError && error.httpStatus === 404) return false;
      throw error;
    }
    const parsed = await this.#read(response, artifactDeleteBody);
    if (parsed.dog !== dog || parsed.path !== path) throw unexpected("an artifact deletion answer for a different object");
    return true;
  }
}
