import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { validCapabilityClaims, type SignedCapabilityClaims } from "../../../../shared/signed-capability.ts";
import { INDEX_ROUTE } from "../../../../shared/search-index-protocol.ts";
import { CAPABILITY_CLAIMS_HEADER } from "./edge-routes.ts";
import { serveIndex, type IndexPort, type IndexShardPorts } from "./index-routes.ts";
import { DogIndex, PersonIndex } from "./person-index.ts";
import { dogRoutines, type DogRoutinesPort } from "./dog-routines.ts";
import { dogInbox, type DogInboxPort } from "./dog-inbox.ts";
import { serveInbox, serveRoutines, type DogObjectPort } from "./dog-routes.ts";
import { INBOX_ROUTE, ROUTINES_ROUTE, type InboxLetter, type ObjectRoutine, type OccurrenceState } from "../../../../shared/dog-object-protocol.ts";
import { serveHistory, type HistoryBlobs } from "./chat-history.ts";
import { ADMISSION_DOG, ADMISSION_PATH, ADMIT_PATH, homeAdmission, validConfig, type AdmissionConfig, type AdmissionPort } from "./edge-admission.ts";

export { serveHistory };
import { SESSION_READ_BYTES, SESSION_READ_GENERATION, validSessionName, type SessionTailPort } from "./session-tail.ts";
import { ChatQueue, dogSlots, validQueueRow, validSlot, QUEUE_ROW_STATUSES, type ChatHistoryPort, type ChatQueuePort, type DogSlot, type DogSlotsPort, type QueueRowStatus } from "./chat-queue.ts";
import { judgePlace, PLACE_HEADER, placedBeside, placeFrom, reportPlacement, workerColo } from "../../../../shared/placement.ts";

export { ChatQueue, DogIndex, PersonIndex };

export const COORDINATOR_PREFIX = "/api/internal/coordinator/";
export const SESSION_ROUTE = `${COORDINATOR_PREFIX}session`;
const HASH = /^[a-f0-9]{64}$/;

export interface CoordinatorEnv {
  DOGS: DurableObjectNamespace<Dog>;
  PERSON_INDEX: DurableObjectNamespace<PersonIndex>;
  DOG_INDEX: DurableObjectNamespace<DogIndex>;
  CHATS: DurableObjectNamespace<ChatQueue>;
  HISTORY_BLOBS?: R2Bucket;
}

interface TurnRecord {
  generation: string;
  issuedAt: number;
  open: boolean;
}

export interface DogTurns {
  openTurn(chat: string, generation: string, issuedAt: number): Promise<boolean>;
  closeTurn(chat: string, generation: string): Promise<boolean>;
  currentTurn(chat: string): Promise<string | null>;
}

interface TurnStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
}

export function dogTurns(storage: TurnStorage): DogTurns {
  const key = (chat: string) => `turn:${chat}`;
  return {
    async openTurn(chat, generation, issuedAt) {
      const held = await storage.get<TurnRecord>(key(chat));
      if (held && (held.issuedAt > issuedAt || (held.issuedAt === issuedAt && held.generation !== generation))) return false;
      await storage.put<TurnRecord>(key(chat), { generation, issuedAt, open: true });
      return true;
    },
    async closeTurn(chat, generation) {
      const held = await storage.get<TurnRecord>(key(chat));
      if (!held || held.generation !== generation) return false;
      await storage.put<TurnRecord>(key(chat), { ...held, open: false });
      return true;
    },
    async currentTurn(chat) {
      const held = await storage.get<TurnRecord>(key(chat));
      return held?.open ? held.generation : null;
    },
  };
}

export class Dog extends DurableObject<CoordinatorEnv> implements DogTurns, DogSlotsPort, DogObjectPort {
  constructor(ctx: DurableObjectState, env: CoordinatorEnv) {
    super(ctx, env);
    reportPlacement(ctx, "dog");
  }

  claimPlace(place: string | null, last: boolean): Promise<boolean> {
    return judgePlace(this.ctx.storage, place, last, workerColo);
  }

