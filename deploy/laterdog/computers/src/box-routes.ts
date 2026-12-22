import type { Refusal } from "./auth";
import { apiError, json, readLimited, TooLarge } from "./http";
import { FILE_MAX_BYTES, parseExec, parsePath } from "./inputs";
import type { MachineAnswer } from "./box-machine";
import type { PersonalBox } from "./box";
import type { ComputerView } from "./computer";
import { inventoryRow, moveRecords, retirementCheck, storedPackages } from "./box-migrate";
import { placedObject } from "../../../../shared/placement";
import { copyRef, savedCopies } from "./box-go-back";
import { HEAVY_DOG_PROMOTE_BYTES } from "./box-keeping";
import { buildPlacementsView, parseMoveBody, savedProfilesFromBucket, type DogPlacementTier } from "./box-promote";

export const BOX_DESKTOPS = 6;
const DOG = /^[\w-]{1,64}$/;
export const validDog = (dog: string): boolean => DOG.test(dog);
export const profileKey = (person: string, dog: string): string => `box/${person}/profiles/${dog}.tgz`;

const NO_BOX: Refusal = { status: 403, code: "box_not_in_trial", message: "The personal box comes with later.dog Cloud, not the free trial." };
const NOT_STARTED: Refusal = { status: 503, code: "box_starting", message: "The personal box is starting; try again in a few seconds." };
const NO_PROFILE: Refusal = { status: 404, code: "no_profile", message: "This dog has no profile on the box to save." };
const BAD_COPY: Refusal = { status: 400, code: "invalid_copy", message: "Name a saved copy by its kind (day or before) and its name." };
const BAD_DOG: Refusal = { status: 400, code: "invalid_dog", message: "A dog id has 1 to 64 letters, digits, dashes or underscores." };
const MOVE_PATH = /^\/v1\/box\/moves\/([^/]+)\/from\/([^/]+)$/;
const COMPUTER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NOT_YOURS: Refusal = { status: 404, code: "computer_not_found", message: "No such computer." };
const OPERATOR_ONLY: Refusal = { status: 403, code: "operator_only", message: "Only the operator of this service can move a dog between computers." };
const NO_SUCH_DOG: Refusal = { status: 404, code: "no_such_dog", message: "That person has no dog with this id." };
const DESKTOP_PATH = /^\/v1\/box\/desktops\/([^/]+)(\/screenshot|\/viewer|\/input|\/save|\/run|\/exec|\/process|\/files|\/share-login|\/codex-guard|\/copies|\/go-back|\/promote|\/demote)?$/;
export const BOX_DOGS_PER_BOX = 200;
export const SHARD_WEIGHT_TARGET_BYTES = 10 * 1024 ** 3;

export interface Placement { dogs: Record<string, number>; used?: Record<string, number>; weights?: Record<string, number> }
export const PLACEMENT_QUIET_MS = 14 * 24 * 60 * 60_000;
export const PLACEMENT_TOUCH_MS = 60 * 60_000;

export interface PlaceInOptions {
  byWeight?: boolean;
  weightBytes?: number;
  maxShardBytes?: number;
}

