import { copyInParts } from "./box-store";

export const WHOLE_EVERY_MS = 24 * 60 * 60_000;
export const WHOLE_WHEN_CHANGES_PASS = 0.25;

const SHA256 = /^[0-9a-f]{64}$/;
const HOME_KEY = /^box\/([^/]+)\/(?!changes\/)(.+)\.tgz$/;
const HOME_PREFIX = /^box\/([^/]+)\/(?!changes\/)(.*)$/;

export function besidePrefix(key: string): string {
  const found = HOME_KEY.exec(key);
  if (!found) throw new Error(`no place for changes beside ${key}`);
  return `box/${found[1]}/changes/${found[2]}.`;
}

export function changesBeside(key: string, whole: string): string {
  if (!SHA256.test(whole)) throw new Error("changes belong to a whole copy with a checksum");
  return `${besidePrefix(key)}${whole}.tgz`;
}

export const changesIncomingKey = (person: string, dog: string, writer: string): string => `box/${person}/changes-incoming/${dog}.${writer}.tgz`;
export const changesSwitchKey = (person: string): string => `box/${person}/changes-on`;

export interface ChangesCopy { key: string; sha256: string; savedAt: string; bytes: number; over: string }

function changesOf(object: R2Object, whole: string): ChangesCopy | undefined {
  const { sha256 = "", over = "", savedAt } = object.customMetadata ?? {};
  if (over !== whole || !SHA256.test(sha256) || object.size <= 0) return undefined;
  return { key: object.key, sha256, savedAt: savedAt ?? object.uploaded.toISOString(), bytes: object.size, over };
}

export async function changesOver(bucket: R2Bucket, key: string, whole: string | undefined): Promise<ChangesCopy | undefined> {
  if (!whole || !SHA256.test(whole)) return undefined;
  const head = await bucket.head(changesBeside(key, whole));
  return head ? changesOf(head, whole) : undefined;
}

export async function dropChanges(bucket: R2Bucket, key: string, keep?: string): Promise<void> {
  const kept = keep ? changesBeside(key, keep) : undefined;
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix: besidePrefix(key), ...(cursor ? { cursor } : {}) });
    for (const object of listed.objects) if (object.key !== kept) await bucket.delete(object.key);
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}

export async function removeHome(bucket: R2Bucket, key: string): Promise<void> {
  await bucket.delete(key);
  await dropChanges(bucket, key);
}

export async function copyHome(bucket: R2Bucket, from: string, to: string, savedAt?: string): Promise<void> {
  const source = await bucket.head(from);
  if (!source) throw new Error(`no copy at ${from}`);
  const whole = source.customMetadata?.sha256;
  const changes = await changesOver(bucket, from, whole);
  if (changes) await copyInParts(bucket, changes.key, changesBeside(to, changes.over), { sha256: changes.sha256, over: changes.over, savedAt: savedAt ?? changes.savedAt });
  await copyInParts(bucket, from, to, { ...source.customMetadata, ...(savedAt ? { savedAt } : {}) });
  await dropChanges(bucket, to, changes?.over).catch(() => undefined);
}

export interface HomeFacts { savedAt: string; bytes: number; sound: boolean; changesBytes?: number }

export async function homeFacts(bucket: R2Bucket, key: string): Promise<HomeFacts | undefined> {
  const head = await bucket.head(key);
  if (!head) return undefined;
  const whole = head.customMetadata?.sha256 ?? "";
  const changes = await changesOver(bucket, key, whole);
  return {
    savedAt: changes?.savedAt ?? head.customMetadata?.savedAt ?? head.uploaded.toISOString(),
    bytes: head.size + (changes?.bytes ?? 0),
    sound: SHA256.test(whole),
    ...(changes ? { changesBytes: changes.bytes } : {}),
  };
}

export async function changesUnder(bucket: R2Bucket, prefix: string): Promise<Map<string, ChangesCopy>> {
  const found = new Map<string, ChangesCopy>();
  const place = HOME_PREFIX.exec(prefix);
  if (!place) throw new Error(`no place for changes under ${prefix}`);
  const beside = `box/${place[1]}/changes/${place[2]}`;
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix: beside, include: ["customMetadata"], ...(cursor ? { cursor } : {}) });
    for (const object of listed.objects) {
      const changes = changesOf(object, object.customMetadata?.over ?? "");
      if (changes && object.key.endsWith(`.${changes.over}.tgz`)) found.set(object.key, changes);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return found;
}

export interface SavePlanFacts {
  on: boolean;
  whole?: { sha256: string; savedAtMs: number; bytes: number };
  changesBytes?: number;
  nowMs: number;
}

export function savesChanges(facts: SavePlanFacts): boolean {
  const whole = facts.whole;
  if (!facts.on || !whole || !SHA256.test(whole.sha256)) return false;
  if (facts.nowMs - whole.savedAtMs >= WHOLE_EVERY_MS) return false;
  return (facts.changesBytes ?? 0) < whole.bytes * WHOLE_WHEN_CHANGES_PASS;
}
