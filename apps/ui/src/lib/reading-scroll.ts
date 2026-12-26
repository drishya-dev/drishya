/** A result's own scroll is local reading, not navigation through the session. */
export function scrollsInsideMaterial(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  let node = target.closest<HTMLElement>('.command-request, .tool-input, .result-content, .query, .op-body, .op-expanded, .code, .output, .terminal-preview, .line-clamp[data-clamped]');
  while (node && !node.classList.contains('history')) {
    const style = getComputedStyle(node);
    if ((/auto|scroll/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1) || (/auto|scroll/.test(style.overflowX) && node.scrollWidth > node.clientWidth + 1)) return true;
    node = node.parentElement;
  }
  return false;
}

/** Whether that material can still scroll up or down itself. Once it cannot, the browser hands the scroll to the history. */
export function materialCanScroll(target: EventTarget | null, direction: number): boolean {
  let node = target instanceof Element ? target : null;
  while (node && !node.classList.contains('history')) {
    if (/auto|scroll/.test(getComputedStyle(node).overflowY) && (direction < 0 ? node.scrollTop > 0 : node.scrollTop + node.clientHeight < node.scrollHeight - 1)) return true;
    node = node.parentElement;
  }
  return false;
}

/** The way a key scrolls: up is negative, down is positive, and 0 is a key that does not scroll. */
export function keyScrollDirection({ key, shiftKey }: { key: string; shiftKey: boolean }): number {
  if (key === ' ') return shiftKey ? -1 : 1;
  return ['ArrowUp', 'PageUp', 'Home'].includes(key) ? -1 : ['ArrowDown', 'PageDown', 'End'].includes(key) ? 1 : 0;
}