export function placeIn(
  placement: Placement,
  dog: string,
  perBox: number,
  now = Date.now(),
  options?: PlaceInOptions,
): { shard: number; placement: Placement; changed: boolean } {
  const used = placement.used ?? {};
  const existingWeights = placement.weights;
  const incomingWeight = options?.weightBytes;
  const hasIncomingWeight = incomingWeight !== undefined && Number.isFinite(incomingWeight) && incomingWeight >= 0;
  const nextWeights = hasIncomingWeight
    ? { ...existingWeights, [dog]: Math.floor(incomingWeight) }
    : existingWeights;
  const known = placement.dogs[dog];
  if (known !== undefined) {
    const weightChanged = hasIncomingWeight && existingWeights?.[dog] !== Math.floor(incomingWeight);
    if (now - (used[dog] ?? 0) < PLACEMENT_TOUCH_MS && !weightChanged) return { shard: known, placement, changed: false };
    return {
      shard: known,
      placement: { dogs: placement.dogs, used: { ...used, [dog]: now }, ...(nextWeights ? { weights: nextWeights } : {}) },
      changed: true,
    };
  }
  const counts: number[] = [];
  const shardBytes: number[] = [];
  let maxExisting = 0;
  let activeWeighted = false;
  for (const [other, shard] of Object.entries(placement.dogs)) {
    if (shard > maxExisting) maxExisting = shard;
    if (now - (used[other] ?? now) >= PLACEMENT_QUIET_MS) continue;
    counts[shard] = (counts[shard] ?? 0) + 1;
    const w = existingWeights?.[other];
    if (w !== undefined && w > 0) {
      activeWeighted = true;
      shardBytes[shard] = (shardBytes[shard] ?? 0) + w;
    }
  }
  const maxPerBox = Math.max(1, perBox);
  const dogWeight = hasIncomingWeight ? Math.floor(incomingWeight) : (existingWeights?.[dog] ?? 0);
  const useWeights = options?.byWeight !== false && (activeWeighted || dogWeight > 0);
  let shard = 0;
  if (!useWeights) {
    while ((counts[shard] ?? 0) >= maxPerBox) shard += 1;
  } else {
    const maxShardBytes = options?.maxShardBytes ?? SHARD_WEIGHT_TARGET_BYTES;
    let chosen: number | undefined;
    for (let candidate = 0; candidate <= maxExisting; candidate += 1) {
      const count = counts[candidate] ?? 0;
      if (count >= maxPerBox) continue;
      const bytes = shardBytes[candidate] ?? 0;
      if (count > 0 && bytes + dogWeight > maxShardBytes) continue;
      if (
        chosen === undefined ||
        bytes < (shardBytes[chosen] ?? 0) ||
        (bytes === (shardBytes[chosen] ?? 0) && count < (counts[chosen] ?? 0))
      ) {
        chosen = candidate;
      }
    }
    shard = chosen ?? maxExisting + 1;
  }
  return {
    shard,
    placement: { dogs: { ...placement.dogs, [dog]: shard }, used: { ...used, [dog]: now }, ...(nextWeights ? { weights: nextWeights } : {}) },
    changed: true,
  };
}

export const shardName = (person: string, shard: number): string => shard === 0 ? `box:${person}` : `box:${person}#${shard}`;
export const ownBoxName = (person: string, dog: string): string => `box:${person}~${dog}`;

export type BoxRoute =
  | { op: "view" | "start" | "stop" | "profiles" | "placements" | "inventory" | "retirement" | "sharedTools" | "installTools" }
  | { op: "move"; dog: string; computer: string }
  | { op: "open" | "close" | "screenshot" | "viewer" | "input" | "save" | "run" | "exec" | "process" | "readFile" | "writeFile" | "shareLogin" | "codexGuard" | "copies" | "goBack" | "promote" | "demote"; dog: string }
  | { op: "method_not_allowed"; allow: string[] };

