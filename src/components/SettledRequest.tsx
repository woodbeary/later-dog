import { Check, Loader2, Minus } from "lucide-react";

export type SettledOutcome = "went-through" | "did-not" | "busy";

export interface SettledLine {
  outcome: SettledOutcome;
  text: string;
}

function OutcomeIcon({ outcome }: { outcome: SettledOutcome }) {
  if (outcome === "went-through") return <Check size={14} className="shrink-0 text-success" aria-hidden="true" />;
  if (outcome === "busy") return <Loader2 size={14} className="shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />;
  return <Minus size={14} className="shrink-0" aria-hidden="true" />;
}

export function SettledRequest({ line, data }: { line: SettledLine; data?: Record<`data-${string}`, string> }) {
  return (
    <p
      {...data}
      data-request-settled={line.outcome}
      aria-busy={line.outcome === "busy" || undefined}
      className="flex w-full max-w-[420px] items-center gap-1.5 py-0.5 text-[13px] leading-[17px] text-ink-secondary"
    >
      <OutcomeIcon outcome={line.outcome} />
      <span className="min-w-0 truncate" title={line.text}>{line.text}</span>
    </p>
  );
}