  private readonly turns = dogTurns(this.ctx.storage);
  private readonly held = dogSlots(this.ctx.storage);
  private routinesPart: DogRoutinesPort | null = null;
  private inboxPart: DogInboxPort | null = null;
  private admissionPart: AdmissionPort | null = null;
  private get admission(): AdmissionPort {
    return this.admissionPart ??= homeAdmission(this.ctx.storage.sql, this.ctx.storage);
  }
  configureAdmission(config: AdmissionConfig) {
    return this.admission.configure(config);
  }
  admit(input: Parameters<AdmissionPort["admit"]>[0]) {
    return this.admission.admit(input);
  }
  takeArrivals(limit: number) {
    return this.admission.take(limit);
  }
  doneArrivals(ids: string[]) {
    return this.admission.done(ids);
  }
  private get routines(): DogRoutinesPort {
    return this.routinesPart ??= dogRoutines(this.ctx.storage.sql, {
      set: (at) => this.ctx.storage.setAlarm(at),
      clear: () => this.ctx.storage.deleteAlarm(),
    });
  }
  private get inbox(): DogInboxPort {
    return this.inboxPart ??= dogInbox(this.ctx.storage.sql);
  }
  override async alarm() {
    await this.routines.fireRoutines();
  }
  putRoutines(timeZone: string, routines: ObjectRoutine[]) {
    return this.routines.putRoutines(timeZone, routines);
  }
  claimRoutines() {
    return this.routines.claimRoutines();
  }
  settleRoutine(id: string, state: Exclude<OccurrenceState, "due">, runId: string) {
    return this.routines.settleRoutine(id, state, runId);
  }
  exportRoutines() {
    return this.routines.exportRoutines();
  }
  fireRoutines() {
    return this.routines.fireRoutines();
  }
  nextAlarmAt() {
    return this.routines.nextAlarmAt();
  }
  inboxPut(letter: InboxLetter) {
    return this.inbox.inboxPut(letter);
  }
  inboxPull(after: number, limit: number) {
    return this.inbox.inboxPull(after, limit);
  }
  inboxAck(clientIds: string[]) {
    return this.inbox.inboxAck(clientIds);
  }
  inboxStatus(clientIds: string[]) {
    return this.inbox.inboxStatus(clientIds);
  }
  slots() {
    return this.held.slots();
  }
  setSlots(slots: DogSlot[]) {
    return this.held.setSlots(slots);
  }
  chats() {
    return this.held.chats();
  }
  noteChat(chat: string, queued: boolean) {
    return this.held.noteChat(chat, queued);
  }
  openTurn(chat: string, generation: string, issuedAt: number) {
    return this.turns.openTurn(chat, generation, issuedAt);
  }
  closeTurn(chat: string, generation: string) {
    return this.turns.closeTurn(chat, generation);
  }
  currentTurn(chat: string) {
    return this.turns.currentTurn(chat);
  }
}

function answer(status: number, body: Record<string, unknown>): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function presentedClaims(request: Request): SignedCapabilityClaims | null {
  try {
    const claims: unknown = JSON.parse(request.headers.get(CAPABILITY_CLAIMS_HEADER) ?? "");
    return validCapabilityClaims(claims) ? claims : null;
  } catch {
    return null;
  }
}

export interface QueuePorts {
  dog(home: string, dog: string): DogSlotsPort;
  chat(home: string, chat: string): ChatQueuePort & ChatHistoryPort & SessionTailPort;
  blobs?: HistoryBlobs;
}

function base64Bytes(text: unknown): Uint8Array | null {
  if (typeof text !== "string" || text.length > 2 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
  try {
    return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

export async function serveSession(request: Request, claims: SignedCapabilityClaims, port: SessionTailPort): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET") {
    if (claims.kind !== "turns") return answer(403, { error: "capability_wrong-kind" });
    const name = url.searchParams.get("name");
    const from = Number(url.searchParams.get("from") ?? "0");
    if (!validSessionName(name) || !Number.isSafeInteger(from) || from < 0) return answer(400, { error: "bad_request" });
    const head = await port.sessionHead(name);
    if (!head || from > head.size) return answer(404, { error: "not_kept" });
    let at = from;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (at >= head.size) { controller.close(); return; }
        const bytes = await port.readSession(name, at, Math.min(SESSION_READ_BYTES, head.size - at));
        if (!bytes || bytes.byteLength === 0) { controller.error(new Error("session changed while it was read")); return; }
        at += bytes.byteLength;
        controller.enqueue(bytes);
      },
    });
    return new Response(body, { headers: { "content-type": "application/octet-stream", "content-length": String(head.size - from), "x-session-size": String(head.size), "x-session-hash": head.hash, "cache-control": "no-store" } });
  }
  if (request.method !== "POST") return answer(405, { error: "method_not_allowed" });
  if (claims.kind !== "turns" || claims.generation === SESSION_READ_GENERATION) return answer(403, { error: "capability_read_only" });
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || !validSessionName(body.name)) return answer(400, { error: "bad_body" });
  if (body.op === "head") return answer(200, { ok: true, head: await port.sessionHead(body.name) });
  if (body.op !== "append") return answer(400, { error: "unknown_op" });
  const bytes = base64Bytes(body.data);
  const prefixHash = body.prefixHash === null || body.prefixHash === undefined ? null : String(body.prefixHash);
  if (!bytes || typeof body.from !== "number" || typeof body.size !== "number" || typeof body.hash !== "string" || !HASH.test(body.hash)) return answer(400, { error: "bad_part" });
  const result = await port.appendSession({ name: body.name, from: body.from, bytes, prefixHash, size: body.size, hash: body.hash });
  return answer(result.ok ? 200 : 409, result.ok ? { ok: true, head: result.head } : { ok: false, why: result.why, head: result.head });
}

