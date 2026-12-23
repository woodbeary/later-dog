import { useState } from "react";
import { Check, ChevronRight, Hand, Minus, ShieldCheck, Undo2, X } from "lucide-react";
import { api, ApiError, useOptionalStore, type Bot, type Message, type OptionCardData } from "@/state/store";
import { RoutineCreatedLine } from "./QuietLines";
import { cn } from "@/lib/cn";
import { FoldedCard } from "./FoldedCard";
import { t, tFromServer } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { SkillRequestPreview } from "@/components/SkillRequestPreview";
import { composioActionPhrase, outboundSummary, toolService, usesComputer } from "@/lib/approval-summary";
import { niceDate, niceTime, scheduleLabel } from "@/lib/schedule-label";
import { cronScheduleLabel } from "../../shared/cron-label";
import { PROFILE_REQUEST_FIELDS, type ProfileRequestField } from "../../shared/profile-request";
import { routineRequestCheck, type RoutineRequestSchedule } from "../../shared/routine-request";
import { plainClientError } from "@/lib/plain-client-error";

interface ToolLabels {
  [tool: string]: LocaleKey;
}

const ROUTINE_SETTLED_LABEL = {
  create: "approval.status.routineScheduled",
  update: "approval.status.routineUpdated",
  pause: "approval.status.routinePaused",
  resume: "approval.status.routineResumed",
  run_now: "approval.status.routineRunQueued",
  delete: "approval.status.routineDeleted",
} as const;

const SKILL_SETTLED_LABEL = {
  create: "approval.status.skillEnabled",
  update: "approval.status.skillUpdated",
} as const;

const ROUTINE_APPLIED_LINE = {
  create: "approval.applied.routine.create",
  update: "approval.applied.routine.update",
  pause: "approval.applied.routine.pause",
  resume: "approval.applied.routine.resume",
  run_now: "approval.applied.routine.runNow",
  delete: "approval.applied.routine.delete",
} as const;

const SKILL_APPLIED_LINE = {
  create: "approval.applied.skill.create",
  update: "approval.applied.skill.update",
} as const;

const PROFILE_FIELD_LABEL: Record<ProfileRequestField, LocaleKey> = {
  name: "approval.applied.field.name",
  title: "approval.applied.field.title",
  description: "approval.applied.field.description",
  soul: "approval.applied.field.soul",
  cwd: "approval.applied.field.cwd",
  notifications: "approval.applied.field.notifications",
  speakReplies: "approval.applied.field.speakReplies",
  avatarUrl: "approval.applied.field.avatarUrl",
  avatarCrop: "approval.applied.field.avatarCrop",
};

export function approvalCardOutcome(card: OptionCardData): string | undefined {
  if (card.answered === "resolved") return card.answeredText || "Resolved externally";
  if (card.expired === true) return t("approval.status.expired");
  if (!card.answered) return undefined;
  if (card.undone === true) return t("approval.status.undone");
  const isProposal = Boolean(card.routineRequest || card.skillRequest || card.profileRequest || card.modelRequest);
  if (card.answered !== "allow") return isProposal ? t("approval.status.cancelled") : card.outboundRequest && card.answered === "deny" ? t("approval.status.skipped") : t("approval.status.denied");
  const routineAction = card.routineRequest?.operation.action;
  if (routineAction) return t(ROUTINE_SETTLED_LABEL[routineAction]);
  const skillAction = card.skillRequest?.action;
  if (skillAction) return t(SKILL_SETTLED_LABEL[skillAction]);
  if (card.profileRequest) return t("approval.status.profileUpdated");
  if (card.modelRequest) return t("approval.status.modelChanged");
  if (card.routineRequest) return t("approval.status.routineConfirmed");
  if (card.skillRequest) return t("approval.status.skillConfirmed");
  if (card.answerScope === "always") return t("approval.status.alwaysAllowed");
  if (card.answerScope === "chat") return t("approval.status.allowedForChat");
  if (card.answerScope === "once") return t("approval.status.allowedOnce");
  return t("approval.status.allowed");
}

export function approvalFoldSummary(card: OptionCardData, tool: string): { outcome: string; action?: string } | undefined {
  const outcome = approvalCardOutcome(card);
  if (!outcome) return undefined;
  const isProposal = Boolean(card.routineRequest || card.skillRequest || card.profileRequest || card.modelRequest);
  if (isProposal || card.expired === true || !card.tool) return { outcome };
  const phrase = toolLabel(tool, card.approvalScope);
  return { outcome, action: phrase.charAt(0).toUpperCase() + phrase.slice(1) };
}

