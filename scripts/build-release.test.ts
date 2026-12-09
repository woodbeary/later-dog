import { describe, expect, it } from "vitest";
import { buildTarget, RELEASE_BRANCH, RELEASE_BUCKET, RELEASE_ON_MERGE, RELEASE_POINTER, releaseOnMerge } from "./build-release.mjs";
import { DEV_BUCKET, HOME_BUCKET, POINTER_KEY, bundleKey } from "./dev-home.mjs";
import { pointerStore } from "./home-pointer.mjs";
import { releaseId } from "./release.mjs";

type Conditions = { etagMatches?: string; etagDoesNotMatch?: string };

function standInBucket() {
  const objects = new Map<string, { body: string; etag: string }>();
  let made = 0;
  const view = (key: string) => {
    const object = objects.get(key);
    return object ? { key, etag: object.etag, size: object.body.length, text: async () => object.body } : null;
  };
  return {
    objects,
    async get(key: string) { return view(key); },
    async head(key: string) { return view(key); },
    async put(key: string, body: string, { onlyIf }: { onlyIf?: Conditions } = {}) {
      const now = objects.get(key);
      if (onlyIf?.etagMatches !== undefined && now?.etag !== onlyIf.etagMatches) return null;
      if (onlyIf?.etagDoesNotMatch === "*" && now) return null;
      made += 1;
      objects.set(key, { body: String(body), etag: `etag-${made}` });
      return { etag: `etag-${made}` };
    },
    async delete(key: string) { objects.delete(key); },
    async list({ prefix }: { prefix: string }) {
      return { objects: [...objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })), truncated: false };
    },
  };
}

const commit = "c".repeat(40);
const older = "d".repeat(40);
const hash = "e".repeat(64);
const build = { WORKERS_CI: "1", WORKERS_CI_BRANCH: "main", WORKERS_CI_COMMIT_SHA: commit, [RELEASE_ON_MERGE]: "1" };
const personal = { bucket: HOME_BUCKET, key: POINTER_KEY, commit, personal: true };

function run(bucket: ReturnType<typeof standInBucket>, { target = personal, contains = async () => true } = {}) {
  const lines: string[] = [];
  const built: unknown[] = [];
  const outcome = releaseOnMerge({
    target,
    subject: "Merge #510 a change",
    contains,
    build: async (release: unknown) => { built.push(release); return { hash, bytes: "bundle-bytes" }; },
    open: (use: (pointers: ReturnType<typeof pointerStore>, bucket: unknown) => Promise<unknown>) => use(pointerStore(bucket, target.key), bucket),
    log: (line: string) => lines.push(line),
  });
  return { outcome, lines, built };
}

describe("a merge to main is a release", () => {
  it("releases only inside the Cloudflare build, only when switched on, only for main", () => {
    expect(buildTarget({}).skip).toContain("only inside the Cloudflare build");
    expect(buildTarget({ ...build, [RELEASE_ON_MERGE]: "" }).skip).toContain(`${RELEASE_ON_MERGE} is not 1`);
    expect(buildTarget({ ...build, WORKERS_CI_BRANCH: "claude/x" }).skip).toContain("this build is for claude/x");
    expect(buildTarget({ ...build, WORKERS_CI_COMMIT_SHA: "abc" }).refuse).toContain("no full commit");
    expect(buildTarget(build)).toEqual(personal);
  });

  it("lets a test build release to a test home's own pointer from a scratch branch, never to a person's bucket", () => {
    const test = { ...build, WORKERS_CI_BRANCH: "gap-proof-build", [RELEASE_BRANCH]: "gap-proof-build", [RELEASE_BUCKET]: DEV_BUCKET, [RELEASE_POINTER]: "dev-code/test/abc/current.json" };
    expect(buildTarget(test)).toEqual({ bucket: DEV_BUCKET, key: "dev-code/test/abc/current.json", commit, personal: false });
    expect(buildTarget({ ...test, [RELEASE_BUCKET]: HOME_BUCKET }).refuse).toContain(`${HOME_BUCKET} takes releases only from main`);
    expect(buildTarget({ ...build, [RELEASE_POINTER]: "dev-code/test/abc/current.json" }).refuse).toContain(HOME_BUCKET);
  });

  it("uploads the bundle and writes a when-away pointer that names the release and what it replaced", async () => {
    const bucket = standInBucket();
    await bucket.put(POINTER_KEY, JSON.stringify({ hash: "f".repeat(64), label: `main ${older.slice(0, 9)} before`, at: "2026-12-09T08:00:00.000Z", commit: older, id: releaseId(older) }));
    const { outcome, lines, built } = run(bucket);
    expect(await outcome).toEqual({ changed: true, id: releaseId(commit), hash });
    expect(built).toEqual([{ id: releaseId(commit), label: `main ${commit.slice(0, 9)} Merge #510 a change`, commit }]);
    expect(bucket.objects.has(bundleKey(hash))).toBe(true);
    const pointer = JSON.parse(bucket.objects.get(POINTER_KEY)!.body);
    expect(pointer).toMatchObject({ hash, commit, id: releaseId(commit), when: "away", replaces: { commit: older, id: releaseId(older) } });
    expect(lines.at(-1)).toContain("once its person has been away a while");
  });

  it("changes nothing when the pointer already names the commit", async () => {
    const bucket = standInBucket();
    await bucket.put(POINTER_KEY, JSON.stringify({ hash, label: "x", at: "2026-12-09T08:00:00.000Z", commit, id: releaseId(commit) }));
    const { outcome, built } = run(bucket);
    expect(await outcome).toEqual({ changed: false });
    expect(built).toEqual([]);
  });

  it("refuses over code saved from later.dog Dev, and over a release the commit does not hold", async () => {
    const local = standInBucket();
    await local.put(POINTER_KEY, JSON.stringify({ hash, label: `${older.slice(0, 9)}+local`, at: "2026-12-09T08:00:00.000Z", commit: older }));
    await expect(run(local).outcome).rejects.toThrow("--over-local");
    const ahead = standInBucket();
    await ahead.put(POINTER_KEY, JSON.stringify({ hash, label: "x", at: "2026-12-09T08:00:00.000Z", commit: older }));
    await expect(run(ahead, { contains: async () => false }).outcome).rejects.toThrow(`${releaseId(commit)} does not contain`);
    expect(JSON.parse(ahead.objects.get(POINTER_KEY)!.body).commit).toBe(older);
  });

  it("a test home's pointer takes a release whatever it ran before", async () => {
    const bucket = standInBucket();
    const key = "dev-code/test/abc/current.json";
    await bucket.put(key, JSON.stringify({ hash: "f".repeat(64), label: "x+local", at: "2026-12-09T08:00:00.000Z" }));
    const { outcome } = run(bucket, { target: { bucket: DEV_BUCKET, key, commit, personal: false }, contains: async () => false });
    expect(await outcome).toMatchObject({ changed: true });
    expect(JSON.parse(bucket.objects.get(key)!.body).when).toBe("away");
  });
});
