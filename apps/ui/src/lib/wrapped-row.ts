/**
 * #633: a passage whose cards wrap onto a second row reads as one group only when every row shares the same left and
 * right edges. CSS cannot tell whether a flex row has wrapped, so this marks the row with `data-wrapped` while its
 * children sit on more than one line; the stylesheet then lets the cards grow to fill each row.
 *
 * Growing does not change where a flex row breaks (lines are chosen from the cards' basis sizes before free space is
 * shared out), so setting the mark can never undo the wrap that caused it.
 */
export function rowWraps(row: HTMLElement): boolean {
  let top: number | undefined;
  for (const child of row.children) {
    const el = child as HTMLElement;
    if (el.getClientRects().length === 0) continue; // display:none takes no line
    // A hover-reading card is lifted out as position:fixed while its slot holds the line; only in-flow children count.
    const position = getComputedStyle(el).position;
    if (position === 'fixed' || position === 'absolute') continue;
    const t = el.getBoundingClientRect().top;
    if (top === undefined) top = t;
    else if (Math.abs(t - top) > 2) return true;
  }
  return false;
}

/** A React ref callback: it watches the row while mounted and returns its own cleanup. */
export function markWrappedRow(row: HTMLElement | null): (() => void) | undefined {
  if (!row) return;
  const update = () => row.toggleAttribute('data-wrapped', rowWraps(row));
  update();
  const resize = new ResizeObserver(update);
  resize.observe(row);
  const children = new MutationObserver(update);
  children.observe(row, { childList: true });
  return () => { resize.disconnect(); children.disconnect(); };
}