export function toolLabel(tool?: string, where?: "local-computer"): string {
  if (!tool) return t("approval.tool.takeAction");
  const bare = tool.replace(/^mcp__[^_]+__/, "").replace(/^agents_/, "").replace(/_/g, " ");
  const nice: ToolLabels = {
    Bash: "approval.tool.runCommand",
    Read: "approval.tool.readFile",
    Write: "approval.tool.writeFile",
    Edit: "approval.tool.editFile",
    WebFetch: "approval.tool.fetchWebPage",
    WebSearch: "approval.tool.searchWeb",
    schedule_routine: "approval.tool.scheduleRoutine",
    manage_routine: "approval.tool.changeRoutine",
    stage_skill: "approval.tool.enableSkill",
    update_skill: "approval.tool.updateSkill",
    skill_manage: "approval.tool.saveTrick",
    skills_list: "approval.tool.checkTricks",
    update_profile: "approval.tool.updateProfile",
    shell: "approval.tool.runCommand",
    edit: "approval.tool.editFile",
    read: "approval.tool.readFile",
    fetch: "approval.tool.fetchWebPage",
    delete: "approval.tool.deleteFile",
    think: "approval.tool.think",
    other: "approval.tool.takeAction",
    tool: "approval.tool.useTool",
    select_computer: "approval.tool.chooseComputer",
    mac_list_files: "approval.tool.macListFiles",
    mac_read_file: "approval.tool.macReadFile",
    mac_write_file: "approval.tool.macWriteFile",
    mac_run_command: "approval.tool.macRunCommand",
    mac_computer_call: "approval.tool.macUseApps",
    mac_read_texts: "approval.tool.macReadTexts",
    mac_send_text: "approval.tool.macSendText",
    mac_send_email: "approval.tool.macSendEmail",
    ask_bot: "approval.tool.messageDog",
    delegate_bot: "approval.tool.delegateDog",
  };
  const key = nice[tool] ?? nice[tool.replace(/^mcp__[^_]+__/, "").replace(/^agents_/, "")];
  if (key) return t(key);
  const phrase = composioActionPhrase(tool.replace(/^mcp__(.+?)__/, ""));
  if (phrase) return phrase;
  const service = toolService(tool);
  if (service) return t("approval.tool.useService", { service });
  if (usesComputer(tool)) return t(where === "local-computer" ? "approval.tool.useThisMac" : "approval.tool.useItsComputer");
  const words = bare.trim().split(/\s+/);
  return !tool.startsWith("mcp__") && words.length >= 2 && words.length <= 3 && words.every((word) => /^[a-z]+$/i.test(word))
    ? words.join(" ").toLowerCase()
    : t("approval.tool.takeAction");
}

export function approvalAction(card: OptionCardData): string {
  const routineAction = card.routineRequest?.operation.action;
  const tool = routineAction
    ? routineAction === "create" ? "schedule_routine" : "manage_routine"
    : card.skillRequest
      ? card.skillRequest.action === "update" ? "update_skill" : "stage_skill"
      : card.profileRequest
        ? "update_profile"
        : card.tool;
  return toolLabel(tool, card.approvalScope);
}

function plainWhen(schedule: RoutineRequestSchedule): string {
  if (schedule.type === "once") {
    return new Date(schedule.at).toDateString() === new Date().toDateString()
      ? t("approval.applied.today", { time: niceTime(schedule.at) })
      : `${niceDate(schedule.at)}, ${niceTime(schedule.at)}`;
  }
  if (schedule.type === "cron") {
    const label = cronScheduleLabel(schedule);
    return label.startsWith("Cron ") ? "" : label;
  }
  if (schedule.type === "interval") return scheduleLabel({ ...schedule, anchorAt: schedule.anchorAt ?? 0 });
  return scheduleLabel(schedule);
}

