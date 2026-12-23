import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ActivityKind } from "../../shared/step-words.ts";
import type { WorkState } from "../../shared/work-state.ts";
import { writeFileAtomic } from "../atomic.ts";
import { apnsLiveSender, readApnsKey, type LivePush, type LiveSender } from "./live-status-apns.ts";
import type { PushNote } from "./phone-push.ts";

export const LIVE_STATUS_PATH = "/api/phone/live-status";
export const LIVE_PUSH = "live.push";
export const LIVE_ATTRIBUTES = "LaterDogStatusAttributes";
export const DEVICE_TOKEN = /^[0-9a-f]{32,512}$/i;
export const SETTLE_MS = 5_000;
export const START_AFTER_MS = 8_000;
export const CHANGE_GAP_MS = 3_000;
export const STEP_GAP_MS = 20_000;
export const URGENT_PER_HOUR = 40;
const STALE_AFTER_S = 30 * 60;
const SHOWN_AFTER_END_S = 10 * 60;
const TOKEN_LASTS_MS = 12 * 60 * 60_000;
export const UNANSWERED_START_MS = 8 * 60 * 60_000;
export const UNSENT_START_MS = 60_000;
const MAX_START_TOKENS = 5;
const MAX_ACTIVITY_TOKENS = 40;
const NAME_CHARS = 40;

export type LiveState = "working" | "needsYou" | "done" | "stopped";

export interface LiveStatus {
  state: LiveState;
  step: string;
}

export interface LiveDog {
  id: string;
  name: string;
  hidden?: boolean;
  notifications?: boolean;
  busy?: boolean;
  activity?: string;
  helpersWorking?: number;
  work?: WorkState;
  step?: { kind: ActivityKind } | null;
}

const STEP_LINES: Record<ActivityKind, string> = {
  thinking: "Thinking",
  reading: "Reading",
  writing: "Writing",
  editing: "Making changes",
  running: "Running a command",
  searching: "Searching",
  web: "Looking it up",
  page: "Reading a page",
  screen: "Looking at the screen",
  computer: "Using the computer",
  team: "Checking in with the others",
  working: "Working",
  replying: "Writing back",
};

const WAITING_LINES: Partial<Record<WorkState["kind"], string>> = {
  "waiting-on-dog": "Waiting on a teammate",
  "waiting-for-computer": "Waiting for its computer",
  "waiting-for-files": "Waiting for files",
  retrying: "Trying again",
};

export function liveStatusOf(dog: LiveDog): LiveStatus {
  const done: LiveStatus = { state: "done", step: "Finished" };
  if (dog.hidden || dog.notifications === false) return done;
  const work = dog.work;
  if (work?.kind === "needs-you") return { state: "needsYou", step: "Open later.dog to answer" };
  if (work?.kind === "stopped" && work.cause !== "you") return { state: "stopped", step: "Stopped before it finished" };
  if (work?.kind === "waiting-for-usage") return { state: "stopped", step: "Waiting for more usage" };
  const waiting = work ? WAITING_LINES[work.kind] : undefined;
  if (waiting) return { state: "working", step: waiting };
  if (dog.busy || dog.activity === "working" || (dog.helpersWorking ?? 0) > 0 || work?.kind === "running") {
    return { state: "working", step: dog.step ? STEP_LINES[dog.step.kind] : "Working" };
  }
  return done;
}

const running = (state: LiveState): boolean => state === "working" || state === "needsYou";

export interface LiveReadiness {
  on: boolean;
  ready: boolean;
  why?: "off" | "no-key" | "bad-key";
}

export interface LiveStatusPush {
  observe(dog: LiveDog): void;
  forgetDog(botId: string): void;
  register(input: { kind?: unknown; token?: unknown; botId?: unknown }): boolean;
  unregister(token: unknown): void;
  readiness(): LiveReadiness;
  resume(): void;
  settled(): Promise<void>;
}

interface Saved {
  start: string[];
  activity: { botId: string; token: string; at: number }[];
}

interface Episode {
  name: string;
  since: number;
  want: LiveStatus;
  sent: LiveStatus | null;
  sentAt: number;
  endAt: number;
  urgent: number[];
  cancel: (() => void) | null;
}

