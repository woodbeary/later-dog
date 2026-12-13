import { describePointer, PointerMoved } from "../../../scripts/home-pointer.mjs";
import { gatherChecks, healthKeyHeaders, readHome } from "../../../scripts/home-journal.mjs";
import { rollbackPlan, runningCode } from "../../../scripts/release-rules.mjs";

export const WATCH_CRON = "*/10 * * * *";
export const CHECK_AFTER_MS = 30 * 60_000;
export const TAKE_LIMIT_MS = { away: 48 * 60 * 60_000, now: 48 * 60 * 60_000, "hand-over": 60 * 60_000 };
const WAITS_FOR = { away: "; it waits for you to be away a while with no dog working", now: "; it waits until no dog is working, so it never cuts their work", "hand-over": "" };
export const SETTLED = new Set(["healthy", "put-back", "moved", "not-taken", "before-watching", "restored", "gone"]);

function prefixOf(hash) {
  return hash.slice(0, 16);
}

export function homeReader({ url, key, fetchImpl = fetch }) {
  const home = { origin: new URL(url).origin, headers: healthKeyHeaders(key) };
  return {
    async health() {
      try {
        const running = runningCode(JSON.parse(await readHome(home, "/api/health", new URLSearchParams(), fetchImpl)));
        return running.pid === null ? null : running;
      } catch {
        return null;
      }
    },
    async checks({ since, until, now }) {
      const query = new URLSearchParams(until ? { until } : {});
      const { report, complete } = await gatherChecks(home, { since, now, query, fetchImpl });
      return { failed: report.filter((check) => check.status === "fail").map((check) => check.name), complete };
    },
  };
}

function iso(ms) {
  return new Date(ms).toISOString();
}

async function putBack(watch, { pointers, now, name }, reason) {
  const seen = await pointers.read();
  if (seen.pointer?.hash !== watch.hash) {
    return { watch: { ...watch, state: "moved", endedAt: iso(now) }, tell: { subject: `${watch.id ?? "a release"} was not put back`, text: `${reason}, but the pointer already names ${describePointer(seen.pointer)}, so nothing was changed.` } };
  }
  try {
    const plan = rollbackPlan(seen.pointer);
    if (plan.remove) {
      await pointers.remove(seen);
      return { watch: { ...watch, state: "put-back", endedAt: iso(now), restoredHash: null, reason }, tell: { subject: `${watch.id} was taken back`, text: `${reason}. The pointer is removed: ${name} keeps what it runs until it restarts, then runs its image's server.` } };
    }
    const restored = (await pointers.kept(plan.restore)) ?? plan.restore;
    await pointers.write(restored, seen, { replaces: restored.replaces });
    return { watch: { ...watch, state: "put-back", endedAt: iso(now), restoredHash: restored.hash, reason }, tell: { subject: `${watch.id} was taken back`, text: `${reason}. The pointer names ${describePointer(restored)} again, which ${name} takes the same way it took the release.` } };
  } catch (error) {
    if (error instanceof PointerMoved) return { watch: { ...watch, state: "moved", endedAt: iso(now) }, tell: { subject: `${watch.id} was not put back`, text: `${reason}, but ${error.message}.` } };
    return { watch: { ...watch, state: "stuck", reason: `${reason}; putting it back failed: ${error.message}` }, tell: { subject: `${watch.id} could not be taken back`, text: `${reason}. Putting the pointer back failed: ${error.message}. Take it back with pnpm release rollback.` } };
  }
}

export async function watchStep(watch, deps) {
  const { pointers, home, now, installedAt, name } = deps;
  const { pointer } = await pointers.read();
  if (!pointer) return watch && !SETTLED.has(watch.state) ? { watch: { ...watch, state: "gone", endedAt: iso(now) } } : { watch };
  if (!watch || watch.hash !== pointer.hash) {
    if (watch?.restoredHash && watch.restoredHash === pointer.hash) return { watch: { ...watch, state: "restored" } };
    const base = { hash: pointer.hash, id: pointer.id ?? pointer.label ?? prefixOf(pointer.hash), when: Object.hasOwn(TAKE_LIMIT_MS, pointer.when ?? "") ? pointer.when : "now", writtenAt: pointer.at };
    if (!pointer.at || Date.parse(pointer.at) < installedAt) return { watch: { ...base, state: "before-watching" } };
    const before = await home.health();
    if (before?.bundlePrefix === prefixOf(pointer.hash)) return { watch: { ...base, state: "checking", runningSince: iso(now) } };
    return { watch: { ...base, state: "waiting", before } };
  }
  if (SETTLED.has(watch.state) || watch.state === "stuck") return { watch };
  const seen = await home.health();
  if (watch.state === "waiting") {
    if (seen?.refused?.includes(prefixOf(watch.hash))) return putBack(watch, deps, `${name} refused ${watch.id}: its server stopped before it first answered, and ${name} went on with the server it ran before`);
    if (seen?.bundlePrefix === prefixOf(watch.hash)) return { watch: { ...watch, state: "checking", runningSince: iso(now) } };
    if (now - Date.parse(watch.writtenAt) > TAKE_LIMIT_MS[watch.when]) {
      return { watch: { ...watch, state: "not-taken", endedAt: iso(now) }, tell: { subject: `${watch.id} is not running yet`, text: `${name} has not taken ${watch.id} ${Math.round(TAKE_LIMIT_MS[watch.when] / 3_600_000)} h after it was released${WAITS_FOR[watch.when] ?? ""}. Nothing was changed; pnpm release status shows when it runs.` } };
    }
    return { watch };
  }
  if (seen && seen.bundlePrefix !== prefixOf(watch.hash)) {
    return putBack(watch, deps, `${name} stopped running ${watch.id} ${Math.round((now - Date.parse(watch.runningSince)) / 60_000)} min after it started (it now runs ${seen.bundlePrefix ? `bundle ${seen.bundlePrefix}` : "its image's server"})`);
  }
  if (!seen || now - Date.parse(watch.runningSince) < CHECK_AFTER_MS) return { watch };
  const span = now - Date.parse(watch.runningSince);
  const after = await home.checks({ since: watch.runningSince, now });
  const before = await home.checks({ since: iso(Date.parse(watch.writtenAt) - span), until: watch.writtenAt, now: Date.parse(watch.writtenAt) });
  const caused = after.failed.filter((check) => !before.failed.includes(check));
  if (caused.length) return putBack(watch, deps, `${watch.id} ran ${Math.round(span / 60_000)} min and its checks failed where the release before passed: ${caused.join(", ")}`);
  const already = after.failed.length ? `; ${after.failed.join(", ")} failed before it too, so they are not its doing` : "";
  return { watch: { ...watch, state: "healthy", endedAt: iso(now) }, tell: { subject: `${watch.id} runs and its checks pass`, text: `${name} has run ${watch.id} for ${Math.round(span / 60_000)} min and the release brought no failing check${already}. To take it back: pnpm release rollback.` } };
}
