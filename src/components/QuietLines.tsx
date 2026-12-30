import { createContext, memo, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, Timer, TriangleAlert } from "lucide-react";
import { formatTime, openNotificationTarget, type AppState, type Message } from "@/state/store";
import { useDogsApartFromMessages, useRoomsApartFromMessages, useStoreDispatch } from "@/state/store-selectors";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { currentDogName, freshenDogName } from "@/lib/dog-refs";
import { openExchange } from "@/lib/exchange-view";
import { exchangeSummary, exchangeWording, failedExchange, foldedPreview, sentExchange, singleExchange, type ExchangeItem, type ExchangeRow, type ExchangeState } from "@/lib/quiet-lines";
import { BotAvatar } from "./Avatar";
import { TurnResultsBlock } from "./TurnResultsBlock";
import type { WireExchange } from "../../shared/room-exchange";

export const ExchangeThreadContext = createContext<{ thread: readonly Message[]; working: boolean } | null>(null);

const stateWords = {
  Queued: "chat.exchange.state.queued",
  Working: "chat.exchange.state.working",
  "Wrote while working": "chat.exchange.state.wroteMidway",
  Done: "chat.exchange.state.done",
  "Needs you": "chat.exchange.state.needsYou",
  Failed: "chat.exchange.state.failed",
  Stopped: "chat.exchange.state.stopped",
} as const satisfies Record<ExchangeState, string>;

const endWords: Partial<Record<NonNullable<WireExchange["endedBy"]>, "chat.exchange.ended.person" | "chat.exchange.ended.restart" | "chat.exchange.ended.time">> = {
  person: "chat.exchange.ended.person",
  restart: "chat.exchange.ended.restart",
  idle: "chat.exchange.ended.time",
  timeout: "chat.exchange.ended.time",
  ceiling: "chat.exchange.ended.time",
  capped: "chat.exchange.ended.time",
  limit: "chat.exchange.ended.time",
};

export function ExchangeDetails({ record, id }: { record: WireExchange; id: string }) {
  const ended = record.endedBy ? endWords[record.endedBy] : undefined;
  return (
    <div id={id} data-exchange-details="" className="w-full min-w-0 max-w-[560px] space-y-1.5 rounded-xl border border-hairline/50 bg-panel/50 p-2 text-[12px] text-ink-secondary">
      <div className="text-ink-tertiary">
        {record.from ? t("chat.exchange.asked", { from: record.from, to: record.to }) : record.to}
        {" · "}
        {record.owner.person ? t("chat.exchange.ownerPerson", { dog: record.owner.dog }) : t("chat.exchange.ownerDog", { dog: record.owner.dog })}
      </div>
      <div>
        <div className="font-medium text-ink">{t("chat.exchange.request")}</div>
        <p data-exchange-request="" className="whitespace-pre-wrap break-words">{record.request}</p>
      </div>
      <div>
        <div className="font-medium text-ink">{t("chat.exchange.reply")}</div>
        {record.reply
          ? <p data-exchange-reply="" className="whitespace-pre-wrap break-words">{record.reply}</p>
          : <p className="text-ink-tertiary">{t("chat.exchange.noReply")}</p>}
      </div>
      {record.waitingOn?.length ? <div data-exchange-waiting="">{t("chat.exchange.waitingOn", { names: record.waitingOn.join(", ") })}</div> : null}
      {ended && <div data-exchange-ended="">{t(ended)}</div>}
      {record.status === "completed" && <TurnResultsBlock results={record.results} />}
    </div>
  );
}

export const QUIET_FACE_SIZE = 14;

export function QuietLine({
  children,
  onClick,
  title,
  label,
  className,
  after,
  kind,
  expanded,
  controls,
}: {
  children: ReactNode;
  onClick?: () => void;
  title?: string;
  label?: string;
  className?: string;
  after?: ReactNode;
  kind?: string;
  expanded?: boolean;
  controls?: string;
}) {
  const body = "flex max-w-full items-center justify-center gap-1.5 rounded-md px-1.5 py-0.5 text-[13px] leading-[18px] text-ink-secondary";
  return (
    <div data-quiet-line={kind ?? ""} className={after ? "grid w-full grid-cols-[1fr_minmax(0,auto)_1fr] items-center gap-x-1" : "flex w-full flex-wrap items-center justify-center gap-x-1"}>
      {after && <span aria-hidden="true" />}
      {onClick ? (
        <button
          type="button"
          onClick={onClick}
          title={title}
          aria-label={label}
          aria-expanded={expanded}
          aria-controls={controls}
          className={cn(body, "transition-colors duration-(--motion-micro) hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus motion-reduce:transition-none", className)}
        >
          {children}
        </button>
      ) : (
        <div title={title} className={cn(body, className)}>{children}</div>
      )}
      {after && <span data-quiet-after="" className="flex min-w-0 items-center justify-self-start">{after}</span>}
    </div>
  );
}

