import { useState } from "react";
import { lastMovedLine, PANEL_WORDS, startedWords, stopQuestion, type SideJobCard, type StepRow } from "@/lib/work-panel-model";
import { WorkSteps } from "./WorkSteps";

type StopState = "idle" | "confirm" | "stopping" | "failed";

const LONG_TEXT = 320;

function LongText({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  const long = text.length > LONG_TEXT;
  return (
    <>
      <p className="work-panel-doing" data-clamped={long && !all ? "" : undefined}>{text}</p>
      {long && !all && <button type="button" className="work-panel-more" data-show-all onClick={() => setAll(true)}>{PANEL_WORDS.showAll}</button>}
    </>
  );
}

export function SideJobPage({ card, steps, botName, now, onStop, onOpenStep }: { card: SideJobCard | undefined; steps: readonly StepRow[]; botName: string; now: number; onStop: (card: SideJobCard) => Promise<void>; onOpenStep: (row: StepRow) => void }) {
  const [stop, setStop] = useState<StopState>("idle");
  if (!card) return <p className="work-panel-note">{PANEL_WORDS.nothingRunning}</p>;
  const confirm = async () => {
    setStop("stopping");
    try { await onStop(card); } catch { setStop("failed"); }
  };
  return (
    <div data-side-job-page>
      <div className="work-panel-facts">
        <div>{startedWords(card.startedAt, now)}</div>
        {card.lastActivityAt !== undefined && <div>{lastMovedLine(now - card.lastActivityAt)}</div>}
      </div>
      {card.doing && (
        <>
          <div className="work-panel-section">{PANEL_WORDS.doing}</div>
          <p className="work-panel-doing" data-side-job-doing>{card.doing}</p>
        </>
      )}
      {card.cameBack && (
        <>
          <div className="work-panel-section">{PANEL_WORDS.cameBack}</div>
          <div data-side-job-came-back><LongText text={card.cameBack} /></div>
        </>
      )}
      {steps.length > 0 && (
        <>
          <div className="work-panel-section">{PANEL_WORDS.steps}</div>
          <div data-side-job-steps><WorkSteps rows={steps} trimmed={false} onOpen={onOpenStep} /></div>
        </>
      )}
      {card.asked && (
        <>
          <div className="work-panel-section">{PANEL_WORDS.asked}</div>
          <div data-side-job-asked><LongText text={card.asked} /></div>
        </>
      )}
      {card.canStop && !card.finished && (stop === "confirm" ? (
        <div className="work-panel-confirm" data-stop-confirm>
          <p>{stopQuestion(botName)}</p>
          <div className="work-panel-confirm-actions">
            <button type="button" data-danger="" onClick={() => void confirm()}>{PANEL_WORDS.stopConfirm}</button>
            <button type="button" onClick={() => setStop("idle")}>{PANEL_WORDS.cancel}</button>
          </div>
        </div>
      ) : stop === "stopping" ? (
        <p className="work-panel-stop" data-stopping>{PANEL_WORDS.stopping}</p>
      ) : (
        <>
          <button type="button" className="work-panel-stop" data-stop-job onClick={() => setStop("confirm")}>{PANEL_WORDS.stop}</button>
          {stop === "failed" && <p className="work-panel-stop" data-stop-failed>{PANEL_WORDS.stopFailed}</p>}
        </>
      ))}
    </div>
  );
}