export async function serveQueue(body: Record<string, unknown>, claims: SignedCapabilityClaims, ports: QueuePorts): Promise<Response> {
  const dog = ports.dog(claims.home, claims.dog);
  switch (body.op) {
    case "put": {
      const rows = Array.isArray(body.rows) ? body.rows : [];
      if (!rows.every(validQueueRow)) return answer(400, { error: "bad_rows" });
      const stored = await ports.chat(claims.home, claims.chat).put(rows);
      await dog.noteChat(claims.chat, true);
      return answer(200, { ok: true, stored });
    }
    case "settle": {
      const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === "string") : [];
      const status = body.status === null ? null : (QUEUE_ROW_STATUSES as readonly unknown[]).includes(body.status) ? body.status as QueueRowStatus : undefined;
      if (status === undefined) return answer(400, { error: "bad_status" });
      return answer(200, { ok: true, settled: await ports.chat(claims.home, claims.chat).settle(ids, status) });
    }
    case "slots": {
      const slots = Array.isArray(body.slots) ? body.slots : [];
      const at = typeof body.at === "number" && Number.isSafeInteger(body.at) ? body.at : null;
      if (!slots.every(validSlot) || at === null) return answer(400, { error: "bad_slots" });
      const released = await dog.setSlots(slots);
      let cleared = 0;
      for (const chat of released) cleared += await ports.chat(claims.home, chat).release(at);
      return answer(200, { ok: true, released, cleared });
    }
    case "restore": {
      const chats: Record<string, unknown> = {};
      for (const chat of await dog.chats()) {
        const rows = await ports.chat(claims.home, chat).rows();
        if (rows.length) chats[chat] = rows;
        else await dog.noteChat(chat, false);
      }
      return answer(200, { ok: true, slots: await dog.slots(), chats });
    }
    default:
      return answer(400, { error: "unknown_op" });
  }
}

export async function serveAdmission(path: string, body: Record<string, unknown>, claims: SignedCapabilityClaims, admission: AdmissionPort): Promise<Response> {
  if (path === ADMIT_PATH) {
    if (claims.generation !== "edge") return answer(403, { error: "edge_only" });
    const outcome = await admission.admit({ hash: String(body.hash ?? ""), dog: claims.dog, chat: claims.chat, body: (body.body ?? {}) as Record<string, unknown> });
    return outcome.ok ? answer(202, { ok: true, id: outcome.id, duplicate: outcome.duplicate }) : answer(200, { ok: false, why: outcome.why });
  }
  switch (body.op) {
    case "configure":
      if (!validConfig(body.config)) return answer(400, { error: "bad_config" });
      return answer(200, { ok: true, sessions: await admission.configure(body.config) });
    case "take":
      return answer(200, { ok: true, arrivals: await admission.take(typeof body.limit === "number" ? body.limit : 50) });
    case "done":
      return answer(200, { ok: true, done: await admission.done(Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === "string") : []) });
    default:
      return answer(400, { error: "unknown_op" });
  }
}

