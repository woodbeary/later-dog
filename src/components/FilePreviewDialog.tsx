import { useEffect, useId, useRef, useState, type ReactNode, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronLeft, Download, FileText, Folder, LoaderCircle, Music, RotateCcw, X } from "lucide-react";

import { cn } from "@/lib/cn";
import {
  HIGHLIGHT_MAX_CHARS,
  MARKDOWN_RENDER_MAX_CHARS,
  TEXT_PREVIEW_MAX_BYTES,
  htmlPreviewDocument,
  previewCaption,
  previewSize,
  readPreview,
  type LoadedPreview,
} from "@/lib/file-preview";
import { t } from "@/lib/i18n";
import { requestMessageFile, type MessageAttachmentContext } from "@/lib/message-file";
import { quickLookWay } from "@/lib/quick-look";
import { useLocalFileSave } from "./AttachmentPreview";
import { ChatMarkdown, CodeBlock } from "./ChatMarkdown";
import { QuickLookButton } from "./QuickLookButton";
import { TableText } from "./TableFilePreview";

type PreviewState =
  | { status: "loading" }
  | { status: "ready"; loaded: LoadedPreview }
  | { status: "failed"; reason: string };

function useObjectUrl(blob: Blob | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob) {
      setUrl(null);
      return;
    }
    const next = URL.createObjectURL(blob);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob]);
  return url;
}

function Notice({ text, children }: { text: string; children?: ReactNode }) {
  return (
    <div className="flex h-full min-h-56 flex-col items-center justify-center gap-3 p-8 text-center">
      <FileText size={34} className="text-ink-tertiary" aria-hidden="true" />
      <p className="max-w-sm text-[13px] text-ink-secondary">{text}</p>
      {children && <div className="flex flex-wrap items-center justify-center gap-2">{children}</div>}
    </div>
  );
}

function TextView({ text, lang }: { text: string; lang: string }) {
  if (text.length > HIGHLIGHT_MAX_CHARS) {
    return <pre dir="ltr" className="whitespace-pre-wrap break-words p-4 font-mono text-[12.5px] leading-relaxed text-ink">{text}</pre>;
  }
  return <div className="file-preview-code px-3 py-1 sm:px-4"><CodeBlock code={text} lang={lang} /></div>;
}

const keepInside = (event: SyntheticEvent) => event.stopPropagation();

function closeFromOutside(onClose: () => void) {
  return (event: SyntheticEvent) => {
    event.stopPropagation();
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    onClose();
  };
}

const actionButton = "rounded-lg border border-hairline px-3 py-2 text-[13px] text-ink hover:bg-raised disabled:cursor-wait";

