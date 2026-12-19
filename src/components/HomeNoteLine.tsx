export function HomeNoteLine({ title }: { title: string }) {
  return (
    <div className="flex justify-start" data-home-note-row="">
      <div className="max-w-[min(42rem,78%)] break-words rounded-xl border border-hairline/40 bg-panel px-3 py-1.5 text-[13px] text-ink-secondary">{title}</div>
    </div>
  );
}
