import { useEffect, useState } from "react";
import { openExternalLink } from "@/lib/app-links";
import { askLinkPreview, linkHost, previewLinks, previewSlot, type LinkPreview, type LinkPreviewAnswers, type PreviewSlot } from "@/lib/link-previews";
import { Collapsible } from "./Collapsible";

const BLANK = " ";

function LinkPreviewCard({ url, told }: { url: string; told: LinkPreview | null | undefined }) {
  const [heard, setHeard] = useState<PreviewSlot | null>(null);
  const slot = told !== undefined ? previewSlot(url, told) : heard ?? previewSlot(url);
  const [noneAtOpen] = useState(slot.kind === "none");
  const [pictured, setPictured] = useState(true);
  const [pictureShown, setPictureShown] = useState(false);
  const loading = slot.kind === "loading";
  useEffect(() => {
    if (!loading) return;
    let cancelled = false;
    void askLinkPreview(url).then((next) => { if (!cancelled) setHeard(next); });
    return () => { cancelled = true; };
  }, [url, loading]);
  if (noneAtOpen) return null;
  const preview = slot.kind === "found" ? slot.preview : null;
  return (
    <Collapsible open={slot.kind !== "none"}>
      <div className="pt-2">
        <button type="button" onClick={() => void openExternalLink(url)} data-link-preview={url} data-preview-slot={slot.kind} title={url}
          className="link-preview-slot flex h-[76px] w-[460px] max-w-full items-center gap-3 overflow-hidden rounded-card bg-card px-3 text-left ring-[0.5px] ring-ink/10 hover:bg-raised">
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-[12px] leading-4 text-ink-secondary">{preview?.site ?? linkHost(url)}</span>
            <span className="link-preview-fill flex flex-col gap-0.5" data-filled={Boolean(preview)}>
              <span className="truncate text-[13.5px] font-medium leading-[18px] text-ink">{preview?.title || BLANK}</span>
              <span className="truncate text-[12.5px] leading-[18px] text-ink-secondary">{preview?.description || BLANK}</span>
            </span>
          </span>
          {preview?.image && pictured && (
            <img src={preview.image} alt="" loading="lazy" referrerPolicy="no-referrer" data-filled={pictureShown}
              ref={(node) => { if (node?.complete && node.naturalWidth > 0) setPictureShown(true); }}
              onLoad={() => setPictureShown(true)} onError={() => setPictured(false)}
              className="link-preview-fill size-14 shrink-0 rounded-lg bg-inset object-cover" />
          )}
        </button>
      </div>
    </Collapsible>
  );
}

export function LinkPreviews({ text, answers }: { text: string; answers?: LinkPreviewAnswers }) {
  const links = previewLinks(text);
  if (!links.length) return null;
  return <div data-link-previews>{links.map((url) => <LinkPreviewCard key={url} url={url} told={answers?.[url]} />)}</div>;
}