export function appliedChange(card: OptionCardData, name: string): { line: string; canUndo: boolean } | undefined {
  const routine = card.routineRequest;
  if (routine) {
    const operation = routine.operation;
    const undo = routine.undo;
    const when = undo?.schedule && operation.action !== "pause" && operation.action !== "delete" && operation.action !== "run_now"
      ? plainWhen(undo.schedule)
      : "";
    const title = [
      undo?.name ?? (operation.action === "create" ? operation.routine.name : ""),
      operation.forBot ? t("approval.applied.forBot", { target: `@${operation.forBot.name}` }) : "",
    ].filter(Boolean).join(" · ") + (when ? `, ${when}` : "");
    const canUndo = operation.action === "create" ? Boolean(routine.resultId)
      : operation.action === "update" ? Boolean(undo?.before && undo.appliedUpdatedAt !== undefined)
        : operation.action === "pause" || operation.action === "resume" ? undo?.appliedUpdatedAt !== undefined
          : operation.action === "delete" ? Boolean(undo?.before)
            : false;
    return { line: t(ROUTINE_APPLIED_LINE[operation.action], { name, title }), canUndo };
  }
  const skill = card.skillRequest;
  if (skill) {
    return {
      line: t(SKILL_APPLIED_LINE[skill.action], { name, title: skill.name }),
      canUndo: skill.action === "create" || Boolean(skill.previous),
    };
  }
  const profile = card.profileRequest;
  if (profile) {
    const title = PROFILE_REQUEST_FIELDS.filter((field) => profile.changes[field] !== undefined)
      .map((field) => t(PROFILE_FIELD_LABEL[field])).join(", ");
    const line = profile.targetBotId === profile.botId
      ? t("approval.applied.profileOwn", { name, title })
      : t("approval.applied.profileOther", { name, target: `@${profile.targetName}`, title });
    return { line, canUndo: Boolean(profile.undo) };
  }
  const model = card.modelRequest;
  if (model) {
    const title = model.selection.model;
    const line = model.targetBotId === model.botId
      ? t("approval.applied.modelOwn", { name, title })
      : t("approval.applied.modelOther", { name, target: `@${model.targetName}`, title });
    return { line, canUndo: true };
  }
  return undefined;
}

function useCardUndo(card: OptionCardData, threadId?: string) {
  const [undoing, setUndoing] = useState(false);
  const [error, setError] = useState<string>();
  const undo = () => {
    if (!threadId || !card.requestId || undoing) return;
    setUndoing(true);
    setError(undefined);
    api(`/api/threads/${threadId}/undo`, { method: "POST", body: JSON.stringify({ requestId: card.requestId }) })
      .catch((failure: unknown) => {
        setError(failure instanceof ApiError && failure.body?.code === "changed-since"
          ? t("approval.applied.changedSince")
          : t("approval.applied.undoFailed", { error: plainClientError(failure) }));
      })
      .finally(() => setUndoing(false));
  };
  return { undoing, error, undo };
}

function UndoButton({ undoing, onUndo, quiet = false }: { undoing: boolean; onUndo: () => void; quiet?: boolean }) {
  return (
    <button
      type="button"
      onClick={onUndo}
      disabled={undoing}
      className={cn(
        "rounded-md px-1.5 py-0.5 disabled:opacity-60",
        quiet ? "text-[13px] leading-[18px] text-ink-tertiary hover:text-ink-secondary" : "font-medium text-accent hover:bg-inset",
      )}
    >
      {undoing ? t("approval.applied.undoing") : t("approval.applied.undo")}
    </button>
  );
}

function AppliedChangeLine({
  card,
  name,
  threadId,
  summary,
}: {
  card: OptionCardData;
  name: string;
  threadId?: string;
  summary: { line: string; canUndo: boolean };
}) {
  const [open, setOpen] = useState(false);
  const { undoing, error, undo } = useCardUndo(card, threadId);
  const undone = card.undone === true;
  return (
    <div className="w-full max-w-[840px] text-[13px] text-ink-secondary" data-applied-change={name}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {undone ? <Undo2 size={14} className="shrink-0" /> : <Check size={14} className="shrink-0 text-success" />}
        <span className="min-w-0 break-words">
          {summary.line}
          {undone && <span> · {t("approval.applied.undone")}</span>}
        </span>
        {!undone && summary.canUndo && threadId && <UndoButton undoing={undoing} onUndo={undo} />}
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="rounded-md px-1.5 py-0.5 text-ink-tertiary hover:bg-inset hover:text-ink-secondary"
        >
          {open ? t("approval.applied.hideDetails") : t("approval.applied.details")}
        </button>
      </div>
      {error && <div role="alert" className="mt-1 text-[12.5px] text-warning">{error}</div>}
      {open && (
        <pre
          tabIndex={0}
          aria-label={t("approval.aria.appliedDetails")}
          className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-inset px-3 py-2 font-mono text-[12.5px] leading-relaxed text-ink"
        >
          {card.subtitle}
        </pre>
      )}
    </div>
  );
}

