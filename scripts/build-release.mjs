import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { promisify } from "node:util";
import { HOME_BUCKET, holdsLiveCode, packServer, POINTER_KEY, uploadBundle } from "./dev-home.mjs";
import { describePointer, pointerStore } from "./home-pointer.mjs";
import { withRemoteBucket } from "./remote-bucket.mjs";
import { isRepeat, releaseId, releaseLabel, releasePointer } from "./release.mjs";
import { windowBuild } from "./release-window.mjs";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));

export const RELEASE_ON_MERGE = "LATERDOG_RELEASE_ON_MERGE";
export const RELEASE_BUCKET = "LATERDOG_RELEASE_BUCKET";
export const RELEASE_POINTER = "LATERDOG_RELEASE_POINTER";
export const RELEASE_BRANCH = "LATERDOG_RELEASE_BRANCH";
export const PERSONAL_BRANCH = "main";

export function buildTarget(env) {
  if (env.WORKERS_CI !== "1") return { skip: "a merge releases only inside the Cloudflare build" };
  if (env[RELEASE_ON_MERGE] !== "1") return { skip: `${RELEASE_ON_MERGE} is not 1 on this build, so this merge is built but not released; release it with pnpm release when-quiet` };
  const bucket = env[RELEASE_BUCKET] || HOME_BUCKET;
  const key = env[RELEASE_POINTER] || POINTER_KEY;
  const branch = env[RELEASE_BRANCH] || PERSONAL_BRANCH;
  const commit = String(env.WORKERS_CI_COMMIT_SHA ?? "");
  if (!/^[0-9a-f]{40}$/.test(commit)) return { refuse: `the build names no full commit (${commit || "none"})` };
  if (env.WORKERS_CI_BRANCH !== branch) return { skip: `this build is for ${env.WORKERS_CI_BRANCH || "an unnamed branch"}; a merge to ${branch} releases` };
  if (bucket === HOME_BUCKET && (branch !== PERSONAL_BRANCH || key !== POINTER_KEY)) return { refuse: `${HOME_BUCKET} takes releases only from ${PERSONAL_BRANCH} on ${POINTER_KEY}` };
  return { bucket, key, commit, personal: bucket === HOME_BUCKET };
}

export async function releaseOnMerge({ target, subject, contains, build, open, log }) {
  const id = releaseId(target.commit);
  return open(async (pointers, bucket) => {
    const seen = await pointers.read();
    if (isRepeat(seen.pointer, target.commit)) {
      log(`${id} is already the release on ${target.key}; nothing changed`);
      return { changed: false };
    }
    if (target.personal) {
      if (String(seen.pointer?.label ?? "").endsWith("+local")) throw new Error(`not released: the home runs ${describePointer(seen.pointer)}, saved from a checkout with edits in no commit; release over it from that Mac with pnpm release when-quiet --over-local`);
      const live = await holdsLiveCode(seen.pointer, contains);
      if (!live.ok) throw new Error(`not released: ${live.why.replace("this checkout does not contain", `${id} does not contain`)}`);
    }
    const label = releaseLabel(target.commit, subject, target.personal);
    log(`building ${id} (${label})`);
    const packed = await build({ id, label, commit: target.commit });
    await uploadBundle(bucket, packed);
    const next = releasePointer({ hash: packed.hash, commit: target.commit, label, when: "away" });
    const written = await pointers.write(next, seen);
    log(`${target.key} in ${target.bucket} names ${describePointer(written.pointer)}, replacing ${describePointer(seen.pointer)}; the home takes it once its person has been away a while and no dog is working`);
    return { changed: true, id, hash: packed.hash };
  });
}

async function git(...args) {
  return (await exec("git", args, { cwd: root, maxBuffer: 16 << 20 })).stdout.trim();
}

async function contains(older) {
  try {
    await exec("git", ["merge-base", "--is-ancestor", older, "HEAD"], { cwd: root });
    return true;
  } catch {
    return false;
  }
}

async function buildHere(release) {
  await exec(process.execPath, [join(root, "scripts", "bundle-server.mjs")], { cwd: root, maxBuffer: 64 << 20 });
  const [node, ...build] = windowBuild(root);
  await exec(node, build, { cwd: root, maxBuffer: 64 << 20 });
  return packServer(root, release, { window: true });
}

export async function main(env = process.env, log = (line) => process.stdout.write(`release on merge: ${line}\n`)) {
  const target = buildTarget(env);
  if (target.skip) {
    log(target.skip);
    return 0;
  }
  if (target.refuse) {
    log(`REFUSED ${target.refuse}`);
    return 1;
  }
  if (await git("rev-parse", "--is-shallow-repository") === "true") await git("fetch", "--quiet", "--unshallow", "origin");
  const head = await git("rev-parse", "HEAD");
  if (head !== target.commit) {
    log(`REFUSED the checkout is ${head}, not the build's commit ${target.commit}`);
    return 1;
  }
  try {
    await releaseOnMerge({
      target,
      subject: await git("log", "-1", "--format=%s", target.commit),
      contains,
      build: buildHere,
      open: (use) => withRemoteBucket(target.bucket, (bucket) => use(pointerStore(bucket, target.key), bucket)),
      log,
    });
    return 0;
  } catch (error) {
    log(error.message);
    return 1;
  }
}

if (import.meta.main) {
  main().then((code) => process.exit(code), (error) => {
    process.stderr.write(`release on merge: ${error.message}\n`);
    process.exit(1);
  });
}
