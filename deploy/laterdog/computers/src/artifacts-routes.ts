import type { Refusal } from "./auth";
import { TooLarge, apiError, json } from "./http";
import {
  ARTIFACT_MAX_BYTES,
  ArtifactLengthMismatch,
  ArtifactSha256Mismatch,
  artifactKey,
  artifactResponseHeaders,
  decodeArtifactDog,
  decodeArtifactRoutePath,
  listArtifactObjects,
  normalizeArtifactPath,
  parseArtifactContentLength,
  parseArtifactListLimit,
  parseArtifactSha256,
  putArtifactObject,
  sanitizeArtifactContentType,
  validArtifactDog,
} from "./artifacts";

const NO_ARTIFACTS_IN_TRIAL: Refusal = {
  status: 403,
  code: "artifacts_not_in_trial",
  message: "Cold blob artifacts come with later.dog Cloud, not the free trial.",
};
const NOT_FOUND: Refusal = { status: 404, code: "artifact_not_found", message: "No artifact at that path." };
const BAD_DOG: Refusal = { status: 400, code: "invalid_dog", message: "A dog id has 1 to 64 letters, digits, dashes or underscores." };
const STORAGE_UNAVAILABLE: Refusal = { status: 503, code: "artifacts_unavailable", message: "Artifact storage is not configured on this service." };
const ARTIFACTS_PREFIX = "/v1/artifacts/";

export type ArtifactsRoute =
  | { op: "list"; dog: string }
  | { op: "put" | "get" | "head" | "delete"; dog: string; path: string }
  | { op: "invalid"; refusal: Refusal }
  | { op: "method_not_allowed"; allow: string[] };

export function artifactsRoute(method: string, pathname: string): ArtifactsRoute | undefined {
  if (!pathname.startsWith(ARTIFACTS_PREFIX)) return undefined;
  const tail = pathname.slice(ARTIFACTS_PREFIX.length);
  if (tail.length === 0) return undefined;
  const slash = tail.indexOf("/");
  if (slash === -1) {
    const dog = decodeArtifactDog(tail);
    if (!dog.ok) return { op: "invalid", refusal: dog.refusal };
    return method === "GET" ? { op: "list", dog: dog.value } : { op: "method_not_allowed", allow: ["GET"] };
  }
  const dog = decodeArtifactDog(tail.slice(0, slash));
  if (!dog.ok) return { op: "invalid", refusal: dog.refusal };
  const path = decodeArtifactRoutePath(tail.slice(slash + 1));
  if (!path.ok) return { op: "invalid", refusal: path.refusal };
  switch (method) {
    case "PUT":
      return { op: "put", dog: dog.value, path: path.value };
    case "GET":
      return { op: "get", dog: dog.value, path: path.value };
    case "HEAD":
      return { op: "head", dog: dog.value, path: path.value };
    case "DELETE":
      return { op: "delete", dog: dog.value, path: path.value };
    default:
      return { op: "method_not_allowed", allow: ["GET", "HEAD", "PUT", "DELETE"] };
  }
}

export interface ArtifactsStore {
  bucket: R2Bucket | undefined;
  maxBytes?: number;
  partBytes?: number;
}

export interface ArtifactsOwner {
  person: string;
  trial: boolean;
}

export async function artifactsRequest(route: ArtifactsRoute, request: Request, store: ArtifactsStore, owner: ArtifactsOwner): Promise<Response> {
  if (owner.trial) return apiError(NO_ARTIFACTS_IN_TRIAL);
  if (route.op === "method_not_allowed") {
    return json({ error: { code: "method_not_allowed", message: `Use ${route.allow.join(", ")}.` } }, 405, { allow: route.allow.join(", ") });
  }
  if (route.op === "invalid") return apiError(route.refusal);
  if (!validArtifactDog(route.dog)) return apiError(BAD_DOG);
  if (!store.bucket) return apiError(STORAGE_UNAVAILABLE);

  const maxBytes = store.maxBytes ?? ARTIFACT_MAX_BYTES;
  const url = new URL(request.url);

  switch (route.op) {
    case "list": {
      const cursor = url.searchParams.get("cursor")?.trim() || undefined;
      const limit = parseArtifactListLimit(url.searchParams.get("limit"));
      const rawPrefix = url.searchParams.get("prefix");
      let prefix: string | undefined;
      if (rawPrefix !== null && rawPrefix !== "") {
        const checked = normalizeArtifactPath(rawPrefix);
        if (!checked.ok) return apiError(checked.refusal);
        prefix = checked.value;
      }
      const listing = await listArtifactObjects(store.bucket, owner.person, route.dog, { cursor, limit, prefix });
      return json(listing);
    }
    case "put": {
      const lengthCheck = parseArtifactContentLength(request.headers.get("content-length"), maxBytes);
      if (!lengthCheck.ok) {
        await request.body?.cancel().catch(() => {});
        return apiError(lengthCheck.refusal);
      }
      const shaCheck = parseArtifactSha256(request.headers.get("x-laterdog-sha256"));
      if (!shaCheck.ok) {
        await request.body?.cancel().catch(() => {});
        return apiError(shaCheck.refusal);
      }
      const contentType = sanitizeArtifactContentType(request.headers.get("content-type"));
      try {
        const stored = await putArtifactObject({
          bucket: store.bucket,
          person: owner.person,
          dog: route.dog,
          path: route.path,
          body: request.body,
          contentLength: lengthCheck.value,
          contentType,
          sha256: shaCheck.value,
          maxBytes,
          partBytes: store.partBytes,
        });
        return json(stored, 201);
      } catch (error) {
        if (error instanceof TooLarge) {
          return apiError({ status: 413, code: "artifact_too_large", message: `Artifacts are limited to ${maxBytes} bytes.` });
        }
        if (error instanceof ArtifactLengthMismatch) {
          return apiError({ status: 400, code: "content_length_mismatch", message: error.message });
        }
        if (error instanceof ArtifactSha256Mismatch) {
          return apiError({ status: 400, code: "sha256_mismatch", message: error.message });
        }
        throw error;
      }
    }
    case "get": {
      const key = artifactKey(owner.person, route.dog, route.path);
      const object = await store.bucket.get(key);
      if (!object) return apiError(NOT_FOUND);
      return new Response(object.body, { status: 200, headers: artifactResponseHeaders(object) });
    }
    case "head": {
      const key = artifactKey(owner.person, route.dog, route.path);
      const object = await store.bucket.head(key);
      if (!object) return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
      return new Response(null, { status: 200, headers: artifactResponseHeaders(object) });
    }
    case "delete": {
      const key = artifactKey(owner.person, route.dog, route.path);
      await store.bucket.delete(key);
      return json({ deleted: true, dog: route.dog, path: route.path });
    }
  }
}
