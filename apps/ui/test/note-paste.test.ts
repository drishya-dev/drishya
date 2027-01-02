import { describe, expect, it } from 'vitest';
import { fitPaste } from '../src/lib/note-paste.ts';
import { CUT_SECRETS, cutAt } from '../../../packages/privacy/test/cut-secrets.ts';

const LIMIT = 300;
const result = (before: string, pasted: string, limit = LIMIT) => { const { from, text } = fitPaste(before, pasted, limit); return before.slice(0, from) + text; };

describe('a paste too long for its box', () => {
  it.each(CUT_SECRETS)('keeps no part of a $name, wherever the limit falls in it', (secret) => {
    for (let keep = 1; keep < secret.text.length - secret.from; keep++) {
      const out = result('', cutAt(secret, keep, LIMIT));
      expect(out, `cut after ${keep}`).not.toContain(secret.text.slice(secret.from, secret.from + 4));
      expect(out.length).toBeLessThanOrEqual(LIMIT);
      expect(out.replace(/\[REDACTED:[a-z-]+\]/g, '')).not.toContain('[');
    }
  });

  it('cuts text with no secret where the browser would, after the text already there', () => {
    expect(fitPaste('before ', 'x'.repeat(400), LIMIT)).toEqual({ from: 7, text: 'x'.repeat(293) });
  });

  it('hides a secret that starts before the cursor and ends in the paste', () => {
    const token = CUT_SECRETS[3]!.text;
    const { from, text } = fitPaste(`see ${token.slice(0, 12)}`, `${token.slice(12)} ${'word '.repeat(100)}`, LIMIT);
    expect(from).toBe(4);
    expect(text).toMatch(/^\[REDACTED:[a-z-]+\] word /);
  });

  it('never takes away what was already typed when nothing of the paste is left', () => {
    expect(fitPaste('my notes:', 'x'.repeat(40_000), LIMIT)).toEqual({ from: 9, text: '' });
    expect(fitPaste('a full box', 'more', 10)).toEqual({ from: 10, text: '' });
  });

  it('does not keep half an emoji', () => {
    expect(result('', `${'x'.repeat(LIMIT - 1)}😀 and more`)).toBe('x'.repeat(LIMIT - 1));
  });
});