export function boxRoute(method: string, pathname: string): BoxRoute | undefined {
  if (pathname === "/v1/box") {
    const op = ({ GET: "view", POST: "start", DELETE: "stop" } as const)[method as "GET" | "POST" | "DELETE"];
    return op ? { op } : { op: "method_not_allowed", allow: ["GET", "POST", "DELETE"] };
  }
  if (pathname === "/v1/box/placements") return method === "GET" ? { op: "placements" } : { op: "method_not_allowed", allow: ["GET"] };
  if (pathname === "/v1/box/retirement") return method === "GET" ? { op: "retirement" } : { op: "method_not_allowed", allow: ["GET"] };
  if (pathname === "/v1/box/moves") return method === "GET" ? { op: "inventory" } : { op: "method_not_allowed", allow: ["GET"] };
  const move = MOVE_PATH.exec(pathname);
  if (move) return method === "POST" ? { op: "move", dog: decodeURIComponent(move[1]!), computer: decodeURIComponent(move[2]!) } : { op: "method_not_allowed", allow: ["POST"] };
  if (pathname === "/v1/box/shared/tools") return method === "GET" ? { op: "sharedTools" } : method === "POST" ? { op: "installTools" } : { op: "method_not_allowed", allow: ["GET", "POST"] };
  if (pathname === "/v1/box/profiles") return method === "GET" ? { op: "profiles" } : { op: "method_not_allowed", allow: ["GET"] };
  const match = DESKTOP_PATH.exec(pathname);
  if (!match) return undefined;
  const dog = decodeURIComponent(match[1]!);
  if (match[2] === "/screenshot") return method === "GET" ? { op: "screenshot", dog } : { op: "method_not_allowed", allow: ["GET"] };
  if (match[2] === "/codex-guard") return method === "PUT" ? { op: "codexGuard", dog } : { op: "method_not_allowed", allow: ["PUT"] };
  if (match[2] === "/share-login") return method === "POST" ? { op: "shareLogin", dog } : { op: "method_not_allowed", allow: ["POST"] };
  if (match[2] === "/run") return method === "POST" ? { op: "run", dog } : { op: "method_not_allowed", allow: ["POST"] };
  if (match[2] === "/exec") return method === "POST" ? { op: "exec", dog } : { op: "method_not_allowed", allow: ["POST"] };
  if (match[2] === "/process") return method === "GET" ? { op: "process", dog } : { op: "method_not_allowed", allow: ["GET"] };
  if (match[2] === "/files") return method === "GET" ? { op: "readFile", dog } : method === "PUT" ? { op: "writeFile", dog } : { op: "method_not_allowed", allow: ["GET", "PUT"] };
  if (match[2] === "/save") return method === "POST" ? { op: "save", dog } : { op: "method_not_allowed", allow: ["POST"] };
  if (match[2] === "/copies") return method === "GET" ? { op: "copies", dog } : { op: "method_not_allowed", allow: ["GET"] };
  if (match[2] === "/go-back") return method === "POST" ? { op: "goBack", dog } : { op: "method_not_allowed", allow: ["POST"] };
  if (match[2] === "/promote") return method === "POST" ? { op: "promote", dog } : { op: "method_not_allowed", allow: ["POST"] };
  if (match[2] === "/demote") return method === "POST" ? { op: "demote", dog } : { op: "method_not_allowed", allow: ["POST"] };
  if (match[2] === "/input") return method === "POST" ? { op: "input", dog } : { op: "method_not_allowed", allow: ["POST"] };
  if (match[2] === "/viewer") return method === "GET" ? { op: "viewer", dog } : { op: "method_not_allowed", allow: ["GET"] };
  if (method === "POST") return { op: "open", dog };
  if (method === "DELETE") return { op: "close", dog };
  return { op: "method_not_allowed", allow: ["POST", "DELETE"] };
}

export const KEEP_OPEN_MS = 20_000;

