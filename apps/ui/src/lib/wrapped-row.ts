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
 * A later card can be too wide to start at that edge without shrinking (a wide diff takes the whole passage). Only that
 * card then starts further left, by exactly the width it lacks, and ends at the passage's right edge; every other row
 * keeps the shared edge, so a wide card that arrives live moves nothing already on screen. The card gets that shift as
 * `--row-out` and its measured width as `--row-width`, with a `data-row-out` mark. The width has to be pinned: card
 * widths are capped at 100% of the room, and the room is narrower once the row starts at the offset.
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

interface Laid { el: HTMLElement; box: DOMRect }

/** In-flow children: a hover-reading card is lifted out as position:fixed while its slot holds the line. */
function laidOut(row: HTMLElement): Laid[] | undefined {
  const laid: Laid[] = [];
  for (const child of row.children) {
    const el = child as HTMLElement;
    if (el.getClientRects().length === 0) continue; // display:none takes no line
    const style = getComputedStyle(el);
    if (style.position === 'fixed' || style.position === 'absolute') continue;
    const box = layoutBox(el, style);
    if (!box) return;
    laid.push({ el, box });
  }
  return laid;
}

/** No decision yet: a card is drawn through a transform that cannot be measured back to its layout box. */
const UNSETTLED = Symbol('unsettled');

interface WrappedRow { start: number; cards: { el: HTMLElement; width: number; out: number }[] }

/**
 * Reads a row laid out without the mark (centred). When the row has wrapped, returns the first row's left offset inside
 * the content box, and for each card how far left of that offset it has to start to keep its width (0 when it fits).
 */
function wrappedRow(row: HTMLElement): WrappedRow | undefined | typeof UNSETTLED {
  const laid = laidOut(row);
  if (!laid) return UNSETTLED;
  if (laid.length < 2) return;
  const top = laid[0]!.box.top;
  const first = laid.filter(({ box }) => Math.abs(box.top - top) <= 2);
  if (first.length === laid.length) return;
  const style = getComputedStyle(row);
  const padLeft = parseFloat(style.paddingLeft) || 0, padRight = parseFloat(style.paddingRight) || 0;
  const contentLeft = row.getBoundingClientRect().left + row.clientLeft + padLeft;
  const room = row.clientWidth - padLeft - padRight;
  const start = Math.max(0, Math.min(...first.map(({ box }) => box.left)) - contentLeft);
  return { start, cards: laid.map(({ el, box }) => {
    // Never past the passage's own left edge: a card wider than the whole passage runs over on the right, as it did centred.
    const lacks = Math.min(start, box.width - (room - start));
    return { el, width: box.width, out: lacks > .5 ? lacks : 0 };
  }) };
}

/** Writes only real changes: FlowConnections and the observer below both watch style. */
function setVar(el: HTMLElement, name: string, value: string | undefined) {
  if (el.style.getPropertyValue(name) === (value ?? '')) return;
  if (value === undefined) el.style.removeProperty(name); else el.style.setProperty(name, value);
}

/** Returns false when the row could not be measured yet; the marks then stay as they were. */
function update(row: HTMLElement): boolean {
  // Measure the centred layout (a card's mark has no effect without the row's), then mark it again in the same task,
  // before the browser paints. Measuring centred each time is also what keeps the marks from feeding back into it.
  const was = row.hasAttribute('data-wrapped');
  row.removeAttribute('data-wrapped');
  const wrapped = wrappedRow(row);
  if (wrapped === UNSETTLED) { row.toggleAttribute('data-wrapped', was); return false; }
  setVar(row, '--row-start', wrapped && `${wrapped.start}px`);
  for (const { el, width, out } of wrapped?.cards ?? []) {
    setVar(el, '--row-out', out ? `${out}px` : undefined);
    setVar(el, '--row-width', out ? `${width}px` : undefined);
    el.toggleAttribute('data-row-out', out > 0);
  }
  row.toggleAttribute('data-wrapped', !!wrapped);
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
  // A marked card's width is pinned, so a new natural width (its reading width, or a shape or expanded class) would not
  // reach the ResizeObserver. A card lifted for hover reading is out of the row, and its style changes on every scroll.
  const restyled = new MutationObserver(records => {
    if (records.some(({ target }) => (target as HTMLElement).matches('[data-row-out]:not([data-hover-reading])')) && !update(row)) later();
  });
  const watch = () => {
    resize.disconnect(); restyled.disconnect();
    resize.observe(row, { box: 'border-box' });
    for (const child of row.children) { resize.observe(child); restyled.observe(child, { attributes: true, attributeFilter: ['class', 'style'] }); }
  };
  watch();
  // A card arriving runs before the next paint, so the row is already marked the first time a wrapped row is drawn.
  const children = new MutationObserver(() => { watch(); if (!update(row)) later(); });
  children.observe(row, { childList: true });
  return () => { resize.disconnect(); children.disconnect(); restyled.disconnect(); cancelAnimationFrame(frame); };
}