export function createdRoutineOf(card: OptionCardData): { id?: string; name: string } | undefined {
  const request = card.routineRequest;
  if (!request || request.operation.action !== "create" || card.answered !== "allow" || card.expired === true) return undefined;
  return { id: request.resultId, name: request.undo?.name ?? request.operation.routine.name };
}

function RoutineCreatedRow({
  card,
  routine,
  threadId,
  canUndo,
}: {
  card: OptionCardData;
  routine: { id?: string; name: string };
  threadId?: string;
  canUndo: boolean;
}) {
  const store = useOptionalStore();
  const { undoing, error, undo } = useCardUndo(card, threadId);
  const undone = card.undone === true;
  const live = routine.id ? store?.state.routines.find((candidate) => candidate.id === routine.id) : undefined;
  const name = live?.name ?? routine.name;
  const dispatch = store?.dispatch;
  return (
    <div className="flex w-full flex-col items-center gap-1" data-created-routine={routine.id ?? ""}>
      <RoutineCreatedLine
        name={name}
        onOpen={live && dispatch && !undone ? () => dispatch({ type: "toggleSettings", open: true, section: "routines", botId: live.botId }) : undefined}
        trailing={undone
          ? <span className="text-[13px] text-ink-tertiary">· {t("approval.applied.undone")}</span>
          : canUndo && threadId ? <UndoButton quiet undoing={undoing} onUndo={undo} /> : undefined}
      />
      {error && <div role="alert" className="text-[12.5px] text-warning">{error}</div>}
    </div>
  );
}

