export const SHOWN_SLICE_GROWTH = 4;

export function* shownSlices(cap: number, firstRows: number): Generator<number> {
  let rows = Math.max(1, Math.min(cap, Math.floor(firstRows)));
  for (;;) {
    yield rows;
    if (rows >= cap) return;
    rows = Math.min(cap, rows * SHOWN_SLICE_GROWTH);
  }
}

export function firstShownRows(shown: number): number {
  return shown * 2;
}
