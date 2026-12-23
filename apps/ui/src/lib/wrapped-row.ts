/**
 * #633: a passage whose cards wrap onto a second row reads as one group when every later row starts at the first
 * row's left edge. Each card keeps its natural width and the right edge of the last row stays uneven.
 *
 * The first row stays exactly where the centred layout put it, so a card that makes the passage wrap never moves or
 * resizes anything already on screen. Only the later rows move, from centred to the first row's left edge.
 *
 * CSS alone cannot do this: a wrapping flex row (or any shrink-to-fit box around one) takes the whole available width
 * once its content wraps, so there is no box whose left edge is the first row's left edge. So this measures the first
 * row in the centred layout and hands its left offset to the stylesheet as `--row-start`, with a `data-wrapped` mark;
 * the stylesheet then starts every row at that offset. The first row still fits (it is narrower than the room that is
 * left), so it keeps the same cards and the same position.
 *
 * If a later card is too wide to start at the first row's left edge without shrinking, the row is not marked and all
 * rows stay centred, as before #633. Nothing is ever squeezed to make the edges line up.
 */

/**
 * A child's layout box. An arriving or moving card is drawn through a translate-and-scale animation, and its visual
 * box would read as a smaller card on another line; this takes the animation's transform back out. Undefined when the
 * transform is anything else, so the caller can wait for it to end.
 */
function layoutBox(el: HTMLElement, style: CSSStyleDeclaration): DOMRect | undefined {
  const box = el.getBoundingClientRect();
  if (style.transform === 'none') return box;
  const m = new DOMMatrixReadOnly(style.transform);
  if (!m.is2D || m.b || m.c || m.a <= 0 || m.d <= 0) return;
  const [ox = 0, oy = 0] = style.transformOrigin.split(' ').map(parseFloat);
  return new DOMRect(box.left - m.e - ox * (1 - m.a), box.top - m.f - oy * (1 - m.d), box.width / m.a, box.height / m.d);
}

/** In-flow children: a hover-reading card is lifted out as position:fixed while its slot holds the line. */
function laidOut(row: HTMLElement): DOMRect[] | undefined {
  const boxes: DOMRect[] = [];
  for (const child of row.children) {
    const el = child as HTMLElement;
    if (el.getClientRects().length === 0) continue; // display:none takes no line
    const style = getComputedStyle(el);
    if (style.position === 'fixed' || style.position === 'absolute') continue;
    const box = layoutBox(el, style);
    if (!box) return;
    boxes.push(box);
  }
  return boxes;
}

/** No decision yet: a card is drawn through a transform that cannot be measured back to its layout box. */
export const UNSETTLED = Symbol('unsettled');

/**
 * Reads a row laid out without the mark (centred). Returns the first row's left offset inside the content box when
 * the row has wrapped and every later card fits from that offset at its current width; otherwise undefined.
 */
export function rowStart(row: HTMLElement): number | undefined | typeof UNSETTLED {
  const boxes = laidOut(row);
  if (!boxes) return UNSETTLED;
  if (boxes.length < 2) return;
  const top = boxes[0]!.top;
  const first = boxes.filter(box => Math.abs(box.top - top) <= 2);
  if (first.length === boxes.length) return;
  const style = getComputedStyle(row);
  const padLeft = parseFloat(style.paddingLeft) || 0, padRight = parseFloat(style.paddingRight) || 0;
  const contentLeft = row.getBoundingClientRect().left + row.clientLeft + padLeft;
  const room = row.clientWidth - padLeft - padRight;
  const offset = Math.max(0, Math.min(...first.map(box => box.left)) - contentLeft);
  const later = boxes.filter(box => !first.includes(box));
  if (later.some(box => box.width > room - offset + .5)) return;
  return offset;
}

/** Returns false when the row could not be measured yet; the mark then stays as it was. */
function update(row: HTMLElement): boolean {
  // Measure the centred layout (the mark's only effect is to move later rows), then mark it again in the same task,
  // before the browser paints.
  const was = row.hasAttribute('data-wrapped');
  row.removeAttribute('data-wrapped');
  const start = rowStart(row);
  if (start === UNSETTLED) { row.toggleAttribute('data-wrapped', was); return false; }
  if (start === undefined) { row.style.removeProperty('--row-start'); return true; }
  row.style.setProperty('--row-start', `${start}px`);
  row.setAttribute('data-wrapped', '');
  return true;
}

/** A React ref callback: it watches the row while mounted and returns its own cleanup. */
export function markWrappedRow(row: HTMLElement | null): (() => void) | undefined {
  if (!row) return;
  // A size change (window, reading width, a card's content arriving) is applied in the same frame, before paint: a
  // frame late, the in-between layout would be drawn and a following camera would correct for it. The update is
  // idempotent, so its own layout change settles after one more delivery. A row that cannot be measured yet is tried
  // again each frame until its cards' transforms end.
  let frame = 0;
  const later = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; if (!update(row)) later(); }); };
  if (!update(row)) later();
  const resize = new ResizeObserver(() => { if (!update(row)) later(); });
  const watch = () => { resize.disconnect(); resize.observe(row, { box: 'border-box' }); for (const child of row.children) resize.observe(child); };
  watch();
  // A card arriving runs before the next paint, so the row is already marked the first time a wrapped row is drawn.
  const children = new MutationObserver(() => { watch(); if (!update(row)) later(); });
  children.observe(row, { childList: true });
  return () => { resize.disconnect(); children.disconnect(); cancelAnimationFrame(frame); };
}
