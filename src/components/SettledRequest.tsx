import type { LucideIcon } from "lucide-react";

import type { SiteIconFor } from "@/lib/site-icon";
import { SiteIcon } from "./SiteIcon";

export type SettledOutcome = "went-through" | "did-not" | "busy";

export interface SettledLine {
  outcome: SettledOutcome;
  text: string;
}

export function SettledRequest({
  line,
  site,
  glyph,
  data,
}: {
  line: SettledLine;
  site?: SiteIconFor | null;
  glyph: LucideIcon;
  data?: Record<`data-${string}`, string>;
}) {
  return (
    <p
      {...data}
      data-request-settled={line.outcome}
      aria-busy={line.outcome === "busy" || undefined}
      className="flex w-full max-w-[400px] items-center gap-2.5 py-0.5 text-[13px] leading-[18px] text-ink-secondary"
    >
      <SiteIcon site={site} size={20} glyph={glyph} badge={line.outcome} />
      <span className="min-w-0 truncate" title={line.text}>{line.text}</span>
    </p>
  );
}
