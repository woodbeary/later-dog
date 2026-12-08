import type { SyncRunFolder } from "./computer-runs.ts";

type Action = Parameters<SyncRunFolder>[3];

interface Lane {
  tail: Promise<void>;
  waiting: Map<Action, Promise<void>>;
}

export const LANE_WAIT_MS = 2 * 60_000;

export function laneKey(computerId: string | undefined, botId: string, path: string): string {
  return `${computerId ?? ""}\0${botId}\0${path}`;
}

export function coalesceFolderSyncs(sync: SyncRunFolder, waitMs = LANE_WAIT_MS): SyncRunFolder {
  const lanes = new Map<string, Lane>();
  return (box, botId, scope, action) => {
    const key = laneKey(box.computerId, botId, scope.path);
    const lane = lanes.get(key) ?? { tail: Promise.resolve(), waiting: new Map<Action, Promise<void>>() };
    lanes.set(key, lane);
    const joined = lane.waiting.get(action);
    if (joined) return joined;
    const before = lane.tail;
    let finished = () => {};
    const turn = new Promise<void>((resolve) => { finished = resolve; });
    lane.tail = turn;
    const started = { op: Promise.resolve() };
    const op = (async () => {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([before, new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); timer.unref?.(); })]);
      clearTimeout(timer);
      if (lane.waiting.get(action) === started.op) lane.waiting.delete(action);
      try {
        await sync(box, botId, scope, action);
      } finally {
        finished();
        if (lane.tail === turn && lane.waiting.size === 0 && lanes.get(key) === lane) lanes.delete(key);
      }
    })();
    started.op = op;
    lane.waiting.set(action, op);
    return op;
  };
}