function FoldedLine({ kind, dog, label, forceOpen = false, children }: { kind: string; dog?: Parameters<typeof BotAvatar>[0]["bot"]; label: string; forceOpen?: boolean; children: ReactNode }) {
  const [opened, setOpen] = useState(forceOpen);
  useEffect(() => { if (forceOpen) setOpen(true); }, [forceOpen]);
  const open = forceOpen || opened;
  const bodyId = useId();
  return (
    <div className="flex w-full flex-col gap-1">
      <QuietLine onClick={() => setOpen(!open)} expanded={open} controls={bodyId} kind={kind}>
        {dog && <BotAvatar bot={dog} state="idle" size={16} animated={false} />}
        <span className="min-w-0 truncate">{label}</span>
        <ChevronRight size={14} className={cn("shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-90")} />
      </QuietLine>
      {open && <div id={bodyId}>{children}</div>}
    </div>
  );
}

export function useQuietRuns(focusedId: string | null) {
  const opened = useRef(new Set<string>());
  const used = useRef(new Set<string>());
  const [, setToggles] = useState(0);
  useEffect(() => {
    if (focusedId) opened.current.add(focusedId);
  }, [focusedId]);
  const isOpen = (rows: readonly Message[]) => {
    const open = rows.some((row) => row.id === focusedId || opened.current.has(row.id));
    if (open) for (const row of rows) opened.current.add(row.id);
    return open;
  };
  const toggle = (rows: readonly Message[]) => {
    const open = isOpen(rows);
    for (const row of rows) {
      if (open) opened.current.delete(row.id);
      else opened.current.add(row.id);
    }
    setToggles((count) => count + 1);
  };
  const watch = (id: string) => {
    const mark = () => {
      used.current.add(id);
    };
    return {
      onMouseDownCapture: mark,
      onMouseOverCapture: (event: { buttons: number }) => {
        if (event.buttons) mark();
      },
      onFocusCapture: mark,
      onClickCapture: mark,
    };
  };
  return { used: used.current, isOpen, toggle, watch };
}

export function QuietRunLine({ count, open, onToggle }: { count: number; open: boolean; onToggle: () => void }) {
  return (
    <QuietLine kind="run" onClick={onToggle} expanded={open}>
      <span>{t("chat.quietRun", { count })}</span>
      <ChevronRight size={12} aria-hidden="true" className={cn("shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-90")} />
    </QuietLine>
  );
}

export function FyiLine({ message }: { message: Message }) {
  const { bots } = useNamedOwners();
  const from = message.from!;
  const fyi = message.fyi!;
  const dog = bots.find((candidate) => candidate.id === from.botId) ?? { name: from.name, color: from.color };
  return (
    <div data-fyi-row="">
      <FoldedLine kind="fyi" dog={dog} label={t(fyi.to ? "chat.fyi.to" : "chat.fyi.from", { name: fyi.to ?? from.name })}>
        <p className="mx-auto w-fit max-w-[min(42rem,78%)] whitespace-pre-wrap break-words rounded-xl border border-hairline/40 bg-panel px-3 py-1.5 text-[13px] text-ink-secondary">{fyi.text}</p>
      </FoldedLine>
    </div>
  );
}

export function AnswerLine({ message, forceOpen, children }: { message: Message; forceOpen?: boolean; children: ReactNode }) {
  const { bots } = useNamedOwners();
  const names = message.answeringDogs!;
  return (
    <FoldedLine kind="answer" forceOpen={forceOpen} dog={bots.find((candidate) => candidate.name === names[0])} label={t("chat.dogAnswer.to", { name: names.join(", ") })}>
      {children}
    </FoldedLine>
  );
}

export function PlainNoteLine({ message }: { message: Message }) {
  const state = useNamedOwners();
  const tool = message.tool;
  if (!tool) return null;
  const bot = state.bots.find((candidate) => candidate.id === message.threadRef?.botId);
  return <QuietLine kind="note">{freshenDogName(tool.name, bot)}</QuietLine>;
}

const failureClass = "flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-full bg-control/70 px-2 text-[12px] leading-4 text-danger transition-colors hover:bg-raised hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";

type NamedOwners = Pick<AppState, "bots" | "groups">;

function useNamedOwners(): NamedOwners {
  const bots = useDogsApartFromMessages();
  const groups = useRoomsApartFromMessages();
  return useMemo(() => ({ bots, groups }), [bots, groups]);
}

