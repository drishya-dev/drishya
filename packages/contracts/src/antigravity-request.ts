export const ANTIGRAVITY_REQUEST_OPEN = '<USER_REQUEST>';
export const ANTIGRAVITY_REQUEST_RULE = 'antigravity-request-envelope-v1';

/**
 * Blocks Antigravity writes after the request in the same record (what it knew about the editor, a changed setting, a skill it
 * loaded). They are not the person's words. Only these names count, each as one complete block with nothing but whitespace
 * between blocks; any other tag after the request leaves the whole record literal.
 */
const COMPANION_OPEN = /<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SKILL)>/y;

/** A single left-to-right pass (no backtracking), since a companion block can be large. */
function onlyCompanionBlocks(rest: string): boolean {
  let at = 0;
  for (;;) {
    while (at < rest.length && /\s/.test(rest[at]!)) at++;
    if (at >= rest.length) return true;
    COMPANION_OPEN.lastIndex = at;
    const open = COMPANION_OPEN.exec(rest);
    if (!open) return false;
    const close = rest.indexOf(`</${open[1]}>`, COMPANION_OPEN.lastIndex);
    if (close < 0) return false;
    at = close + open[1]!.length + 3;
  }
}

/**
 * Derive the request only when one complete envelope opens the record and nothing but Antigravity's own companion blocks
 * follows it. The one line break Antigravity puts just inside each tag is the envelope's formatting, not the person's text.
 */
export function antigravityRequest(text: string): string | undefined {
  if (!text.startsWith(ANTIGRAVITY_REQUEST_OPEN)) return undefined;
  const tokens = /<\/?USER_REQUEST>/g;
  tokens.lastIndex = ANTIGRAVITY_REQUEST_OPEN.length;
  let depth = 1;
  for (let token = tokens.exec(text); token; token = tokens.exec(text)) {
    depth += token[0] === ANTIGRAVITY_REQUEST_OPEN ? 1 : -1;
    if (depth === 0) {
      if (!onlyCompanionBlocks(text.slice(tokens.lastIndex))) return undefined;
      const inner = text.slice(ANTIGRAVITY_REQUEST_OPEN.length, token.index);
      return inner.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
    }
  }
  return undefined;
}

/** The rule behind Antigravity's "no final result" notice and the marker that replaces it once a result is recorded. */
export const ANTIGRAVITY_UNMATCHED_CALL_RULE = 'antigravity-unmatched-call-v1';
export const isUnmatchedCallNotice = (o: { kind: string; payload: unknown }): boolean =>
  o.kind === 'capture.gap' && (o.payload as { derived?: unknown }).derived === ANTIGRAVITY_UNMATCHED_CALL_RULE;
export const isResultRecordedMarker = (o: { kind: string; payload: unknown }): boolean =>
  o.kind === 'checkpoint' && (o.payload as { derived?: unknown }).derived === ANTIGRAVITY_UNMATCHED_CALL_RULE;