export function ApprovalCard({
  bot,
  message,
  threadId,
}: {
  bot?: Pick<Bot, "name">;
  message: Message;
  threadId?: string;
}) {
  const card = message.card;
  if (!card) return null;
  const applied = card.autoApplied === true && card.answered === "allow" && !card.held
    ? appliedChange(card, bot?.name ?? t("approval.someone"))
    : undefined;
  const created = createdRoutineOf(card);
  const check = card.routineRequest ? routineRequestCheck(card.routineRequest.operation) : undefined;
  const line = created
    ? <RoutineCreatedRow card={card} routine={created} threadId={threadId} canUndo={applied?.canUndo ?? false} />
    : applied ? <AppliedChangeLine card={card} name={bot?.name ?? t("approval.someone")} threadId={threadId} summary={applied} /> : null;
  if (line) {
    return card.autoApplied && check ? (
      <div className="flex w-full flex-col items-center gap-1">
        {line}
        <pre data-routine-check className="w-full max-w-[420px] whitespace-pre-wrap break-words rounded-lg bg-inset px-3 py-2 font-mono text-[12.5px] leading-relaxed text-ink">{check.command}</pre>
      </div>
    ) : line;
  }
  const settled = card.answered;
  const external = settled === "resolved";
  const expired = card.expired === true;
  const byVoice = card.answeredBy?.via === "call" ? <span className="text-ink-tertiary">· {t("approval.status.byVoice")}</span> : null;
  const isRoutineRequest = Boolean(card.routineRequest);
  const isSkillRequest = Boolean(card.skillRequest);
  const isProfileRequest = Boolean(card.profileRequest);
  const heldNote = tFromServer(card.heldCode, card.held);
  const outcome = approvalCardOutcome(card);
  const outbound = outboundSummary(card);
  const foldedAction = approvalFoldSummary(card, card.tool ?? "")?.action;
  const profileHeader = isProfileRequest && card.profileRequest
    ? card.profileRequest.targetBotId === card.profileRequest.botId
      ? t("approval.card.profileWantsToOwn", { name: bot?.name ?? t("approval.someone") })
      : t("approval.card.profileWantsToOther", {
          name: bot?.name ?? t("approval.someone"),
          target: card.profileRequest.targetName,
        })
    : undefined;

  const isProposal = isRoutineRequest || isSkillRequest || isProfileRequest || Boolean(card.modelRequest);
  const details = (
    <pre
      tabIndex={0}
      aria-label={
        isRoutineRequest
          ? t("approval.aria.routineDetails")
          : isSkillRequest
            ? t("approval.aria.skillDetails")
            : isProfileRequest
              ? t("approval.aria.profileChange")
              : t("approval.aria.details")
      }
      className={cn("mt-2 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-inset px-3 py-2 font-mono text-[12.5px] leading-relaxed text-ink", !check && "max-h-40")}
    >
      {card.subtitle}
    </pre>
  );

  const body = (
    <div
      data-tour={settled || expired ? undefined : "approval"}
      className={cn(
        "w-full max-w-[420px] rounded-card bg-card px-3.5 py-3",
        settled || expired ? "opacity-70" : "ring-[0.5px] ring-ink/10",
      )}
    >
      <div className="flex items-baseline justify-between gap-3">
        <div className="text-[14px] font-medium text-ink">
          {outbound ? outbound.headline : profileHeader ?? (
            <>
              {bot
                ? t("approval.card.namedWantsTo", { name: bot.name, action: approvalAction(card) })
                : t("approval.card.wantsTo", { action: approvalAction(card) })}
            </>
          )}
        </div>
      </div>
      {outbound?.summary && <div className="mt-0.5 text-[13px] text-ink-secondary">{outbound.summary}</div>}
      {card.nativeActorLabel && <p className="mt-1 text-[11px] text-ink-secondary">Requested by {card.nativeActorLabel}</p>}

      {isProposal ? (
        <details open={check ? true : undefined} className="group mt-1.5 text-[13px] text-ink-secondary">
          <summary className="flex w-fit cursor-pointer list-none items-center gap-1 hover:text-ink">{t("approval.viewDetails")}<ChevronRight size={13} className="transition-transform group-open:rotate-90" aria-hidden="true" /></summary>
          {details}
        </details>
      ) : card.subtitle ? details : null}

      {card.profileRequest?.changes.avatarUrl && <img src={card.profileRequest.changes.avatarUrl} alt={t("botSettings.avatar.generatedPreview")} className="mt-3 size-24 rounded-xl object-cover" />}

      {card.skillRequest && <SkillRequestPreview request={card.skillRequest} />}

      {heldNote && (
        <div className="mt-1.5 text-[12.5px] text-ink-secondary">
          {heldNote}
        </div>
      )}

      <div className="mt-3 flex items-center gap-1.5 text-[13px] text-ink-secondary">
        {outcome ? (
          <>
            {external ? <Minus size={14} /> : settled === "allow" && !expired ? <Check size={14} className="text-success" /> : <X size={14} />} {outcome}
            {byVoice}
          </>
        ) : (
          <>
            <ShieldCheck size={14} className="text-accent" />
            {isRoutineRequest || isSkillRequest || isProfileRequest
              ? t("approval.status.waitingConfirmation")
              : t("approval.status.waitingAnswer")}
          </>
        )}
      </div>
    </div>
  );
  if (!outcome && !isProposal && !outbound) {
    return (
      <div data-tour="approval" className="flex w-full max-w-[420px] items-center gap-1.5 py-0.5 text-[13px] text-ink-secondary">
        <Hand size={14} className="shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">
          {bot ? t("approval.card.namedWantsTo", { name: bot.name, action: approvalAction(card) }) : t("approval.card.wantsTo", { action: approvalAction(card) })}
          <span className="text-ink-tertiary"> · {t("approval.status.waitingAnswer")}</span>
        </span>
      </div>
    );
  }
  if (!outcome) return body;
  if (bot && card.tool && !isProposal && !outbound && !external && !expired && card.undone !== true && (settled === "allow" || settled === "deny")) {
    const action = approvalAction(card);
    return (
      <p data-approval-settled className="w-full py-0.5 text-[13px] leading-[17px] text-ink-secondary">
        {settled === "allow" ? t("approval.settled.allowed", { name: bot.name, action }) : t("approval.settled.denied", { name: bot.name, action })}
        {byVoice}
      </p>
    );
  }
  return (
    <FoldedCard
      icon={external ? <Minus size={14} className="shrink-0" /> : settled === "allow" && !expired ? <Check size={14} className="shrink-0 text-success" /> : <X size={14} className="shrink-0" />}
      summary={<><span className="min-w-0 truncate">{outcome}{foldedAction && <span className="text-ink-tertiary"> · {foldedAction}</span>}{external && card.nativeActorLabel && <span className="text-ink-tertiary"> · Requested by {card.nativeActorLabel}</span>}</span>{byVoice}</>}
      title={foldedAction ? `${outcome} · ${foldedAction}` : outcome}
      arriving={false}
      centered={Boolean(foldedAction)}
    >
      {body}
    </FoldedCard>
  );
}
