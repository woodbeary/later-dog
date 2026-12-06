import { Check, Loader2, Minus, type LucideIcon } from "lucide-react";

import { cn } from "@/lib/cn";
import { markScale, useSiteIcon, type SiteIconFor } from "@/lib/site-icon";

export type SiteIconBadge = "went-through" | "did-not" | "busy";

const BADGE: Record<SiteIconBadge, string> = {
  "went-through": "bg-success text-success-ink",
  "did-not": "bg-ink-tertiary text-app",
  busy: "bg-app text-ink-secondary",
};

function Badge({ outcome, size }: { outcome: SiteIconBadge; size: number }) {
  const badge = Math.max(10, Math.round(size * 0.55));
  const mark = Math.round(badge * 0.72);
  return (
    <span
      data-site-icon-badge={outcome}
      className={cn("absolute flex items-center justify-center rounded-full ring-[1.5px] ring-app", BADGE[outcome])}
      style={{ width: badge, height: badge, right: -Math.round(badge / 3), bottom: -Math.round(badge / 3) }}
    >
      {outcome === "went-through" && <Check size={mark} strokeWidth={3.5} />}
      {outcome === "did-not" && <Minus size={mark} strokeWidth={3.5} />}
      {outcome === "busy" && <Loader2 size={badge} strokeWidth={2.5} className="animate-spin motion-reduce:animate-none" />}
    </span>
  );
}

export function SiteIcon({
  site,
  size,
  glyph: Glyph,
  badge,
  className,
}: {
  site: SiteIconFor | null | undefined;
  size: number;
  glyph: LucideIcon;
  badge?: SiteIconBadge;
  className?: string;
}) {
  const { icon, late } = useSiteIcon(site);
  const radius = Math.round(size * 0.225);
  const mark = icon?.kind === "mark" ? Math.round(size * markScale(icon)) : 0;
  return (
    <span
      aria-hidden="true"
      data-site-icon={icon ? icon.kind : "glyph"}
      className={cn("relative inline-flex shrink-0", className)}
      style={{ width: size, height: size }}
    >
      {icon ? (
        <span
          className={cn("absolute inset-0 flex items-center justify-center overflow-hidden bg-white", late && "animate-scrim-in motion-reduce:animate-none")}
          style={{ borderRadius: radius }}
        >
          <img
            src={icon.src}
            alt=""
            draggable={false}
            className={icon.kind === "full" ? "size-full object-cover" : "object-contain"}
            style={icon.kind === "mark" ? { width: mark, height: mark } : undefined}
          />
          <span className="pointer-events-none absolute inset-0 ring-[0.5px] ring-inset ring-black/[0.12]" style={{ borderRadius: radius }} />
        </span>
      ) : (
        <span className="absolute inset-0 flex items-center justify-center bg-ink/[0.07] text-ink-secondary" style={{ borderRadius: radius }}>
          <Glyph size={Math.round(size * 0.46)} strokeWidth={size >= 32 ? 1.75 : 2} />
        </span>
      )}
      {badge && <Badge outcome={badge} size={size} />}
    </span>
  );
}
