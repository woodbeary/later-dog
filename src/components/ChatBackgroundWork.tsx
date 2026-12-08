import { useEffect, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import type { CloudTaskSummary } from "../../shared/cloud-task";
import { helperNoteLine } from "../../shared/native-run-selectors";
import { api } from "@/lib/api";
import { backgroundWorkGoing, backgroundWorkRows, type BackgroundRow, type BackgroundStatus } from "@/lib/background-work";
import { dogCloudTasks, refreshCloudTask, stopCloudTask } from "@/lib/cloud-tasks";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { loadNativeRuns, useNativeRuns } from "@/lib/native-runs-state";
import { openWorkPanel } from "@/lib/work-panel";
import type { LocaleKey } from "@/locales";
import type { Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/store-selectors";

export interface ChatBackground {
  rows: readonly BackgroundRow[];
  now: number;
  going: number;
  open(row: BackgroundRow): void;
  stop(row: BackgroundRow): Promise<void>;
}

const JOBS_POLL_MS = 30_000;

const STATUS_WORDS: Record<BackgroundStatus, LocaleKey> = {
  running: "backgroundWork.running",
  waiting: "backgroundWork.waiting",
  needsYou: "backgroundWork.needsYou",
  finished: "backgroundWork.finished",
};

const KIND_WORDS: Record<BackgroundRow["kind"], LocaleKey> = {
  helper: "backgroundWork.kind.helper",
  task: "backgroundWork.kind.task",
  job: "backgroundWork.kind.job",
  computer: "backgroundWork.kind.computer",
  teammate: "backgroundWork.kind.teammate",
};

function useChatJobs(botId: string, threadId: string, enabled: boolean): [CloudTaskSummary[], number, () => void] {
  const [jobs, setJobs] = useState<CloudTaskSummary[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!enabled) { setJobs([]); return; }
    let live = true;
    const load = () => {
      setNow(Date.now());
      void dogCloudTasks(botId).then((all) => { if (live) setJobs(all.filter((job) => job.conversationId === threadId)); }, () => undefined);
    };
    load();
    const timer = setInterval(load, JOBS_POLL_MS);
    return () => { live = false; clearInterval(timer); };
  }, [botId, threadId, enabled, tick]);
  return [jobs, now, () => setTick((value) => value + 1)];
}

export function useChatBackgroundWork(bot: Pick<Bot, "id" | "threadId" | "tasks" | "waitingOn" | "work">, threadId: string, enabled: boolean): ChatBackground {
  const dispatch = useStoreDispatch();
  const runs = useNativeRuns(enabled ? threadId : null);
  const [jobs, now, refreshJobs] = useChatJobs(bot.id, threadId, enabled);
  const rows = useMemo(() => backgroundWorkRows({
    botId: bot.id,
    threadId,
    botThreadId: bot.threadId,
    waitingOn: bot.waitingOn,
    work: bot.work,
    tasks: bot.tasks,
    runs,
    jobs,
    now,
  }), [bot.id, bot.threadId, bot.waitingOn, bot.work, bot.tasks, threadId, runs, jobs, now]);
  return {
    rows,
    now,
    going: backgroundWorkGoing(rows),
    open: (row) => {
      const to = row.open;
      if (!to) return;
      if (to.to === "work") openWorkPanel({ kind: "work", threadId: to.threadId, runId: to.runId });
      else if (to.to === "task") dispatch({ type: "openTask", botId: to.botId, threadId: to.threadId });
      else if (to.to === "dog") dispatch({ type: "select", id: to.botId });
      else dispatch({ type: "openCloudTask", jobId: to.jobId });
    },
    stop: async (row) => {
      const stop = row.stop;
      if (!stop) return;
      if (stop.kind === "job") {
        await stopCloudTask(stop.jobId);
        await refreshCloudTask(stop.jobId).catch(() => undefined);
        refreshJobs();
        return;
      }
      await api(`/api/threads/${encodeURIComponent(stop.threadId)}/runs/${encodeURIComponent(stop.runId)}/actors/${encodeURIComponent(stop.actorId)}/stop`, { method: "POST" });
      await loadNativeRuns(stop.threadId, { refresh: true });
    },
  };
}

function rowTitle(row: BackgroundRow): string {
  if (row.count !== undefined) return t(row.kind === "computer" ? "backgroundWork.computerJobs" : "backgroundWork.helpers", { count: row.count });
  return row.title || t(KIND_WORDS[row.kind]);
}

export function rowDetail(row: BackgroundRow, now: number): string {
  const going = row.status === "running" || row.status === "waiting";
  return (going && helperNoteLine(row.note, now)) || `${t(KIND_WORDS[row.kind])} · ${t(STATUS_WORDS[row.status])}`;
}

export function BackgroundWorkRow({ row, now, onOpen, onStop }: { row: BackgroundRow; now: number; onOpen: (row: BackgroundRow) => void; onStop: (row: BackgroundRow) => Promise<void> }) {
  const [stop, setStop] = useState<"idle" | "stopping" | "failed">("idle");
  const going = row.status === "running" || row.status === "waiting";
  const detail = rowDetail(row, now);
  const body = (
    <>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-[13px] text-ink">{rowTitle(row)}</span>
        <span data-background-note={going && row.note ? "" : undefined} title={detail} className={cn("truncate text-[11px]", row.status === "needsYou" ? "text-warning" : "text-ink-secondary")}>
          {detail}
        </span>
      </span>
      {row.status === "running" && <Loader2 size={12} aria-hidden="true" className="shrink-0 animate-spin text-ink-tertiary" />}
    </>
  );
  return (
    <li data-background-row={row.kind} data-status={row.status} className="flex items-center gap-1">
      {row.open ? (
        <button type="button" onClick={() => onOpen(row)} className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-raised-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
          {body}
        </button>
      ) : (
        <span className="flex min-w-0 flex-1 items-center gap-2 px-1.5 py-1">{body}</span>
      )}
      {row.stop && going && (
        <button
          type="button"
          data-background-stop
          disabled={stop === "stopping"}
          title={stop === "failed" ? t("backgroundWork.stopFailed") : undefined}
          onClick={() => {
            setStop("stopping");
            void onStop(row).then(() => setStop("idle"), () => setStop("failed"));
          }}
          className={cn("shrink-0 rounded-md border border-hairline/60 px-2 py-0.5 text-[11px] hover:bg-control disabled:opacity-50", stop === "failed" ? "text-warning" : "text-ink-secondary")}
        >
          {stop === "stopping" ? t("backgroundWork.stopping") : t("backgroundWork.stop")}
        </button>
      )}
    </li>
  );
}

export function ChatBackgroundWork({ background, divided }: { background: ChatBackground; divided: boolean }) {
  if (!background.rows.length) return null;
  return (
    <section data-chat-background aria-label={t("backgroundWork.title")} className={cn("flex flex-col gap-1.5 px-2 pb-2 pt-3", divided && "border-t border-hairline/40")}>
      <p className="px-1.5 text-[12px] font-medium text-ink-secondary">{t("backgroundWork.title")}</p>
      <ul className="flex max-h-[220px] flex-col overflow-y-auto">
        {background.rows.map((row) => <BackgroundWorkRow key={row.id} row={row} now={background.now} onOpen={background.open} onStop={background.stop} />)}
      </ul>
    </section>
  );
}