export async function coordinate(request: Request, dogFor: (home: string, dog: string) => DogTurns, indexFor?: (home: string) => IndexShardPorts, queues?: QueuePorts, dogObjects?: (home: string, dog: string) => DogObjectPort, admissionFor?: (home: string) => AdmissionPort): Promise<Response> {
  const claims = presentedClaims(request);
  if (!claims) return answer(401, { error: "capability_required" });
  const path = new URL(request.url).pathname;
  if (path === SESSION_ROUTE) return queues ? serveSession(request, claims, queues.chat(claims.home, claims.chat)) : answer(404, { error: "not_found" });
  if (claims.generation === SESSION_READ_GENERATION) return answer(403, { error: "capability_read_only" });
  if ((path === ADMIT_PATH || path === ADMISSION_PATH) && request.method === "POST") {
    if (claims.kind !== "turns") return answer(403, { error: "capability_wrong-kind" });
    if (!admissionFor) return answer(404, { error: "not_found" });
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return answer(400, { error: "bad_body" });
    return serveAdmission(path, body, claims, admissionFor(claims.home));
  }
  if (path.startsWith(INDEX_ROUTE)) return indexFor ? serveIndex(request, claims, indexFor(claims.home)) : answer(404, { error: "not_found" });
  if ((path === `${COORDINATOR_PREFIX}queue` || path === `${COORDINATOR_PREFIX}history`) && request.method === "POST") {
    if (claims.kind !== "turns") return answer(403, { error: "capability_wrong-kind" });
    if (!queues) return answer(404, { error: "not_found" });
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return answer(400, { error: "bad_body" });
    return path.endsWith("/queue") ? serveQueue(body, claims, queues) : serveHistory(body, claims, queues, queues.blobs);
  }
  if ((path === ROUTINES_ROUTE || path === INBOX_ROUTE) && request.method === "POST") {
    if (claims.kind !== "turns") return answer(403, { error: "capability_wrong-kind" });
    if (!dogObjects) return answer(404, { error: "not_found" });
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return answer(400, { error: "bad_body" });
    return path === ROUTINES_ROUTE
      ? serveRoutines(body, claims, dogObjects(claims.home, claims.dog))
      : serveInbox(body, claims, (dog) => dogObjects(claims.home, dog));
  }
  const dog = dogFor(claims.home, claims.dog);
  if (path === `${COORDINATOR_PREFIX}turns` && request.method === "POST") {
    if (claims.kind !== "turns") return answer(403, { error: "capability_wrong-kind" });
    const { action } = (await request.json().catch(() => ({}))) as { action?: unknown };
    if (action === "open") {
      return (await dog.openTurn(claims.chat, claims.generation, claims.issuedAt))
        ? answer(200, { ok: true, generation: claims.generation })
        : answer(409, { error: "stale_generation" });
    }
    if (action === "close") {
      return (await dog.closeTurn(claims.chat, claims.generation)) ? answer(200, { ok: true }) : answer(409, { error: "stale_generation" });
    }
    return answer(400, { error: "unknown_action" });
  }
  if (path === `${COORDINATOR_PREFIX}ping`) {
    if (claims.kind === "turns") return answer(403, { error: "capability_wrong-kind" });
    if ((await dog.currentTurn(claims.chat)) !== claims.generation) return answer(409, { error: "stale_generation" });
    return answer(200, { ok: true, home: claims.home, dog: claims.dog, chat: claims.chat, generation: claims.generation, kind: claims.kind });
  }
  return answer(404, { error: "not_found" });
}

function r2Blobs(bucket: R2Bucket): HistoryBlobs {
  return {
    put: async (key, json) => void (await bucket.put(key, json, { httpMetadata: { contentType: "application/json" } })),
    get: async (key) => (await bucket.get(key))?.text() ?? null,
  };
}

export class CoordinatorApi extends WorkerEntrypoint<CoordinatorEnv> {
  override fetch(request: Request): Promise<Response> {
    const place = placeFrom(request.headers.get(PLACE_HEADER));
    const dogs = (home: string, dog: string) => placedBeside(this.env.DOGS, `${home}/${dog}`, place, workerColo);
    return coordinate(
      request,
      dogs,
      (home) => ({
        person: () => placedBeside(this.env.PERSON_INDEX, home, place, workerColo) as unknown as IndexPort,
        dog: (dog) => placedBeside(this.env.DOG_INDEX, `${home}/${dog}`, place, workerColo) as unknown as IndexPort,
      }),
      {
        dog: dogs,
        chat: (home, chat) => placedBeside(this.env.CHATS, `${home}/${chat}`, place, workerColo),
        ...(this.env.HISTORY_BLOBS ? { blobs: r2Blobs(this.env.HISTORY_BLOBS) } : {}),
      },
      (home, dog) => dogs(home, dog) as unknown as DogObjectPort,
      (home) => {
        const stub = dogs(home, ADMISSION_DOG);
        return {
          configure: (config) => stub.configureAdmission(config),
          admit: (input) => stub.admit(input),
          take: (limit) => stub.takeArrivals(limit),
          done: (ids) => stub.doneArrivals(ids),
        } satisfies AdmissionPort;
      },
    );
  }
}

export default {
  fetch(): Response {
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<CoordinatorEnv>;
