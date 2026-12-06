import type { ReactNode } from "react";

import { cn } from "@/lib/cn";

const BUTTON =
  "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-full text-[13px] transition-[background-color,color,opacity,scale] duration-150 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--color-bubble,var(--color-card))] disabled:pointer-events-none disabled:opacity-40 motion-reduce:transition-none motion-reduce:active:scale-100";

export const REQUEST_PRIMARY = cn(BUTTON, "bg-ink px-4 font-semibold text-app hover:bg-ink/85");

export const REQUEST_SECONDARY = cn(BUTTON, "bg-ink/[0.07] px-4 font-semibold text-ink hover:bg-ink/[0.12]");

export const REQUEST_QUIET = cn(BUTTON, "px-3 font-medium text-ink-secondary hover:bg-ink/[0.06] hover:text-ink");

export const REQUEST_FIELD =
  "h-8 w-full min-w-0 rounded-full bg-app px-3.5 text-[13px] text-ink outline-none ring-[0.5px] ring-ink/15 transition-shadow placeholder:text-ink-tertiary focus:ring-1 focus:ring-ink/45 disabled:opacity-60 motion-reduce:transition-none";

export function LiveLine({ children }: { children: ReactNode }) {
  return (
    <span data-request-status="live" className="inline-flex items-center gap-1.5 font-medium text-ink">
      <span className="size-1.5 shrink-0 rounded-full bg-ink" aria-hidden="true" />
      {children}
    </span>
  );
}

export function RequestCard({
  label,
  data,
  media,
  title,
  aside,
  subtitle,
  trailing,
  active,
  onActivate,
  children,
}: {
  label: string;
  data: Record<`data-${string}`, string>;
  media: ReactNode;
  title: ReactNode;
  aside?: ReactNode;
  subtitle?: ReactNode;
  trailing?: ReactNode;
  active: boolean;
  onActivate?: () => void;
  children?: ReactNode;
}) {
  return (
    <section aria-label={label} {...data} className="flex w-full justify-start">
      <div
        data-request-card={active ? "active" : "settled"}
        onClick={onActivate ? (event) => {
          const target = event.target as HTMLElement;
          if (event.currentTarget.contains(target) && !target.closest("button, a, input")) onActivate();
        } : undefined}
        className={cn(
          "group/request relative w-full max-w-[400px] rounded-[20px] bg-[var(--color-bubble,var(--color-card))] p-3.5 transition-[background-color] motion-reduce:transition-none",
          onActivate && "cursor-pointer after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:bg-ink/0 after:transition-colors hover:after:bg-ink/[0.03] motion-reduce:after:transition-none",
        )}
      >
        <div className="flex items-start gap-3">
          {media}
          <div className="flex min-h-10 min-w-0 flex-1 flex-col justify-center">
            <div className="flex items-baseline gap-2">
              <p className={cn("min-w-0 flex-1 text-[15px] font-semibold leading-5 [overflow-wrap:anywhere]", active ? "text-ink" : "text-ink-secondary")}>{title}</p>
              {aside}
            </div>
            {subtitle && <div className="mt-0.5 line-clamp-3 text-[13px] leading-[18px] text-ink-secondary">{subtitle}</div>}
          </div>
          {trailing && <div className="flex h-10 shrink-0 items-center">{trailing}</div>}
        </div>
        {children && <div className="mt-3 pl-[52px]">{children}</div>}
      </div>
    </section>
  );
}