export function FilePreviewDialog({ path, name, message, onClose, returnFocus }: {
  path: string;
  name: string;
  message: MessageAttachmentContext;
  onClose: () => void;
  returnFocus: HTMLElement | null;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const [entry, setEntry] = useState<string | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<PreviewState>({ status: "loading" });
  const [source, setSource] = useState(false);
  const shownName = entry ?? name;
  const save = useLocalFileSave(path, shownName, message, entry);
  const loaded = state.status === "ready" ? state.loaded : null;
  const url = useObjectUrl(loaded && "blob" in loaded ? loaded.blob : null);

  useEffect(() => {
    const dialog = ref.current!;
    if (!dialog.open) dialog.showModal();
    closeRef.current?.focus();
    return () => {
      dialog.close();
      if (returnFocus?.isConnected) returnFocus.focus();
    };
  }, [returnFocus]);

  useEffect(() => {
    const controller = new AbortController();
    setState({ status: "loading" });
    setSource(false);
    void (async () => {
      try {
        const response = await requestMessageFile(path, message, controller.signal, entry === undefined ? { list: true } : { entry });
        const next = await readPreview(response, entry ?? name, controller.signal);
        if (!controller.signal.aborted) setState({ status: "ready", loaded: next });
      } catch (error) {
        if (controller.signal.aborted) return;
        setState({ status: "failed", reason: error instanceof Error && error.message ? error.message : t("filePreview.failed") });
      }
    })();
    return () => controller.abort();
  }, [path, name, message.threadId, message.messageId, entry, attempt]);

  const saveLabel = save.state === "failed" ? t("attach.retrySaveAria", { name: shownName }) : t("attach.saveAria", { name: shownName });
  const saveButton = (
    <button type="button" className={actionButton} onClick={() => void save.save()} disabled={save.state === "saving"} aria-label={saveLabel}>
      {t("filePreview.save")}
    </button>
  );
  const caption = loaded?.kind === "folder" ? t("filePreview.folder") : loaded ? previewCaption(shownName, loaded.bytes) : "";
  const switchable = loaded?.kind === "markdown" || loaded?.kind === "html";
  const nativeQuickLook = entry === undefined && typeof window !== "undefined" && quickLookWay(name, window.laterdog) === "native";

  let body: ReactNode;
  if (state.status === "loading") {
    body = (
      <div role="status" className="flex h-full min-h-56 items-center justify-center gap-2 text-sm text-ink-secondary">
        <LoaderCircle size={16} className="animate-spin" aria-hidden="true" />
        {t("filePreview.loading")}
      </div>
    );
  } else if (state.status === "failed") {
    body = (
      <Notice text={state.reason}>
        <button type="button" className={actionButton} onClick={() => setAttempt((value) => value + 1)}>{t("chat.retry")}</button>
      </Notice>
    );
  } else if (state.loaded.kind === "folder") {
    const listing = state.loaded.listing;
    body = listing.entries.length === 0 ? <Notice text={t("attach.folderEmpty")} /> : (
      <div className="p-2 sm:p-3">
        <ul aria-label={t("attach.folderFilesAria", { name })} className="flex flex-col">
          {listing.entries.map((item) => (
            <li key={item.name}>
              <button type="button" onClick={() => setEntry(item.name)} className="flex w-full min-w-0 items-center gap-2.5 rounded-lg px-3 py-2 text-start hover:bg-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60">
                <FileText size={14} className="shrink-0 text-ink-secondary" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{item.name}</span>
                <span className="shrink-0 text-[11px] text-ink-secondary">{previewSize(item.bytes)}</span>
              </button>
            </li>
          ))}
        </ul>
        {listing.truncated && <p className="px-3 py-2 text-[11px] text-ink-secondary">{t("attach.folderTruncated")}</p>}
      </div>
    );
  } else if (state.loaded.kind === "large") {
    body = <Notice text={t("filePreview.tooLarge")}>{saveButton}</Notice>;
  } else if (state.loaded.kind === "none" || state.loaded.kind === "quicklook") {
    body = (
      <Notice text={t("filePreview.none")}>
        {saveButton}
      </Notice>
    );
  } else if (state.loaded.kind === "table") {
    body = <div className="p-3 sm:p-5"><TableText text={state.loaded.text} name={shownName} delimiter={state.loaded.delimiter} /></div>;
  } else if ("blob" in state.loaded) {
    const kind = state.loaded.kind;
    body = !url ? null
      : kind === "pdf" ? <iframe src={url} title={shownName} className="block size-full border-0 bg-white" />
      : kind === "image" ? (
        <div className="flex size-full items-center justify-center p-4 sm:p-8">
          <img src={url} alt={shownName} className="max-h-full max-w-full rounded-md object-contain shadow-sm" />
        </div>
      )
      : kind === "video" ? (
        <div className="flex size-full items-center justify-center bg-black">
          <video src={url} controls playsInline className="max-h-full max-w-full" />
        </div>
      ) : (
        <div className="flex size-full min-h-56 flex-col items-center justify-center gap-4 p-6">
          <Music size={36} className="text-ink-tertiary" aria-hidden="true" />
          <audio src={url} controls className="w-full max-w-lg" />
        </div>
      );
  } else {
    const shown = state.loaded;
    const { text, truncated, kind } = shown;
    const lang = shown.lang ?? "text";
    const content = kind === "markdown" && !source && text.length <= MARKDOWN_RENDER_MAX_CHARS ? (
      <div className="mx-auto max-w-3xl px-5 py-6 text-[14px] leading-relaxed sm:px-8"><ChatMarkdown text={text} document /></div>
    ) : kind === "html" && !source ? (
      <iframe sandbox="" srcDoc={htmlPreviewDocument(text)} title={shownName} className="block size-full border-0 bg-white" />
    ) : <TextView text={text} lang={lang} />;
    body = (
      <>
        {truncated && (
          <p role="note" className="sticky top-0 z-10 border-b border-hairline/30 bg-panel/95 px-4 py-1.5 text-[11px] text-ink-secondary">
            {t("filePreview.truncated", { size: previewSize(TEXT_PREVIEW_MAX_BYTES) })}
          </p>
        )}
        {content}
      </>
    );
  }

  return createPortal(
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      data-file-preview-dialog
      onCancel={onClose}
      onClose={onClose}
      onKeyDown={keepInside}
      onClick={keepInside}
      onDoubleClick={keepInside}
      onMouseDown={closeFromOutside(onClose)}
      onPointerDown={keepInside}
      onContextMenu={keepInside}
      className="m-auto flex h-[min(90dvh,960px)] w-[min(96vw,1100px)] max-w-none flex-col overflow-hidden rounded-2xl border border-hairline bg-panel p-0 text-ink shadow-2xl backdrop:bg-black/55"
    >
      <header className="flex shrink-0 items-center gap-2 border-b border-hairline/40 px-3 py-2.5 sm:px-4">
        {entry !== undefined && (
          <button type="button" className="table-action" onClick={() => setEntry(undefined)} aria-label={t("filePreview.back", { name })} title={t("filePreview.back", { name })}>
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
        )}
        {loaded?.kind === "folder" ? <Folder size={16} className="shrink-0 text-ink-secondary" aria-hidden="true" /> : <FileText size={16} className="shrink-0 text-ink-secondary" aria-hidden="true" />}
        <div className="min-w-0 flex-1">
          <h2 id={titleId} className="truncate text-sm font-medium">{shownName}</h2>
          {caption && <p className="truncate text-[11px] text-ink-secondary">{caption}</p>}
        </div>
        {switchable && (
          <div role="group" className="flex shrink-0 items-center rounded-lg border border-hairline/50 p-0.5 text-[12px]">
            <button type="button" aria-pressed={!source} onClick={() => setSource(false)} className={cn("rounded-md px-2 py-1", !source ? "bg-raised text-ink" : "text-ink-secondary hover:text-ink")}>{t("filePreview.rendered")}</button>
            <button type="button" aria-pressed={source} onClick={() => setSource(true)} className={cn("rounded-md px-2 py-1", source ? "bg-raised text-ink" : "text-ink-secondary hover:text-ink")}>{t("filePreview.source")}</button>
          </div>
        )}
        {nativeQuickLook && <QuickLookButton path={path} name={name} message={message} label={t("filePreview.quickLook")} />}
        {loaded?.kind !== "folder" && (
          <button type="button" className="table-action" onClick={() => void save.save()} disabled={save.state === "saving"} aria-label={saveLabel} title={save.state === "saved" && save.savedTo ? t("attach.savedTo", { path: save.savedTo }) : t("filePreview.save")}>
            {save.state === "saving" ? <LoaderCircle size={15} className="animate-spin" aria-hidden="true" />
              : save.state === "saved" ? <Check size={15} className="text-success" aria-hidden="true" />
              : save.state === "failed" ? <RotateCcw size={15} className="text-danger" aria-hidden="true" />
              : <Download size={15} aria-hidden="true" />}
          </button>
        )}
        <button ref={closeRef} type="button" onClick={onClose} className="table-action" aria-label={t("filePreview.close")} title={t("filePreview.close")}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <div className="relative min-h-0 flex-1 overflow-auto">{body}</div>
      {save.state === "failed" && <p role="alert" className="shrink-0 border-t border-hairline/30 px-4 py-2 text-[12px] text-danger">{save.reason}</p>}
    </dialog>,
    document.body,
  );
}
