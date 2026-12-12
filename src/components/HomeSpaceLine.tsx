import { homeSpaceShort } from "../../shared/home-space";
import { sizeLabel, useHomeSpace } from "@/lib/home-space-view";
import { t } from "@/lib/i18n";

export function HomeSpaceLine() {
  const { level, space } = useHomeSpace();
  if (!homeSpaceShort(level)) return null;
  const text = level === "full"
    ? t("homeSpace.line.full")
    : space ? t("homeSpace.line.tightLeft", { left: sizeLabel(space.allowanceLeft) }) : t("homeSpace.line.tight");
  return (
    <div role="status" data-home-space-line={level}
      className={`flex h-7 shrink-0 items-center justify-center gap-3 border-t border-hairline/40 bg-panel px-4 text-[12.5px] ${level === "full" ? "text-danger" : "text-ink-secondary"}`}>
      <span className="min-w-0 truncate">{text}</span>
    </div>
  );
}