export function keptOpenJson(answer: Promise<unknown>, everyMs = KEEP_OPEN_MS): Response {
  const encoder = new TextEncoder();
  let timer = 0;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setInterval(() => controller.enqueue(encoder.encode(" ")), everyMs);
      void answer.then((value) => {
        clearInterval(timer);
        controller.enqueue(encoder.encode(JSON.stringify(value)));
        controller.close();
      });
    },
    cancel() { clearInterval(timer); },
  });
  return new Response(body, { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

export function personalBox(namespace: DurableObjectNamespace<PersonalBox>, person: string): DurableObjectStub<PersonalBox> {
  return placedObject(namespace, `box:${person}`);
}

export interface BoxOwner {
  person: string;
  trial: boolean;
  operator: boolean;
  computers(): Promise<ComputerView[]>;
}

export interface BoxPlace {
  boxes: DurableObjectNamespace<PersonalBox>;
  state: R2Bucket;
  perBox?: number;
}

export async function boxFor(place: BoxPlace, person: string, dog: string): Promise<{ box: DurableObjectStub<PersonalBox>; own: boolean }> {
  const directory = personalBox(place.boxes, person);
  const at = await directory.route(dog, place.perBox ?? BOX_DOGS_PER_BOX);
  if (at.own) return { box: placedObject(place.boxes, ownBoxName(person, dog)), own: true };
  return { box: at.shard === 0 ? directory : placedObject(place.boxes, shardName(person, at.shard)), own: false };
}

async function boxes(place: BoxPlace, person: string) {
  const directory = personalBox(place.boxes, person);
  const [placement, owned] = await Promise.all([directory.placements(), directory.ownDogs()]);
  const counts = new Map<number, number>([[0, 0]]);
  for (const [dog, shard] of Object.entries(placement.dogs)) counts.set(shard, (counts.get(shard) ?? 0) + (owned.includes(dog) ? 0 : 1));
  return {
    shared: [...counts].sort(([a], [b]) => a - b).map(([shard, dogs]) => ({ shard, dogs, box: shard === 0 ? directory : placedObject(place.boxes, shardName(person, shard)) })),
    own: owned.map((dog) => ({ dog, box: placedObject(place.boxes, ownBoxName(person, dog)) })),
  };
}

const machineAnswer = (answer: MachineAnswer): Response => answer.bytes
  ? new Response(answer.bytes, { status: answer.status, headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } })
  : json(answer.body ?? {}, answer.status);

async function moveDogRequest(dog: string, to: DogPlacementTier, request: Request, place: BoxPlace, owner: BoxOwner): Promise<Response> {
  if (!owner.operator) return apiError(OPERATOR_ONLY);
  const rawText = await request.text();
  let rawBody: unknown;
  if (rawText.trim() !== "") {
    try { rawBody = JSON.parse(rawText); } catch { return json({ error: { code: "invalid_json", message: "The body is not valid JSON." } }, 400); }
  }
  const parsed = parseMoveBody(rawBody);
  if (!parsed.ok) return apiError(parsed.refusal);
  const { person, ...wanted } = parsed.value;
  const directory = personalBox(place.boxes, person);
  const [placement, records] = await Promise.all([directory.placements(), directory.dogPlacements()]);
  if (placement.dogs[dog] === undefined && !records[dog] && !(await place.state.head(profileKey(person, dog)))) return apiError(NO_SUCH_DOG);
  const ask = { ...wanted, perBox: place.perBox ?? BOX_DOGS_PER_BOX };
  const early = await directory.relocate(person, dog, to, { ...ask, checkOnly: true });
  if (!early.ok) return apiError(early);
  return keptOpenJson(directory.relocate(person, dog, to, ask)
    .then((moved) => (moved.ok ? moved : { ok: false, error: { code: moved.code, message: moved.message, status: moved.status } }))
    .catch((error: unknown) => ({ ok: false, error: { code: "move_failed", message: error instanceof Error ? error.message : String(error), status: 500 } })));
}

export async function boxRequest(route: BoxRoute, request: Request, place: BoxPlace, owner: BoxOwner): Promise<Response> {
  const { person } = owner;
  const namespace = place.boxes;
  if (owner.trial) return apiError(NO_BOX);
  if (route.op === "method_not_allowed") return json({ error: { code: "method_not_allowed", message: "Method not allowed." } }, 405, { allow: route.allow.join(", ") });
  if ("dog" in route && !validDog(route.dog)) return apiError(BAD_DOG);
  if (route.op === "copies") return json({ copies: await savedCopies(place.state, person, route.dog) });
  if (route.op === "promote" || route.op === "demote") return moveDogRequest(route.dog, route.op === "promote" ? "dedicated" : "shared", request, place, owner);
  const { box, own } = "dog" in route && route.op !== "move" ? await boxFor(place, person, route.dog) : { box: personalBox(namespace, person), own: false };
  switch (route.op) {
    case "view": {
      const all = await boxes(place, person);
      const statuses = await Promise.all(all.shared.map(async ({ shard, box: one, dogs }) => ({ shard, dogs, status: (await one.status()) ?? null })));
      const owned = await Promise.all(all.own.map(async ({ dog, box: one }) => ({ own: dog, dogs: 1, status: (await one.status()) ?? null })));
      return json({ box: statuses[0]?.status ?? null, maxDesktops: BOX_DESKTOPS, perBox: place.perBox ?? BOX_DOGS_PER_BOX, shards: [...statuses, ...owned] });
    }
    case "start":
      return json({ box: await box.ensure(person) }, 202);
    case "stop": {
      const all = await boxes(place, person);
      for (const { box: one } of [...all.own, ...all.shared.reverse()]) await one.stop();
      return json({ stopped: true });
    }
    case "inventory": {
      const moved = new Map((await moveRecords(place.state, person)).map((record) => [record.computer, record]));
      const computers = await owner.computers();
      return json({ computers: computers.map((view) => { const record = moved.get(view.id); return inventoryRow(view, record ? { bytes: record.bytes, sha256: record.sha256, savedAt: record.movedAt } : null); }), packaged: await box.saved().catch(() => []) });
    }
    case "retirement": {
      const views = await owner.computers();
      const present = new Set(views.map((view) => view.id));
      const records = await moveRecords(place.state, person);
      return json({ computers: retirementCheck(views, records, Date.now(), await storedPackages(place.state, person, records.filter((record) => present.has(record.computer)))), deletes: "none: this only reports" });
    }
    case "move": {
      if (!COMPUTER_ID.test(route.computer)) return apiError(NOT_YOURS);
      if (!(await owner.computers()).some((view) => view.id === route.computer)) return apiError(NOT_YOURS);
      const moving = box.importComputer(person, route.dog, route.computer)
        .then((moved) => moved.ok ? { moved } : { error: { code: moved.code, message: moved.message, status: moved.status } })
        .catch((error: unknown) => ({ error: { code: "move_failed", message: error instanceof Error ? error.message : String(error), status: 500 } }));
      return keptOpenJson(moving);
    }
    case "profiles":
      return json({ profiles: await box.saved() });
    case "placements": {
      const [placement, records, saved] = await Promise.all([
        box.placements(),
        box.dogPlacements(),
        savedProfilesFromBucket(place.state, person),
      ]);
      return json(buildPlacementsView({ placement, records, saved, heavyThresholdBytes: HEAVY_DOG_PROMOTE_BYTES }));
    }
    case "sharedTools": {
      const all = await boxes(place, person);
      return json({ shards: await Promise.all(all.shared.map(async ({ shard, box: one }) => ({ shard, tools: await one.sharedTools() }))) });
    }
    case "installTools": {
      let body: unknown;
      try { body = JSON.parse(await request.text()); } catch { return json({ error: { code: "invalid_json", message: "The body is not valid JSON." } }, 400); }
      const all = await boxes(place, person);
      const installing = Promise.all([
        ...all.shared.map(async ({ box: one }) => { await one.ensure(person); return one.installTools(body); }),
        ...all.own.map(async ({ box: one }) => ((await one.running()) ? one.installTools(body) : null)),
      ])
        .then((given) => given.filter((answer) => answer !== null))
        .then((answers) => answers.find((answer) => answer && answer.status !== 200) ?? answers[0] ?? { status: 503, body: { error: { code: "box_starting", message: "The personal box is starting; try again in a few seconds." } } })
        .then((answer) => answer!.status === 200 ? answer!.body : { error: { ...(answer!.body as { error?: object }).error, status: answer!.status } });
      return keptOpenJson(installing);
    }
    case "codexGuard": {
      let body: { files?: unknown };
      try { body = JSON.parse(await request.text()) as { files?: unknown }; } catch { return json({ error: { code: "invalid_json", message: "The body is not valid JSON." } }, 400); }
      const elsewhere = own ? await box.refusal(route.dog, person) : undefined;
      if (elsewhere) return apiError(elsewhere);
      await box.ensure(person);
      return machineAnswer(await box.codexGuard(route.dog, body.files));
    }
    case "shareLogin": {
      let body: { site?: unknown };
      try { body = JSON.parse(await request.text()) as { site?: unknown }; } catch { return json({ error: { code: "invalid_json", message: "The body is not valid JSON." } }, 400); }
      if (!own) await box.ensure(person);
      const shared = await box.shareLogin(route.dog, body.site);
      return shared ? json(shared.body, shared.status) : apiError(NOT_STARTED);
    }
    case "save": {
      const { saved, refusal } = await box.saveAsked(route.dog);
      if (refusal) return apiError(refusal);
      return saved ? json({ saved }) : apiError(NO_PROFILE);
    }
    case "goBack": {
      let body: { copy?: unknown; stop?: unknown };
      try { body = JSON.parse(await request.text()) as { copy?: unknown; stop?: unknown }; } catch { return json({ error: { code: "invalid_json", message: "The body is not valid JSON." } }, 400); }
      const copy = copyRef(body.copy);
      if (!copy) return apiError(BAD_COPY);
      const refusal = await box.refusal(route.dog, person);
      if (refusal) return apiError(refusal);
      await box.ensure(person);
      return keptOpenJson(box.goBack(route.dog, copy, body.stop === true).then((went) => ({ went }), (error: unknown) => ({ error: { code: "go_back_failed", message: error instanceof Error ? error.message : String(error) } })));
    }
    case "open": {
      const elsewhere = own ? await box.refusal(route.dog, person) : undefined;
      if (elsewhere) return apiError(elsewhere);
      await box.ensure(person);
      const opened = await box.open(route.dog);
      return opened ? json(opened.body, opened.status) : apiError(NOT_STARTED);
    }
    case "close": {
      const closed = await box.close(route.dog);
      return closed ? json(closed.body, closed.status) : apiError(NOT_STARTED);
    }
    case "screenshot": {
      const shot = await box.screenshot(route.dog);
      if (!shot) return apiError(NOT_STARTED);
      if (shot.png) return new Response(shot.png, { headers: { "content-type": "image/png", "cache-control": "no-store" } });
      return json(shot.body, shot.status);
    }
    case "run": {
      let body: unknown;
      try { body = JSON.parse(await request.text()); } catch { return json({ error: { code: "invalid_json", message: "The body is not valid JSON." } }, 400); }
      const elsewhere = own ? await box.refusal(route.dog, person) : undefined;
      if (elsewhere) return apiError(elsewhere);
      await box.ensure(person);
      const ran = await box.run(route.dog, body);
      return ran ? new Response(ran.text, { status: ran.status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } }) : apiError(NOT_STARTED);
    }
    case "exec": {
      let body: unknown;
      try { body = JSON.parse(await request.text()); } catch { return json({ error: { code: "invalid_json", message: "The body is not valid JSON." } }, 400); }
      const input = parseExec(body);
      if (!input.ok) return apiError(input.refusal);
      return machineAnswer(await box.machineExec(person, route.dog, input.value));
    }
    case "readFile": {
      const path = parsePath(new URL(request.url).searchParams.get("path"));
      if (!path.ok) return apiError(path.refusal);
      return machineAnswer(await box.machineRead(person, route.dog, path.value));
    }
    case "writeFile": {
      const path = parsePath(new URL(request.url).searchParams.get("path"));
      if (!path.ok) return apiError(path.refusal);
      const tooLarge = apiError({ status: 413, code: "too_large", message: `Files are limited to ${FILE_MAX_BYTES} bytes.` });
      if (Number(request.headers.get("content-length") ?? "0") > FILE_MAX_BYTES) return tooLarge;
      let bytes: Uint8Array;
      try { bytes = await readLimited(request.body, FILE_MAX_BYTES); } catch (error) { if (error instanceof TooLarge) return tooLarge; throw error; }
      return machineAnswer(await box.machineWrite(person, route.dog, path.value, bytes));
    }
    case "process": {
      const url = new URL("https://box/process");
      url.searchParams.set("dog", route.dog);
      url.searchParams.set("person", person);
      return box.fetch(new Request(url, { headers: request.headers }));
    }
    case "input": {
      let body: unknown;
      try { body = JSON.parse(await request.text()); } catch { return json({ error: { code: "invalid_json", message: "The body is not valid JSON." } }, 400); }
      const done = await box.input(route.dog, body);
      return done ? json(done.body, done.status) : apiError(NOT_STARTED);
    }
    case "viewer": {
      const url = new URL("https://box/viewer");
      url.searchParams.set("dog", route.dog);
      return box.fetch(new Request(url, { headers: request.headers }));
    }
  }
}
