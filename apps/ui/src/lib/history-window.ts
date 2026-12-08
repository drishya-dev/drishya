/** Height estimates are replaced by ResizeObserver measurements as passages enter view. */
export const ESTIMATED_PASSAGE_HEIGHT = 240;
export const PASSAGE_OVERSCAN = 900;

interface PassageRange { start: number; end: number }
export interface PassageRun extends PassageRange { before: number }
export interface PassageWindow { prefix: number[]; total: number; runs: PassageRun[]; viewport: PassageRange }

function passageAt(prefix: number[], position: number): number {
  let lo = 0;
  let hi = prefix.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (prefix[mid]! <= position) lo = mid;
    else hi = mid - 1;
  }
  return Math.min(lo, prefix.length - 2);
}

/** Return only viewport passages plus disjoint selected/focused/anchor passages. */
export function passageWindow(ids: string[], measured: ReadonlyMap<string, number>, top: number, viewportHeight: number, pinned: ReadonlySet<string>, overscan = PASSAGE_OVERSCAN, previous?: PassageRange): PassageWindow {
  const prefix = new Array<number>(ids.length + 1);
  prefix[0] = 0;
  for (let i = 0; i < ids.length; i++) prefix[i + 1] = prefix[i]! + (measured.get(ids[i]!) ?? ESTIMATED_PASSAGE_HEIGHT);
  const total = prefix[ids.length]!;
  if (!ids.length) return { prefix, total, runs: [], viewport: { start: 0, end: 0 } };
  const first = passageAt(prefix, Math.max(0, top - overscan));
  const measuredEnd = passageAt(prefix, Math.min(total, top + viewportHeight + overscan)) + 1;
  // Follow will travel through the passages already mounted ahead. A height correction can
  // push them beyond overscan before the camera gets there. Keep that tail while the leading
  // edge advances so measuring a passage cannot grow the retained range.
  const end = previous && first >= previous.start ? Math.max(measuredEnd, Math.min(previous.end, ids.length)) : measuredEnd;
  const wanted = new Set<number>();
  for (let i = first; i < end; i++) wanted.add(i);
  for (let i = 0; i < ids.length; i++) if (pinned.has(ids[i]!)) wanted.add(i);
  const indexes = [...wanted].sort((a, b) => a - b);
  const runs: PassageRun[] = [];
  for (const index of indexes) {
    const lastRun = runs.at(-1);
    if (lastRun?.end === index) lastRun.end++;
    else runs.push({ start: index, end: index + 1, before: prefix[index]! - (lastRun ? prefix[lastRun.end]! : 0) });
  }
  return { prefix, total, runs, viewport: { start: first, end } };
}