function destinationTitle(row: ExchangeRow, state: NamedOwners): string | undefined {
  const target = row.target;
  if (target.kind === "group") return state.groups.find(group => group.id === target.groupId)?.name;
  return currentDogName(state.bots, target.botId, row.withName);
}

function FailureResult({ row }: { row: ExchangeRow }) {
  const dispatch = useStoreDispatch();
  const state = useNamedOwners();
  const bot = state.bots.find(candidate => candidate.id === row.withBotId);
  const label = freshenDogName(row.message.tool!.name, bot, row.withName, { leading: true });
  const target = row.target;
  const group = target.kind === "group" ? state.groups.find(candidate => candidate.id === target.groupId) : undefined;
  const title = destinationTitle(row, state);
  const open = () => {
    if (target.kind === "dog") openNotificationTarget(dispatch, target, state);
    else if (!group || group.dm) openExchange(target.groupId);
    else dispatch({ type: "select", id: target.groupId });
  };
  return <button type="button" onClick={open} className={failureClass} title={title}>
    <TriangleAlert size={13} aria-hidden="true" className="shrink-0" />
    <span className="min-w-0 truncate font-medium">{label}</span>
    <ChevronRight size={12} aria-hidden="true" className="shrink-0" />
  </button>;
}

function FailedResultsLine({ item, forceOpen }: { item: ExchangeItem; forceOpen: boolean }) {
  const state = useNamedOwners();
  const [open, setOpen] = useState(forceOpen);
  const expanded = forceOpen || open;
  const details = useId();
  useEffect(() => { if (forceOpen) setOpen(true); }, [forceOpen]);
  const first = item.rows[0]!;
  const bot = state.bots.find(candidate => candidate.id === first.withBotId);
  const caption = freshenDogName(first.message.tool!.name, bot, first.withName, { leading: true });
  if (item.rows.length === 1) return <div data-failed-results="" className="flex justify-start"><FailureResult row={first} /></div>;
  return <div data-failed-results="" className="flex min-w-0 flex-col items-start gap-1.5">
    <button type="button" className={failureClass} aria-expanded={expanded} aria-controls={details} onClick={() => setOpen(value => !value)}>
      <TriangleAlert size={13} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 truncate font-medium">{caption}</span>
      <span className="shrink-0 tabular-nums">· {item.rows.length}</span>
      <ChevronRight size={12} aria-hidden="true" className={cn("shrink-0 transition-transform motion-reduce:transition-none", expanded && "rotate-90")} />
    </button>
    <div id={details} hidden={!expanded} className="w-full min-w-0 max-w-[560px]">
      {expanded && <ul className="space-y-2 rounded-xl border border-hairline/50 bg-panel/50 p-2">{item.rows.map(row => <li key={row.message.id} data-mid={row.message.id}><div>
        <FailureResult row={row} />
        <div className="mt-1 flex gap-1.5 px-2 text-[11px] text-ink-tertiary"><time dateTime={new Date(row.message.at).toISOString()}>{formatTime(row.message.at)}</time><span className="truncate">{destinationTitle(row, state)}</span></div>
        {typeof row.message.tool?.output === "string" && <p className="mt-1 whitespace-pre-wrap break-words px-2 text-[12px] text-ink-secondary">{row.message.tool.output}</p>}
      </div></li>)}</ul>}
    </div>
  </div>;
}

function SentMessagesLine({ item, forceOpen }: { item: ExchangeItem; forceOpen: boolean }) {
  const state = useNamedOwners();
  const [open, setOpen] = useState(forceOpen);
  const expanded = forceOpen || open;
  const details = useId();
  useEffect(() => { if (forceOpen) setOpen(true); }, [forceOpen]);
  const first = item.rows[0]!;
  const bot = state.bots.find(candidate => candidate.id === item.withBotId);
  const name = currentDogName(state.bots, item.withBotId, first.withName);
  return <div data-sent-messages="" className="flex min-w-0 flex-col items-center gap-1.5">
    <QuietLine onClick={() => setOpen(value => !value)} expanded={expanded} controls={details}>
      <span>{t("chat.exchange.messaged")}</span>
      <BotAvatar bot={bot ?? { name, color: first.withColor }} state="happy" size={QUIET_FACE_SIZE} animated={false} />
      <span className="min-w-0 truncate">{name}</span>
      <span className="shrink-0 tabular-nums">· {item.rows.length}</span>
      <ChevronRight size={12} aria-hidden="true" className={cn("shrink-0 transition-transform motion-reduce:transition-none", expanded && "rotate-90")} />
    </QuietLine>
    <div id={details} hidden={!expanded} className="w-full min-w-0 max-w-[560px]">
      {expanded && <ul className="space-y-1.5 rounded-xl border border-hairline/50 bg-panel/50 p-2">{item.rows.map(row => <li key={row.message.id} data-mid={row.message.id}><div>
        <ExchangeLine item={singleExchange(row.message)!} />
        <div className="text-center text-[11px] text-ink-tertiary">{destinationTitle(row, state)} · {formatTime(row.message.at)}</div>
      </div></li>)}</ul>}
    </div>
  </div>;
}