export function createLiveStatusPush(options: {
  dataDir: string;
  enabled: () => boolean;
  env: Record<string, string | undefined>;
  dog: (botId: string) => LiveDog | undefined;
  note: PushNote;
  sender?: LiveSender;
  warn?: (message: string) => void;
  now?: () => number;
  later?: (run: () => void, ms: number) => () => void;
}): LiveStatusPush {
  const file = join(options.dataDir, "live-status-push.json");
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const later = options.later ?? ((run: () => void, ms: number) => {
    const timer = setTimeout(run, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  });
  const read = readApnsKey(options.env);
  const sender = options.sender ?? ("key" in read ? apnsLiveSender(read.key, { now }) : null);
  const problem = options.sender || "key" in read ? null : read.problem;
  const episodes = new Map<string, Episode>();
  const inFlight = new Set<Promise<void>>();
  const unanswered = new Map<string, number>();
  let said = false;
  let saved: Saved | null = null;

  const readiness = (): LiveReadiness => {
    if (!options.enabled()) return { on: false, ready: false, why: "off" };
    if (!problem) return { on: true, ready: true };
    if (!said) {
      said = true;
      warn(problem === "no-key"
        ? "[live-status] on, but no Apple push key is set, so nothing is sent"
        : "[live-status] on, but the Apple push key could not be read, so nothing is sent");
    }
    return { on: true, ready: false, why: problem };
  };

  const load = (): Saved => {
    if (saved) return saved;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<Saved>;
      saved = {
        start: (raw.start ?? []).filter((token) => DEVICE_TOKEN.test(token)),
        activity: (raw.activity ?? []).filter((entry) => DEVICE_TOKEN.test(entry.token) && now() - entry.at < TOKEN_LASTS_MS),
      };
    } catch {
      saved = { start: [], activity: [] };
    }
    return saved;
  };

  const write = (next: Saved) => {
    saved = next;
    writeFileAtomic(file, `${JSON.stringify(next)}\n`, { mode: 0o600 });
  };

  const tokensOf = (botId: string) => load().activity.filter((entry) => entry.botId === botId).map((entry) => entry.token);

  const drop = (gone: ReadonlySet<string>) => {
    const { start, activity } = load();
    write({ start: start.filter((token) => !gone.has(token)), activity: activity.filter((entry) => !gone.has(entry.token)) });
  };

  const send = (botId: string, event: "start" | "update" | "end", tokens: string[], push: Omit<LivePush, "token">) => {
    if (!sender || !tokens.length) return;
    const work = Promise.all(tokens.map(async (token) => ({ token, answer: await sender({ ...push, token }) }))).then((results) => {
      const gone = new Set(results.filter((result) => result.answer.gone).map((result) => result.token));
      if (gone.size) drop(gone);
      if (event === "start" && !results.some((result) => result.answer.ok)) unanswered.set(botId, now() - UNANSWERED_START_MS + UNSENT_START_MS);
      const errors = results.flatMap((result) => (result.answer.ok ? [] : [result.answer.reason ?? "refused"]));
      if (errors.length) warn(`[live-status] ${event}: ${errors.join("; ")}`);
      options.note(LIVE_PUSH, {
        botId,
        fields: { event, sent: results.length - errors.length, phones: results.length, priority: push.priority, ...(errors.length ? { error: errors.join("; ").slice(0, 160) } : {}) },
      });
    }).catch((error: unknown) => {
      warn(`[live-status] ${event}: ${error instanceof Error ? error.message : String(error)}`);
    });
    inFlight.add(work);
    void work.finally(() => inFlight.delete(work));
  };

  const stopTimer = (episode: Episode) => {
    episode.cancel?.();
    episode.cancel = null;
  };

  const priorityFor = (episode: Episode, stateChanged: boolean): 5 | 10 => {
    if (!stateChanged) return 5;
    episode.urgent = episode.urgent.filter((at) => now() - at < 60 * 60_000);
    if (episode.urgent.length >= URGENT_PER_HOUR) return 5;
    episode.urgent.push(now());
    return 10;
  };

  const content = (status: LiveStatus) => ({ state: status.state, step: status.step });
  const seconds = () => Math.floor(now() / 1000);

  const dueAt = (botId: string, episode: Episode): number | null => {
    if (!running(episode.want.state)) return episode.endAt;
    if (tokensOf(botId).length) {
      const sent = episode.sent;
      if (!sent) return now();
      if (sent.state !== episode.want.state) return episode.sentAt + CHANGE_GAP_MS;
      return sent.step === episode.want.step ? null : episode.sentAt + STEP_GAP_MS;
    }
    const asked = unanswered.get(botId);
    if (!load().start.length || (asked !== undefined && now() - asked < UNANSWERED_START_MS)) return null;
    return episode.want.state === "needsYou" ? now() : episode.since + START_AFTER_MS;
  };

  const fire = (botId: string, episode: Episode) => {
    const tokens = tokensOf(botId);
    const status = episode.want;
    if (!running(status.state)) {
      episodes.delete(botId);
      send(botId, "end", tokens, {
        priority: 10,
        aps: { timestamp: seconds(), event: "end", "content-state": content(status), "dismissal-date": seconds() + SHOWN_AFTER_END_S },
      });
      if (tokens.length) drop(new Set(tokens));
      return;
    }
    const priority = priorityFor(episode, episode.sent?.state !== status.state);
    const aps = { timestamp: seconds(), "content-state": content(status), "stale-date": seconds() + STALE_AFTER_S };
    episode.sent = status;
    episode.sentAt = now();
    if (tokens.length) {
      send(botId, "update", tokens, { priority, aps: { ...aps, event: "update" } });
      return;
    }
    unanswered.set(botId, now());
    send(botId, "start", load().start, {
      priority: 10,
      aps: { ...aps, event: "start", "attributes-type": LIVE_ATTRIBUTES, attributes: { botId, name: episode.name }, alert: { title: episode.name, body: status.step } },
    });
  };

  const pump = (botId: string) => {
    const episode = episodes.get(botId);
    if (!episode) return;
    stopTimer(episode);
    const due = dueAt(botId, episode);
    if (due === null) return;
    if (due <= now()) {
      fire(botId, episode);
      return;
    }
    episode.cancel = later(() => {
      episode.cancel = null;
      pump(botId);
    }, due - now());
  };

  const finish = (botId: string, status: LiveStatus) => {
    const episode = episodes.get(botId);
    if (!episode) return;
    if (running(episode.want.state)) episode.endAt = now() + SETTLE_MS;
    episode.want = status;
    pump(botId);
  };

  const follow = (dog: LiveDog, status: LiveStatus): Episode => {
    const name = dog.name.slice(0, NAME_CHARS);
    const known = episodes.get(dog.id);
    if (known) {
      known.name = name;
      known.want = status;
      return known;
    }
    const episode: Episode = { name, since: now(), want: status, sent: null, sentAt: 0, endAt: now(), urgent: [], cancel: null };
    episodes.set(dog.id, episode);
    return episode;
  };

  const observe = (dog: LiveDog) => {
    if (!dog.work || !readiness().ready) return;
    const { start, activity } = load();
    if (!start.length && !activity.length) return;
    const status = liveStatusOf(dog);
    if (!running(status.state)) {
      finish(dog.id, status);
      return;
    }
    follow(dog, status);
    pump(dog.id);
  };

  const reconcile = (botId: string) => {
    const dog = options.dog(botId);
    const status = dog ? liveStatusOf(dog) : { state: "done" as const, step: "Finished" };
    if (dog && running(status.state)) {
      follow(dog, status).sent = null;
    } else if (!episodes.has(botId)) {
      follow(dog ?? { id: botId, name: "" }, status).endAt = now() + SETTLE_MS;
    } else {
      finish(botId, status);
      return;
    }
    pump(botId);
  };

  return {
    observe,
    forgetDog(botId) {
      finish(botId, { state: "done", step: "Finished" });
    },
    register({ kind, token, botId }) {
      if (!readiness().ready || typeof token !== "string" || !DEVICE_TOKEN.test(token)) return false;
      const { start, activity } = load();
      if (kind === "start") {
        if (!start.includes(token)) write({ start: [...start, token].slice(-MAX_START_TOKENS), activity });
        return true;
      }
      if (kind !== "activity" || typeof botId !== "string" || !/^[\w-]{1,64}$/.test(botId)) return false;
      unanswered.delete(botId);
      if (activity.some((entry) => entry.token === token && entry.botId === botId)) return true;
      write({ start, activity: [...activity.filter((entry) => entry.token !== token), { botId, token, at: now() }].slice(-MAX_ACTIVITY_TOKENS) });
      reconcile(botId);
      return true;
    },
    unregister(token) {
      if (typeof token === "string") drop(new Set([token]));
    },
    readiness,
    resume() {
      if (!readiness().ready) return;
      for (const botId of new Set(load().activity.map((entry) => entry.botId))) reconcile(botId);
    },
    async settled() {
      while (inFlight.size) await Promise.all(inFlight);
    },
  };
}
