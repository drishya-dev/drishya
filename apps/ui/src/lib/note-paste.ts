import { redactText, redactThenCut } from '../../../../packages/privacy/src/index.ts';

/**
 * What a paste too long for its box becomes: the text before the cursor and the pasted text, with secrets hidden and only
 * then shortened to `limit`. `text` replaces what follows `from`, which is before the cursor only when a secret starts
 * there and ends in the pasted text.
 */
export function fitPaste(before: string, pasted: string, limit: number): { from: number; text: string } {
  let whole = redactThenCut(before + pasted, limit);
  // The box takes no more than `limit`, so a marker that runs over it is left out instead of being cut in half.
  if (whole.length > limit) whole = whole.slice(0, whole.lastIndexOf('[REDACTED:'));
  whole = whole.replace(/[\uD800-\uDBFF]$/, '');
  let from = 0;
  while (from < whole.length && before[from] === whole[from]) from++;
  // Nothing of the paste is left: what was already in the box stays.
  return from === whole.length ? { from: before.length, text: '' } : { from, text: whole.slice(from) };
}

const MANY_LINES = 300;

/** Whether the browser's own cut loses nothing that redaction needs: hiding secrets before or after it gives the same text. */
export const cutIsSafe = (text: string, limit: number) => redactText(text.slice(0, limit)).text === redactThenCut(text, limit);

/**
 * A ref for a text box whose text is saved. The browser cuts a long paste or drop at `maxLength` before the page sees it,
 * and the front half of a secret is too short for redaction to know. A paste that fits, or whose cut is safe, is left to the browser.
 */
export function hideBeforeCut(field: HTMLTextAreaElement | HTMLInputElement | null) {
  if (!field) return;
  const onBeforeInput = (event: Event) => {
    const { inputType, data } = event as InputEvent;
    if (!inputType.startsWith('insertFrom') || !data) return;
    const pasted = data.replace(/\r\n?/g, '\n');
    const start = field.selectionStart ?? field.value.length, end = field.selectionEnd ?? start;
    const limit = field.maxLength - (field.value.length - end);
    if (start + pasted.length <= limit) return;
    const typed = field.value.slice(0, start);
    if (cutIsSafe(typed + pasted, limit)) return;
    event.preventDefault();
    const { from, text } = fitPaste(typed, pasted, limit);
    if (!text && from === end) return;
    field.setSelectionRange(from, end);
    // `execCommand` is the one way to put text in a box that the browser's own undo knows about, but it takes seconds over
    // many hundreds of lines, so those go in directly.
    if (text.split('\n').length > MANY_LINES || !document.execCommand(text ? 'insertText' : 'delete', false, text)) {
      field.setRangeText(text, from, end, 'end');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }
  };
  field.addEventListener('beforeinput', onBeforeInput);
  return () => field.removeEventListener('beforeinput', onBeforeInput);
}