export const ExchangeLine = memo(function ExchangeLine({ item, forceOpen = false }: { item: ExchangeItem; forceOpen?: boolean }) {
  const dispatch = useStoreDispatch();
  const state = useNamedOwners();
  const exchangeThread = useContext(ExchangeThreadContext);
  const [showDetails, setShowDetails] = useState(false);
  const detailsId = useId();
  if (failedExchange(item)) return <FailedResultsLine item={item} forceOpen={forceOpen} />;
  if (sentExchange(item) && item.rows.length > 1) return <SentMessagesLine item={item} forceOpen={forceOpen} />;
  const first = item.rows[0]!;
  const withBot = state.bots.find((bot) => bot.id === item.withBotId);
  const name = currentDogName(state.bots, item.withBotId, first.withName);
  const wording = exchangeWording(item);
  const target = item.target;
  const group = target.kind === "group" ? state.groups.find((candidate) => candidate.id === target.groupId) : undefined;
  const readOnly = target.kind === "group" && (!group || group.dm);
  const members = group?.memberIds.map((id) => currentDogName(state.bots, id, "")) ?? [];
  const [one, two] = members.length === 2 ? members : [name, name];
  const label = readOnly ? t("chat.exchange.open", { first: one, second: two }) : t("chat.openConversationWith", { name });
  const summary = exchangeSummary(item, exchangeThread?.thread ?? null, exchangeThread?.working ?? false);
  const record = summary?.record;
  const preview = summary?.gist ?? foldedPreview(item);
  const status = summary ? t(stateWords[summary.state]) : null;
  const said = preview ? `${label}: ${preview}` : label;
  const described = status ? `${said} · ${status}` : said;
  const open = () => {
    if (target.kind === "dog") openNotificationTarget(dispatch, target, state);
    else if (readOnly) openExchange(target.groupId);
    else dispatch({ type: "select", id: target.groupId });
  };
  const toggle = record ? (
    <button
      type="button"
      data-exchange-toggle=""
      aria-expanded={showDetails}
      aria-controls={detailsId}
      aria-label={t("chat.exchange.details")}
      title={t("chat.exchange.details")}
      onClick={() => setShowDetails((value) => !value)}
      className="rounded-md p-0.5 text-ink-tertiary transition-colors hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
    >
      <ChevronRight size={12} aria-hidden="true" className={cn("transition-transform motion-reduce:transition-none", showDetails && "rotate-90")} />
    </button>
  ) : undefined;
  const line = (
    <QuietLine onClick={open} label={described} title={described} after={toggle}>
      <span data-exchange-label>{t(wording.key, { count: wording.count })}</span>
      <BotAvatar
        bot={withBot ?? { name, color: first.withColor }}
        state="happy"
        size={QUIET_FACE_SIZE}
        motion="none"
        motionKey={0}
        animated={false}
      />
      <span data-exchange-name className="min-w-0 truncate">{name}</span>
      {preview && <span data-exchange-preview className="min-w-0 max-w-[20rem] truncate text-ink-tertiary">· {preview}</span>}
      {status && <span data-exchange-state={summary!.state} className={cn("shrink-0", summary!.state === "Needs you" ? "text-ink" : "text-ink-tertiary")}>· {status}</span>}
    </QuietLine>
  );
  if (!record) return line;
  return (
    <div data-exchange-record={record.status} className="flex w-full min-w-0 flex-col items-center gap-1.5">
      {line}
      {showDetails && <ExchangeDetails record={record} id={detailsId} />}
    </div>
  );
});

export function RoutineCreatedLine({
  name,
  onOpen,
  trailing,
}: {
  name: string;
  onOpen?: () => void;
  trailing?: ReactNode;
}) {
  return (
    <QuietLine
      kind="routine"
      onClick={onOpen}
      label={onOpen ? t("chat.routine.open", { name }) : undefined}
      title={onOpen ? t("chat.routine.open", { name }) : undefined}
      after={trailing}
    >
      <span>{t("chat.routine.created")}</span>
      <Timer size={14} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 truncate">{name}</span>
    </QuietLine>
  );
}
