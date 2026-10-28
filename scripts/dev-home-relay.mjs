import { readSession } from "./dev-home-proxy.mjs";

const MIRROR_SYNC_MS = 30_000;
const INBOX_WAIT_S = 25;
const INBOX_TIMEOUT_MS = 45_000;
const RETRY_MS = [1000, 3000, 10_000];
const FLUSH_MS = 150;
const HEARTBEAT_MS = 30_000;
const IDLE_CHECK_MS = 500;
const TURN_LIMIT_MS = 6 * 60 * 60_000;
const BATCH = 400;
const SKIPPED = new Set(["session.started", "session.model-variants", "session.exited", "turn.started", "turn.completed", "cap.exhausted"]);

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function jsonAsker(base, { token, origin, fetchImpl = fetch } = {}) {
  return async (method, path, body, { timeoutMs = 30_000 } = {}) => {
    const response = await fetchImpl(`${base}${path}`, {
      method,
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        accept: "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(origin ? { origin } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const parsed = await response.json().catch(() => null);
    if (!response.ok) throw Object.assign(new Error(parsed?.error ?? `${method} ${path} answered ${response.status}`), { status: response.status });
    return parsed;
  };
}

export function mirrorProfile(bot) {
  return {
    name: String(bot.name ?? "").trim().slice(0, 80) || "Mac dog",
    ...(typeof bot.title === "string" ? { title: bot.title.slice(0, 200) } : {}),
    ...(typeof bot.description === "string" ? { description: bot.description.slice(0, 4000) } : {}),
    ...(typeof bot.color === "string" && bot.color.length <= 32 ? { color: bot.color } : {}),
  };
}

export async function syncMirrors({ home, local }) {
  const { bots } = await local("GET", "/api/bots");
  const mirrors = new Map();
  for (const bot of bots ?? []) {
    if (typeof bot?.id !== "string" || typeof bot.threadId !== "string") continue;
    const { botId } = await home("PUT", `/api/mac-relay/mirrors/${bot.id}`, mirrorProfile(bot));
    mirrors.set(botId, { id: bot.id, threadId: bot.threadId });
  }
  return mirrors;
}

export function forwardable(event) {
  if (!event || typeof event.type !== "string" || SKIPPED.has(event.type)) return false;
  return !(event.type === "item.completed" && event.itemType === "assistant_image");
}

export function sseFrames() {
  let pending = "";
  return (chunk) => {
    pending += chunk;
    const frames = [];
    let end;
    while ((end = pending.indexOf("\n\n")) !== -1) {
      const block = pending.slice(0, end);
      pending = pending.slice(end + 2);
      const data = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
      if (!data) continue;
      try {
        frames.push(JSON.parse(data));
      } catch {}
    }
    return frames;
  };
}

export function createEventHub() {
  const watchers = new Map();
  return {
    watch(threadId, listener) {
      const set = watchers.get(threadId) ?? new Set();
      set.add(listener);
      watchers.set(threadId, set);
      return () => {
        set.delete(listener);
        if (set.size === 0) watchers.delete(threadId);
      };
    },
    deliver(frame) {
      if (frame?.kind !== "runtime" || typeof frame.event?.threadId !== "string") return;
      for (const listener of watchers.get(frame.event.threadId) ?? []) listener(frame.event);
    },
  };
}

export async function followLocalEvents({ base, origin, hub, signal, fetchImpl = fetch, sleep = pause, log = () => {} }) {
  let failures = 0;
  while (!signal?.aborted) {
    try {
      const response = await fetchImpl(`${base}/api/events?screens=off`, { headers: { accept: "text/event-stream", origin }, signal });
      if (!response.ok || !response.body) throw new Error(`the local event stream answered ${response.status}`);
      failures = 0;
      const split = sseFrames();
      const decoder = new TextDecoder();
      for await (const chunk of response.body) for (const frame of split(decoder.decode(chunk, { stream: true }))) hub.deliver(frame);
    } catch (error) {
      if (signal?.aborted) return;
      log(`local events: ${error?.message ?? error}`);
    }
    await sleep(RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]);
  }
}

export async function relayTurn({ home, local, hub, bot, job, log = () => {}, sleep = pause, now = Date.now }) {
  const outbox = [];
  let started = false;
  let ended = false;
  let lastText = "";
  let homeGone = false;
  const unwatch = hub.watch(bot.threadId, (event) => {
    if (event.type === "turn.started") started = true;
    if (event.type === "turn.completed" && started) ended = true;
    if (event.type === "item.completed" && event.itemType === "assistant_text" && typeof event.text === "string") lastText = event.text;
    if (forwardable(event)) outbox.push(event);
  });
  const flush = async (heartbeat) => {
    if (homeGone || (outbox.length === 0 && !heartbeat)) return;
    try {
      await home("POST", `/api/mac-relay/jobs/${job.id}/events`, { events: outbox.splice(0, BATCH) });
    } catch (error) {
      if (error?.status === 404) homeGone = true;
      else log(`job ${job.id}: could not pass steps to the home yet: ${error?.message ?? error}`);
    }
  };
  log(`running job ${job.id} on ${bot.id}`);
  const deadline = now() + TURN_LIMIT_MS;
  let lastFlush = now();
  let lastIdleCheck = 0;
  try {
    await local("POST", `/api/bots/${bot.id}/messages`, { text: job.text, threadId: bot.threadId });
    while (!homeGone && now() < deadline) {
      await sleep(FLUSH_MS);
      const heartbeat = now() - lastFlush >= HEARTBEAT_MS;
      if (outbox.length > 0 || heartbeat) {
        await flush(heartbeat);
        lastFlush = now();
      }
      if (!ended || now() - lastIdleCheck < IDLE_CHECK_MS) continue;
      lastIdleCheck = now();
      const { bots } = await local("GET", "/api/bots");
      if (bots?.find((candidate) => candidate.id === bot.id)?.busy) continue;
      await sleep(FLUSH_MS);
      while (outbox.length > 0 && !homeGone) await flush(false);
      break;
    }
    if (homeGone) return log(`job ${job.id}: the home no longer waits for it`);
    if (now() >= deadline) throw new Error("this Mac's dog was still working after six hours");
    await home("POST", `/api/mac-relay/jobs/${job.id}/result`, lastText ? { text: lastText.slice(0, 200_000) } : {});
    log(`job ${job.id} done`);
  } catch (error) {
    await home("POST", `/api/mac-relay/jobs/${job.id}/fail`, { message: String(error?.message ?? error).slice(0, 2000) }).catch(() => {});
    log(`job ${job.id} failed: ${error?.message ?? error}`);
  } finally {
    unwatch();
  }
}

export async function applyControl({ local, bot, item }) {
  if (item.kind === "stop") return local("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  if (item.kind === "steer") return local("POST", `/api/bots/${bot.id}/messages`, { text: item.text, threadId: bot.threadId });
  if (item.kind === "answer") {
    const { behavior, message, always } = item.answer;
    return local("POST", `/api/threads/${bot.threadId}/respond`, { requestId: item.requestId, behavior, ...(message === undefined ? {} : { message }), ...(always === undefined ? {} : { always }) });
  }
}

export function createRelay({ home, local, hub, log = () => {}, sleep = pause }) {
  let mirrors = new Map();
  const running = new Map();
  return {
    mirrors: () => mirrors,
    async sync() {
      mirrors = await syncMirrors({ home, local });
      return mirrors;
    },
    async poll(waitSeconds = 0) {
      if (mirrors.size === 0) return 0;
      const ids = [...mirrors.keys()].join(",");
      const { items } = await home("GET", `/api/mac-relay/inbox?bots=${ids}&wait=${waitSeconds}`, undefined, { timeoutMs: INBOX_TIMEOUT_MS });
      let started = 0;
      for (const item of items ?? []) {
        const homeBotId = item.kind === "turn" ? item.job.botId : item.botId;
        const bot = mirrors.get(homeBotId);
        if (!bot) continue;
        if (item.kind === "turn") {
          started += 1;
          const turn = relayTurn({ home, local, hub, bot, job: item.job, log, sleep }).finally(() => running.delete(item.job.id));
          running.set(item.job.id, turn);
          continue;
        }
        await applyControl({ local, bot, item }).catch((error) => log(`${item.kind} for ${bot.id} failed: ${error?.message ?? error}`));
      }
      return started;
    },
    idle: () => Promise.all(running.values()),
  };
}

export async function runRelayLoop({ home, local, localBase, origin, log = () => {}, sleep = pause, signal, fetchImpl = fetch }) {
  const hub = createEventHub();
  const following = followLocalEvents({ base: localBase, origin, hub, signal, fetchImpl, sleep, log });
  const relay = createRelay({ home, local, hub, log, sleep });
  let syncedAt = 0;
  let failures = 0;
  while (!signal?.aborted) {
    try {
      if (Date.now() - syncedAt >= MIRROR_SYNC_MS) {
        await relay.sync();
        syncedAt = Date.now();
      }
      if (relay.mirrors().size === 0) await sleep(MIRROR_SYNC_MS);
      else await relay.poll(INBOX_WAIT_S);
      failures = 0;
    } catch (error) {
      log(`waiting: ${error?.message ?? error}`);
      await sleep(RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]);
    }
  }
  await relay.idle();
  await following;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const session = process.argv[2] ?? process.env.LATERDOG_DEV_HOME_SESSION ?? `${process.env.HOME}/.laterdog-dev-tools/my-home.session.json`;
  const localUrl = process.argv[3] ?? process.env.LATERDOG_DEV_LOCAL_URL ?? "http://127.0.0.1:18999";
  const saved = readSession(session);
  const home = jsonAsker(saved.url.origin, { token: saved.token });
  const local = jsonAsker(localUrl, { origin: localUrl });
  const stop = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => stop.abort());
  runRelayLoop({ home, local, localBase: localUrl, origin: localUrl, signal: stop.signal, log: (line) => console.log(`dev-home-relay | ${line}`) })
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(`dev-home-relay: ${error.message}`);
      process.exit(1);
    });
}
